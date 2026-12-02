import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyMessage, isAddress } from "viem";
import { mountTrading } from "./trading.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const HL = "https://api.hyperliquid.xyz/info";
const NETWORK = "mainnet";
const DOMAIN = process.env.DOMAIN || "doubletuals.xyz";
const DB_FILE = path.join(__dirname, "data.json");

const CONFIG = {
  network: NETWORK,
  venue: "hyperliquid",
  wsUrl: "wss://api.hyperliquid.xyz/ws",
  liveTrading: true,
  walletConnectProjectId: process.env.WC_PROJECT_ID || null,
  limits: {
    maxLeverage: 20, maxNotional: 1000, maxSlippageBps: 300, maxStalenessMs: 5000,
    takerFeeRate: "0.00045", minOrderValue: 10, maxOpenPositions: 5, maxAccountNotional: 5000,
  },
  coins: {
    SOL: { coin: "SOL", scale: 1 }, ETH: { coin: "ETH", scale: 1 }, BTC: { coin: "BTC", scale: 1 },
    JUP: { coin: "JUP", scale: 1 }, BONK: { coin: "kBONK", scale: 1000 },
  },
  pairs: [
    { id: "SOL-ETH", a: "SOL", b: "ETH" }, { id: "SOL-BTC", a: "SOL", b: "BTC" },
    { id: "ETH-BTC", a: "ETH", b: "BTC" }, { id: "JUP-SOL", a: "JUP", b: "SOL" },
    { id: "BONK-SOL", a: "BONK", b: "SOL" },
  ],
};
const INTERVALS = new Set(["1m", "5m", "15m", "1h", "4h", "1d"]);
const INTERVAL_MS = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "1h": 36e5, "4h": 144e5, "1d": 864e5 };

// ---------- tiny JSON store ----------
const db = fs.existsSync(DB_FILE)
  ? JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
  : { users: {}, positions: [], agents: {} };
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
const challenges = new Map(); // nonce -> {address, message, expires}
const sessions = new Map();   // sid -> {address, expires}

// ---------- helpers ----------
const err = (res, status, code, message, details) =>
  res.status(status).json({ error: { code, message, ...(details ? { details } : {}), requestId: crypto.randomUUID() } });

