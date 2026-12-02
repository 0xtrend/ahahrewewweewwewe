// Dual-perp trading API. The server never holds keys: it prices quotes, builds
// Hyperliquid order intents, and keeps a ledger. The browser signs the intent with
// the user's trading key, sends it to Hyperliquid, and reports the result back.
import crypto from "node:crypto";

export function mountTrading(api, ctx) {
  const { CONFIG, db, save, hl, assetCtxs, markets, err, requireAuth, sessionOf, isAddress } = ctx;
  const L = CONFIG.limits;
  const FEE = Number(L.takerFeeRate);
  const quotes = new Map();   // quoteId -> quote (30s)
  const idem = new Map();     // `${address}:${key}` -> response
  db.intents ??= {};
  db.positions ??= [];

  // ---------- helpers ----------
  const sign = (side) => (side === "long" ? 1 : -1);
  const roundSize = (sz, dec) => Math.floor(sz * 10 ** dec) / 10 ** dec;
  function roundPx(px, szDecimals) {
    const maxDec = Math.max(0, 6 - szDecimals);
    const sig = Number(px.toPrecision(5));
    return Number(sig.toFixed(maxDec));
  }
  const fmt = (n) => String(Number(n.toFixed(8)));

  async function universe() {
    const all = await assetCtxs();
    const idx = {};
    Object.keys(all).forEach((name) => (idx[name] = all[name]));
    return idx;
  }
  async function assetIndex(coin) {
    const [meta] = await hl({ type: "metaAndAssetCtxs" });
    return meta.universe.findIndex((u) => u.name === coin);
  }
  // Perps state, with balances adjusted for unified / portfolio-margin accounts,
  // where spot USDC is the trading collateral and the perps balance reads 0.
  async function hlState(address) {
    const [perp, spot, mode] = await Promise.all([
      hl({ type: "clearinghouseState", user: address }).catch(() => null),
      hl({ type: "spotClearinghouseState", user: address }).catch(() => null),
      hl({ type: "userAbstraction", user: address }).catch(() => null),
    ]);
    if (!perp) return null;
    if (mode === "unifiedAccount" || mode === "portfolioMargin") {
      const u = spot?.balances?.find((b) => b.coin === "USDC");
      const total = Number(u?.total ?? 0), hold = Number(u?.hold ?? 0);
      const upnl = (perp.assetPositions ?? []).reduce((a, { position: p }) => a + Number(p.unrealizedPnl || 0), 0);
      const used = Number(perp.marginSummary?.totalMarginUsed ?? 0);
      perp.marginSummary = { ...perp.marginSummary, accountValue: String(total + upnl) };
      perp.withdrawable = String(Math.max(0, total - Math.max(hold, used)));
      perp.accountMode = mode;
    }
    return perp;
  }

  function legInfo(sym, all) {
    const coin = CONFIG.coins[sym].coin;
    const x = all[coin];
    return { sym, coin, mark: Number(x.c.markPx), szDecimals: x.u.szDecimals, maxLev: x.u.maxLeverage };
  }

  function buildOrder(asset, leg, isBuy, size, mark, slippageBps, reduceOnly) {
    const px = roundPx(mark * (isBuy ? 1 + slippageBps / 1e4 : 1 - slippageBps / 1e4), leg.szDecimals);
    return {
      wire: { a: asset, b: isBuy, p: fmt(px), s: fmt(size), r: !!reduceOnly, t: { limit: { tif: "Ioc" } } },
      view: { coin: leg.coin, isBuy, size: fmt(size), limitPx: fmt(px) },
    };
  }

  function withIdempotency(handler) {
    return async (req, res) => {
      const key = req.headers["idempotency-key"];
      const k = key && `${req.address}:${key}`;
      if (k && idem.has(k)) return res.json(idem.get(k));
      const out = await handler(req, res);
      if (out && k) { idem.set(k, out); setTimeout(() => idem.delete(k), 10 * 60e3); }
    };
  }

  function newIntent(address, positionId, kind, legs, orders, leverage) {
    const intentId = crypto.randomUUID();
    db.intents[intentId] = { intentId, address, positionId, kind, legs, orders, createdAt: Date.now(), reported: false };
    save();
    return { intentId, positionId, leverage, orders: orders.map((o) => o.wire), legs };
  }

  // ---------- account ----------
  api.get("/account", async (req, res) => {
    const s = sessionOf(req);
    const base = { signedIn: !!s, network: CONFIG.network, liveTrading: CONFIG.liveTrading };
    if (!s) return res.json(base);
    const agent = db.agents[s.address];
    const st = await hlState(s.address);
    res.json({
      ...base,
      address: s.address,
      authorization: agent ? { status: agent.status, agentAddress: agent.agentAddress } : null,
      balances: {
        accountValue: st?.marginSummary?.accountValue ?? "0",
        withdrawable: st?.withdrawable ?? "0",
        marginUsed: st?.marginSummary?.totalMarginUsed ?? "0",
        totalNotional: st?.marginSummary?.totalNtlPos ?? "0",
      },
      accountMode: st?.accountMode ?? "standard",
      venuePositions: (st?.assetPositions ?? []).map(({ position: p }) => ({
        coin: p.coin, szi: p.szi, entryPx: p.entryPx, positionValue: p.positionValue,
        unrealizedPnl: p.unrealizedPnl, leverage: p.leverage?.value, liquidationPx: p.liquidationPx,
      })),
    });
  });

  api.post("/authorization", requireAuth, async (req, res) => {
    const agentAddress = String(req.body?.agentAddress || "").toLowerCase();
    if (!isAddress(agentAddress)) return err(res, 400, "INVALID_REQUEST", "Invalid agent address.");
    try {
      const agents = await hl({ type: "extraAgents", user: req.address });
      const found = agents.some((a) => a.address.toLowerCase() === agentAddress);
      db.agents[req.address] = { agentAddress, status: found ? "verified" : "pending" };
      save();
      res.json({ status: found ? "verified" : "pending", agentAddress });
    } catch (e) { err(res, 502, "UPSTREAM", e.message); }
  });

  // ---------- quote ----------
  async function makeQuote(address, body) {
    const pair = CONFIG.pairs.find((p) => p.id === body?.pair);
    if (!pair) return { error: [400, "INVALID_REQUEST", "Unknown market."] };
    const sideA = body.sideA, sideB = body.sideB;
    if (![sideA, sideB].every((x) => x === "long" || x === "short")) return { error: [400, "INVALID_REQUEST", "Sides must be long or short."] };
    const collateral = Number(body.collateral), leverage = Number(body.leverage);
    const weightA = body.weightA == null ? 0.5 : Number(body.weightA);
    const slippageBps = body.slippageBps == null ? 50 : Number(body.slippageBps);
    if (!(collateral > 0) || !(leverage >= 1) || !(weightA > 0 && weightA < 1) || !(slippageBps >= 1))
      return { error: [400, "INVALID_REQUEST", "The request is not valid."] };

    const all = await universe();
    const A = legInfo(pair.a, all), B = legInfo(pair.b, all);
    const notional = collateral * leverage;
    const nA = notional * weightA, nB = notional - nA;
    const sizeA = roundSize(nA / A.mark, A.szDecimals), sizeB = roundSize(nB / B.mark, B.szDecimals);
    const [ia, ib] = await Promise.all([assetIndex(A.coin), assetIndex(B.coin)]);
    const oA = buildOrder(ia, A, sideA === "long", sizeA, A.mark, Math.min(slippageBps, L.maxSlippageBps), false);
    const oB = buildOrder(ib, B, sideB === "long", sizeB, B.mark, Math.min(slippageBps, L.maxSlippageBps), false);
    const estFees = notional * FEE;

    const agent = db.agents[address];
    const st = await hlState(address);
    const withdrawable = Number(st?.withdrawable ?? 0);
    const active = db.positions.filter((p) => p.address === address && !["CLOSED", "FAILED"].includes(p.status));
    const acctNotional = active.reduce((s, p) => s + p.notional, 0);
    const pairMax = Math.min(A.maxLev, B.maxLev, L.maxLeverage);
    const checks = [
      { code: "AUTHORIZED", ok: agent?.status === "verified", message: "Enable trading on Hyperliquid first." },
      { code: "LEVERAGE", ok: leverage <= pairMax, message: `Leverage is capped at ${pairMax}x for this pair.` },
      { code: "MIN_ORDER", ok: sizeA * A.mark >= L.minOrderValue && sizeB * B.mark >= L.minOrderValue, message: `Each leg must be at least $${L.minOrderValue}.` },
      { code: "MAX_NOTIONAL", ok: notional <= L.maxNotional, message: `Position size is capped at $${L.maxNotional}.` },
      { code: "MAX_ACCOUNT_NOTIONAL", ok: acctNotional + notional <= L.maxAccountNotional, message: `Total open size is capped at $${L.maxAccountNotional}.` },
      { code: "MAX_POSITIONS", ok: active.length < L.maxOpenPositions, message: `At most ${L.maxOpenPositions} open positions.` },
      { code: "BALANCE", ok: collateral + estFees <= withdrawable, message: "Not enough free margin on Hyperliquid." },
    ];
    const quoteId = crypto.randomUUID();
    const q = {
      quoteId, address, pair: pair.id, collateral, leverage, weightA, slippageBps, notional,
      estFees: fmt(estFees),
      legA: { asset: pair.a, coin: A.coin, side: sideA, notional: fmt(nA), size: fmt(sizeA), markPx: fmt(A.mark), assetIndex: ia },
      legB: { asset: pair.b, coin: B.coin, side: sideB, notional: fmt(nB), size: fmt(sizeB), markPx: fmt(B.mark), assetIndex: ib },
      legs: [{ leg: "a", ...oA.view }, { leg: "b", ...oB.view }],
      _orders: [oA, oB],
      checks,
      ok: checks.every((c) => c.ok),
      expiresAt: new Date(Date.now() + 30e3).toISOString(),
    };
    quotes.set(quoteId, q);
    setTimeout(() => quotes.delete(quoteId), 30e3);
    return { quote: q };
  }

  const publicQuote = ({ _orders, address, ...q }) => q;

  api.post("/dual/quote", requireAuth, async (req, res) => {
    try {
      const r = await makeQuote(req.address, req.body);
      if (r.error) return err(res, ...r.error);
      res.json(publicQuote(r.quote));
    } catch (e) { err(res, 502, "UPSTREAM", e.message); }
  });

  // ---------- open ----------
  api.post("/dual/orders", requireAuth, withIdempotency(async (req, res) => {
    const q = quotes.get(req.body?.quoteId);
    if (!q || q.address !== req.address) return err(res, 410, "QUOTE_EXPIRED", "The quote expired. Try again.");
    if (!q.ok) return err(res, 422, "CHECKS_FAILED", q.checks.find((c) => !c.ok).message);
    quotes.delete(q.quoteId);
    const pos = {
      id: crypto.randomUUID(), address: req.address, pair: q.pair, status: "SUBMITTING",
      collateral: q.collateral, leverage: q.leverage, notional: q.notional,
      legs: ["a", "b"].map((k) => {
        const l = k === "a" ? q.legA : q.legB;
        return { leg: k, asset: l.asset, coin: l.coin, side: l.side, assetIndex: l.assetIndex,
          targetSize: Number(l.size), size: 0, avgEntry: 0, realized: 0, fees: 0, funding: 0 };
      }),
      openedAt: Date.now(), closedAt: null, note: "",
    };
    db.positions.push(pos);
    const intent = newIntent(req.address, pos.id, "open", ["a", "b"], q._orders,
      pos.legs.map((l) => ({ asset: l.assetIndex, isCross: true, leverage: Math.round(q.leverage) })));
    res.json(intent);
    return intent;
  }));

  // ---------- close / reduce / recover ----------
  async function exitIntent(req, res, pos, kind, fraction) {
    const all = await universe();
    const orders = [], legKeys = [];
    for (const l of pos.legs) {
      const x = all[l.coin];
      let size = 0, isBuy, reduce = true;
      if (kind === "close" || kind === "unwind") size = l.size;
      else if (kind === "reduce") size = roundSize(l.size * fraction, x.u.szDecimals);
      else if (kind === "complete") { size = roundSize(l.targetSize - l.size, x.u.szDecimals); reduce = false; }
      if (!(size > 0)) continue;
      isBuy = reduce ? l.side === "short" : l.side === "long";
      orders.push(buildOrder(l.assetIndex, { szDecimals: x.u.szDecimals }, isBuy, size, Number(x.c.markPx), L.maxSlippageBps, reduce));
      legKeys.push(l.leg);
    }
    if (!orders.length) return err(res, 409, "NOTHING_TO_DO", "There is nothing to send for this position.");
    if (kind !== "complete") pos.status = "CLOSING"; else pos.status = "HEDGING";
    const intent = newIntent(req.address, pos.id, kind, legKeys, orders, []);
    res.json(intent);
    return intent;
  }

  const ownPos = (req, res) => {
    const pos = db.positions.find((p) => p.id === req.params.id && p.address === req.address);
    if (!pos) { err(res, 404, "NOT_FOUND", "Position not found."); return null; }
    return pos;
  };

  api.post("/dual/positions/:id/close", requireAuth, withIdempotency(async (req, res) => {
    const pos = ownPos(req, res); if (!pos) return;
    if (pos.status !== "OPEN") return err(res, 409, "INVALID_STATE", "Only open positions can be closed.");
    return exitIntent(req, res, pos, "close");
  }));
  api.post("/dual/positions/:id/reduce", requireAuth, withIdempotency(async (req, res) => {
    const pos = ownPos(req, res); if (!pos) return;
    const f = Number(req.body?.fraction);
    if (!(f > 0 && f < 1)) return err(res, 400, "INVALID_REQUEST", "fraction must be between 0 and 1.");
    if (pos.status !== "OPEN") return err(res, 409, "INVALID_STATE", "Only open positions can be reduced.");
    return exitIntent(req, res, pos, "reduce", f);
  }));
  api.post("/dual/positions/:id/recover", requireAuth, withIdempotency(async (req, res) => {
    const pos = ownPos(req, res); if (!pos) return;
    const action = req.body?.action;
    if (!["complete", "unwind"].includes(action)) return err(res, 400, "INVALID_REQUEST", "action must be complete or unwind.");
    if (pos.status !== "RECOVERY_REQUIRED") return err(res, 409, "INVALID_STATE", "This position does not need recovery.");
    return exitIntent(req, res, pos, action);
  }));

  // ---------- report ----------
  api.post("/dual/intents/:id/report", requireAuth, async (req, res) => {
    const intent = db.intents[req.params.id];
    if (!intent || intent.address !== req.address) return err(res, 404, "NOT_FOUND", "Intent not found.");
    if (intent.reported) return res.json(await viewPosition(db.positions.find((p) => p.id === intent.positionId)));
    const pos = db.positions.find((p) => p.id === intent.positionId);
    const r = req.body || {};
    intent.reported = true; intent.report = r;

    const all = await universe();
    // Real fills from Hyperliquid since this intent was created (fallback: mark price).
    const fills = await hl({ type: "userFillsByTime", user: req.address, startTime: intent.createdAt - 5000 }).catch(() => []);
    const used = new Set(Object.values(db.intents).flatMap((x) => x.fillTids ?? []));
    intent.fillTids = [];
    intent.legs.forEach((k, i) => {
      const f = Number(r.legs?.[k]?.filled ?? 0);
      if (!(f > 0)) return;
      const l = pos.legs.find((x) => x.leg === k);
      const isBuy = intent.orders[i].wire.b;
      let px = Number(all[l.coin].c.markPx), fee = f * px * FEE;
      const mine = (Array.isArray(fills) ? fills : []).filter((x) => x.coin === l.coin && (x.side === "B") === isBuy && !used.has(x.tid));
      const sz = mine.reduce((s, x) => s + Number(x.sz), 0);
      if (mine.length && Math.abs(sz - f) <= f * 0.001 + 1e-9) {
        px = mine.reduce((s, x) => s + Number(x.px) * Number(x.sz), 0) / sz;
        fee = mine.reduce((s, x) => s + Number(x.fee), 0);
        mine.forEach((x) => { used.add(x.tid); intent.fillTids.push(x.tid); });
      }
      l.fees += fee;
      const opening = intent.kind === "open" || intent.kind === "complete";
      if (opening) {
        l.avgEntry = (l.avgEntry * l.size + px * f) / (l.size + f);
        l.size = Number(fmt(l.size + f));
      } else {
        l.realized += sign(l.side) * (px - l.avgEntry) * f;
        l.size = Number(fmt(Math.max(0, l.size - f)));
      }
    });

    const errs = intent.legs.map((k) => r.legs?.[k]?.error).filter(Boolean);
    const sized = pos.legs.map((l) => l.size > 0);
    if (r.submitted === false) {
      if (intent.kind === "open") pos.status = "FAILED";
      else pos.status = pos.legs.every((l) => l.size > 0) ? "OPEN" : "RECOVERY_REQUIRED";
      pos.note = r.error || "";
    } else if (pos.legs.every((l) => l.size === 0)) {
      pos.status = intent.kind === "open" ? "FAILED" : "CLOSED";
      pos.closedAt = Date.now();
    } else if (sized.every(Boolean) && pos.legs.every((l) => intent.kind !== "open" && intent.kind !== "complete" || l.size >= l.targetSize * 0.999)) {
      pos.status = "OPEN";
    } else if (sized.some(Boolean)) {
      pos.status = sized.every(Boolean) ? "OPEN" : "RECOVERY_REQUIRED";
    }
    if (intent.kind === "reduce" && pos.status === "OPEN") pos.legs.forEach((l) => (l.targetSize = l.size));
    pos.note = errs.join(" ") || pos.note;
    save();
    res.json(await viewPosition(pos));
  });

  // ---------- reads ----------
  async function viewPosition(pos, all, mk) {
    all ??= await universe();
    mk ??= await markets();
    let stale = false;
    const legs = pos.legs.map((l) => {
      const x = all[l.coin];
      if (!x) stale = true;
      const mark = x ? Number(x.c.markPx) : l.avgEntry;
      const unrealized = sign(l.side) * (mark - l.avgEntry) * l.size;
      return {
        leg: l.leg, coin: l.asset, side: l.side, size: fmt(l.size), targetSize: fmt(l.targetSize),
        avgEntry: fmt(l.avgEntry), markPx: fmt(mark), notional: fmt(mark * l.size),
        unrealized: fmt(unrealized), realized: fmt(l.realized), fees: fmt(l.fees), funding: fmt(l.funding),
      };
    });
    const sum = (k) => legs.reduce((s, l) => s + Number(l[k]), 0);
    const gross = sum("unrealized") + sum("realized");
    const net = gross - sum("fees") + sum("funding");
    const nA = Number(legs[0].notional), nB = Number(legs[1].notional);
    const sA = sign(pos.legs[0].side), sB = sign(pos.legs[1].side);
    const scen = [[0.1, -0.1], [-0.1, 0.1], [0.1, 0.1], [-0.1, -0.1], [0.2, 0], [0, 0.2]];
    const worst = Math.min(0, ...scen.map(([a, b]) => sA * nA * a + sB * nB * b), ...scen.map(([a, b]) => -(sA * nA * a + sB * nB * b)));
    const pa = pos.legs[0], pb = pos.legs[1];
    const m = mk.find((x) => x.id === pos.pair);
    const pending = Object.values(db.intents).filter((i) => i.positionId === pos.id && !i.reported && Date.now() - i.createdAt < 60e3).length;
    return {
      id: pos.id, pair: pos.pair, status: pos.status, note: pos.note,
      collateral: fmt(pos.collateral), leverage: pos.leverage, notional: fmt(nA + nB || pos.notional),
      entryRatio: pa.avgEntry && pb.avgEntry ? Number((pa.avgEntry * CONFIG.coins[pa.asset].scale ** -1 / (pb.avgEntry / CONFIG.coins[pb.asset].scale)).toPrecision(6)) : null,
      currentRatio: m ? Number(m.ratio.toPrecision(6)) : null,
      legs,
      pnl: { gross: fmt(gross), fees: fmt(sum("fees")), funding: fmt(sum("funding")), net: fmt(net),
        unrealized: fmt(sum("unrealized")), returnOnCollateral: fmt(pos.collateral ? net / pos.collateral : 0) },
      risk: { worstCase: fmt(worst), net: fmt(sA * nA + sB * nB) },
      pendingOrders: pending, needsReconciliation: false, stale,
      openedAt: new Date(pos.openedAt).toISOString(), closedAt: pos.closedAt ? new Date(pos.closedAt).toISOString() : null,
    };
  }

  api.get("/positions", requireAuth, async (req, res) => {
    const status = req.query.status;
    const mine = db.positions.filter((p) => p.address === req.address);
    const filtered = status === "active" ? mine.filter((p) => !["CLOSED", "FAILED"].includes(p.status))
      : status ? mine.filter((p) => p.status === status) : mine;
    try {
      const all = await universe(), mk = await markets();
      res.json({ positions: await Promise.all(filtered.map((p) => viewPosition(p, all, mk))) });
    } catch (e) { err(res, 502, "UPSTREAM", e.message); }
  });

  const coinToPair = (address, coin) => {
    const p = [...db.positions].reverse().find((x) => x.address === address && x.legs.some((l) => l.coin === coin));
    return p?.pair ?? coin;
  };
  const ourCoins = new Set(Object.values(CONFIG.coins).map((c) => c.coin));

  api.get("/orders", requireAuth, (req, res) => {
    const orders = [];
    for (const i of Object.values(db.intents).filter((x) => x.address === req.address)) {
      const pos = db.positions.find((p) => p.id === i.positionId);
      i.legs.forEach((k, n) => {
        const o = i.orders[n], rep = i.report?.legs?.[k];
        orders.push({
          id: `${i.intentId}:${k}`, created_at: new Date(i.createdAt).toISOString(), pair: pos?.pair ?? "",
          coin: pos?.legs.find((l) => l.leg === k)?.asset ?? o.view.coin, is_buy: o.view.isBuy,
          reduce_only: o.wire.r, kind: `${i.kind}_ioc`, size: o.view.size, limit_px: o.view.limitPx,
          status: !i.reported ? "pending" : rep?.error ? "rejected" : Number(rep?.filled) > 0 ? "filled" : "unfilled",
          error: rep?.error ?? (i.report?.submitted === false ? i.report.error : null),
        });
      });
    }
    res.json({ orders: orders.sort((a, b) => b.created_at.localeCompare(a.created_at)) });
  });

  api.get("/trades", requireAuth, async (req, res) => {
    try {
      const fills = await hl({ type: "userFills", user: req.address });
      res.json({ trades: fills.filter((f) => ourCoins.has(f.coin)).map((f) => ({
        time: new Date(f.time).toISOString(), pair: coinToPair(req.address, f.coin), coin: f.coin, side: f.side,
        px: f.px, sz: f.sz, fee: f.fee, closed_pnl: f.closedPnl, liquidation: !!f.liquidation, external: false, hash: f.hash,
      })) });
    } catch (e) { err(res, 502, "UPSTREAM", e.message); }
  });

  api.get("/funding/history", requireAuth, async (req, res) => {
    try {
      const rows = await hl({ type: "userFunding", user: req.address, startTime: Date.now() - 30 * 864e5 });
      res.json({ payments: rows.filter((r) => ourCoins.has(r.delta.coin)).map((r) => ({
        time: new Date(r.time).toISOString(), pair: coinToPair(req.address, r.delta.coin), coin: r.delta.coin,
        szi: r.delta.szi, rate: r.delta.fundingRate, usdc: r.delta.usdc,
      })).reverse() });
    } catch (e) { err(res, 502, "UPSTREAM", e.message); }
  });
}