async function hl(body) {
  const r = await fetch(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Hyperliquid ${r.status}`);
  return r.json();
}

let metaCache = { at: 0, data: null };
async function assetCtxs() {
  if (Date.now() - metaCache.at < 3000 && metaCache.data) return metaCache.data;
  const [meta, ctxs] = await hl({ type: "metaAndAssetCtxs" });
  const out = {};
  meta.universe.forEach((u, i) => (out[u.name] = { u, c: ctxs[i] }));
  metaCache = { at: Date.now(), data: out };
  return out;
}

function leg(sym, all) {
  const { coin, scale } = CONFIG.coins[sym];
  const x = all[coin];
  if (!x) return null;
  const price = Number(x.c.markPx) / scale, prev = Number(x.c.prevDayPx) / scale;
  return {
    symbol: sym, coin, price, oraclePrice: Number(x.c.oraclePx) / scale,
    change24h: prev ? price / prev - 1 : 0, fundingRate: Number(x.c.funding),
    openInterestUsd: Number(x.c.openInterest) * Number(x.c.markPx),
    volume24hUsd: Number(x.c.dayNtlVlm), maxLeverage: x.u.maxLeverage, szDecimals: x.u.szDecimals,
  };
}

async function markets() {
  const all = await assetCtxs();
  return CONFIG.pairs.map((p) => {
    const a = leg(p.a, all), b = leg(p.b, all);
    if (!a || !b) return null;
    const ratio = a.price / b.price;
    const prevRatio = a.price / (1 + a.change24h) / (b.price / (1 + b.change24h));
    return {
      id: p.id, a, b, ratio, ratioChange24h: ratio / prevRatio - 1,
      maxLeverage: Math.min(a.maxLeverage, b.maxLeverage, CONFIG.limits.maxLeverage),
      asOf: Date.now(), source: "hyperliquid",
    };
  }).filter(Boolean);
}

async function candles(sym, interval, limit) {
  const { coin, scale } = CONFIG.coins[sym];
  const endTime = Date.now(), startTime = endTime - INTERVAL_MS[interval] * (limit + 1);
  const rows = await hl({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } });
  return rows.slice(-limit).map((k) => ({
    t: k.t, o: +k.o / scale, h: +k.h / scale, l: +k.l / scale, c: +k.c / scale, v: +k.v * scale,
  }));
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((s) => s.trim().split("=")).filter((p) => p[0]));
}
function sessionOf(req) {
  const s = sessions.get(cookies(req).sid);
  if (!s || s.expires < Date.now()) return null;
  return s;
}
function requireAuth(req, res, next) {
  const s = sessionOf(req);
  if (!s) return err(res, 401, "UNAUTHORIZED", "Sign in with your wallet first.");
  req.address = s.address;
  next();
}

// ---------- app ----------
const app = express();
app.use(express.json({ limit: "32kb" }));
const api = express.Router();

api.get("/config", (_req, res) => res.json(CONFIG));

api.get("/markets", async (_req, res) => {
  try { res.json({ markets: await markets() }); }
  catch (e) { err(res, 502, "UPSTREAM", e.message); }
});

api.get("/markets/:id/candles", async (req, res) => {
  const pair = CONFIG.pairs.find((p) => p.id === req.params.id);
  if (!pair) return err(res, 404, "NOT_FOUND", "Unknown market.");
  const interval = req.query.interval || "1h";
  const limit = Number(req.query.limit ?? 100);
  const details = [];
  if (!INTERVALS.has(interval)) details.push({ path: "interval", message: `Must be one of ${[...INTERVALS].join(", ")}` });
  if (!Number.isInteger(limit) || limit < 10 || limit > 1000) details.push({ path: "limit", message: "Expected integer 10..1000" });
  if (details.length) return err(res, 400, "INVALID_REQUEST", "The request is not valid.", details);
  try {
    const [a, b] = await Promise.all([candles(pair.a, interval, limit), candles(pair.b, interval, limit)]);
    const bMap = new Map(b.map((k) => [k.t, k]));
    const ratio = a.filter((k) => bMap.has(k.t)).map((k) => {
      const q = bMap.get(k.t);
      return { t: k.t, o: k.o / q.o, h: k.h / q.l, l: k.l / q.h, c: k.c / q.c, v: 0 };
    });
    res.json({ id: pair.id, interval, a, b, ratio });
  } catch (e) { err(res, 502, "UPSTREAM", e.message); }
});

api.get("/analytics", (_req, res) => {
  const ps = db.positions.filter((p) => p.status !== "FAILED");
  const byPairMap = {}, dailyMap = {};
  for (const p of ps) {
    byPairMap[p.pair] ??= { pair: p.pair, positions: 0, volume: 0 };
    byPairMap[p.pair].positions++; byPairMap[p.pair].volume += p.notional;
    const d = new Date(p.openedAt).toISOString().slice(0, 10);
    dailyMap[d] ??= { date: d, positions: 0, volume: 0 };
    dailyMap[d].positions++; dailyMap[d].volume += p.notional;
  }
  const volume = ps.reduce((s, p) => s + p.notional, 0);
  res.json({
    network: NETWORK,
    totals: {
      positions: ps.length, traders: new Set(ps.map((p) => p.address)).size, volume,
      fees: volume * Number(CONFIG.limits.takerFeeRate),
      activePositions: ps.filter((p) => ["OPEN","PARTIALLY_FILLED","HEDGING","CLOSING","RECOVERY_REQUIRED"].includes(p.status)).length,
    },
    daily: Object.values(dailyMap).sort((x, y) => x.date.localeCompare(y.date)),
    byPair: Object.values(byPairMap),
  });
});

// --- auth (sign-in with wallet) ---
api.post("/auth/challenge", (req, res) => {
  const address = String(req.body?.address || "").toLowerCase();
  if (!isAddress(address)) return err(res, 400, "INVALID_REQUEST", "Invalid address.");
  const nonce = crypto.randomBytes(16).toString("hex");
  const issued = new Date(), expires = new Date(Date.now() + 5 * 60e3);
  const message = `${DOMAIN} wants you to sign in with your wallet.\n\nAddress: ${address}\nNonce: ${nonce}\nIssued: ${issued.toISOString()}\nExpires: ${expires.toISOString()}\n\nThis signature only proves you control this address. It does not authorize any trade or transfer.`;
  challenges.set(nonce, { address, message, expires: +expires });
  res.json({ nonce, message, expiresAt: expires.toISOString() });
});

api.post("/auth/verify", async (req, res) => {
  const { address, nonce, signature } = req.body || {};
  const c = challenges.get(nonce);
  challenges.delete(nonce);
  if (!c || c.expires < Date.now() || c.address !== String(address).toLowerCase())
    return err(res, 400, "INVALID_CHALLENGE", "Sign-in request expired. Try again.");
  const ok = await verifyMessage({ address: c.address, message: c.message, signature }).catch(() => false);
  if (!ok) return err(res, 401, "BAD_SIGNATURE", "Signature does not match the address.");
  const sid = crypto.randomBytes(32).toString("hex");
  sessions.set(sid, { address: c.address, expires: Date.now() + 7 * 864e5 });
  db.users[c.address] ??= { address: c.address, createdAt: Date.now() };
  save();
  res.setHeader("Set-Cookie", `sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800${process.env.NODE_ENV === "production" ? "; Secure" : ""}`);
  res.json({ ok: true });
});

api.post("/auth/logout", (req, res) => {
  sessions.delete(cookies(req).sid);
  res.setHeader("Set-Cookie", "sid=; HttpOnly; Path=/; Max-Age=0");
  res.json({ ok: true });
});

mountTrading(api, { CONFIG, db, save, hl, assetCtxs, markets, err, requireAuth, sessionOf, isAddress });

api.use((_req, res) => err(res, 404, "NOT_FOUND", "Not found."));
app.use("/api/v1", api);

// ---------- static SPA ----------
const pub = path.join(__dirname, "public");
app.use("/assets", express.static(path.join(pub, "assets"), { maxAge: "1h" }));
app.get("/wallet-picker.js", (_req, res) => res.sendFile(path.join(pub, "wallet-picker.js")));
app.get("/deposit.js", (_req, res) => res.sendFile(path.join(pub, "deposit.js")));
app.get(/.*/, (_req, res) => res.sendFile(path.join(pub, "index.html")));

app.listen(PORT, () => console.log(`http://localhost:${PORT}`));
