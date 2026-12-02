// In-app deposit: USDC on HyperEVM -> the user's own Hyperliquid Perps balance,
// via Circle's official CoreDepositWallet (approve, then deposit(amount, 0)).
// The wallet the user picked (window.__dtWallet) signs both transactions.
(() => {
  const CHAIN_ID = 999, CHAIN_HEX = "0x3e7";
  const RPC = "https://rpc.hyperliquid.xyz/evm";
  const USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";          // native USDC on HyperEVM
  const CORE_DEPOSIT = "0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24";  // Circle CoreDepositWallet
  const PERPS_DEX = 0;
  const SEL = { balanceOf: "70a08231", allowance: "dd62ed3e", approve: "095ea7b3", deposit: "2b2dfd2c" };

  const pad = (hex) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
  const word = (n) => pad(BigInt(n).toString(16));
  const fmt = (raw) => (Number(raw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });

  async function rpc(method, params) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  }
  const call = async (to, data) => BigInt((await rpc("eth_call", [{ to, data }, "latest"])) || "0x0");
  const balanceOf = (a) => call(USDC, "0x" + SEL.balanceOf + pad(a));
  const allowance = (a) => call(USDC, "0x" + SEL.allowance + pad(a) + pad(CORE_DEPOSIT));

  async function waitReceipt(hash) {
    for (let i = 0; i < 120; i++) {
      const r = await rpc("eth_getTransactionReceipt", [hash]).catch(() => null);
      if (r) { if (r.status !== "0x1") throw new Error("Transaction failed on HyperEVM."); return r; }
      await new Promise((s) => setTimeout(s, 1500));
    }
    throw new Error("Timed out waiting for HyperEVM confirmation.");
  }

  const wallet = () => window.__dtWallet || window.ethereum;
  async function account() {
    const w = wallet();
    let [a] = (await w.request({ method: "eth_accounts" }).catch(() => [])) || [];
    if (!a) [a] = await w.request({ method: "eth_requestAccounts" });
    return a.toLowerCase();
  }
  async function toHyperEVM() {
    const w = wallet();
    if ((await w.request({ method: "eth_chainId" })).toLowerCase() === CHAIN_HEX) return;
    try { await w.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] }); }
    catch (e) {
      if (e?.code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message || "")) throw e;
      await w.request({ method: "wallet_addEthereumChain", params: [{ chainId: CHAIN_HEX, chainName: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: ["https://hyperevmscan.io"] }] });
    }
  }
  async function send(from, to, data) {
    return wallet().request({ method: "eth_sendTransaction", params: [{ from, to, data, value: "0x0" }] });
  }

  // ---------- UI ----------
  const css = `
  .dtd-back{position:fixed;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;z-index:99998;font-family:"Instrument Sans",system-ui,sans-serif}
  .dtd{position:relative;background:#16181b;color:#f2f2f3;border:1px solid #2a2d31;border-radius:16px;width:440px;max-width:calc(100vw - 32px);padding:28px 24px 24px;box-shadow:0 20px 60px rgba(0,0,0,.5)}
  .dtd .x{position:absolute;top:14px;right:14px;background:none;border:0;color:#c9c9cf;font-size:22px;cursor:pointer;line-height:1}
  .dtd .ic{width:44px;height:44px;border-radius:50%;background:#2775ca;display:flex;align-items:center;justify-content:center;margin:0 auto 12px;font-weight:700;font-size:22px}
  .dtd h3{text-align:center;margin:0 0 20px;font-size:19px;font-weight:500}
  .dtd .row{display:flex;justify-content:space-between;align-items:center;border:1px solid #2a2d31;border-radius:10px;padding:12px 14px;margin-bottom:10px;font-size:14px;color:#9a9aa2}
  .dtd .row b{color:#f2f2f3;font-weight:600}
  .dtd .row input{background:none;border:0;outline:0;color:#f2f2f3;font:inherit;font-size:15px;text-align:left;flex:1;min-width:0}
  .dtd .max{background:none;border:0;color:#3fd0b0;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
  .dtd .go{width:100%;margin-top:14px;padding:13px;border:0;border-radius:10px;background:#3fd0b0;color:#0b1513;font:inherit;font-size:15px;font-weight:600;cursor:pointer}
  .dtd .go:disabled{background:#1d4740;color:#7aa59b;cursor:default}
  .dtd .msg{margin:12px 0 0;font-size:13px;line-height:1.45;color:#9a9aa2;text-align:center}
  .dtd .msg.err{color:#ff6b6b}.dtd .msg.ok{color:#3fd0b0}
  .dtd-btn{margin-right:8px}`;

  function open() {
    if (document.querySelector(".dtd-back")) return;
    const back = document.createElement("div");
    back.className = "dtd-back";
    back.innerHTML = `<style>${css}</style><div class="dtd" role="dialog" aria-label="Deposit USDC">
      <button class="x" type="button" aria-label="Close">×</button>
      <div class="ic">$</div><h3>Deposit USDC from the HyperEVM</h3>
      <div class="row"><span>Asset</span><b>USDC</b></div>
      <div class="row"><span>Deposit Chain</span><b>HyperEVM</b></div>
      <div class="row"><input inputmode="decimal" placeholder="Amount" aria-label="Amount"><button class="max" type="button">MAX: …</button></div>
      <div class="row"><span>Destination</span><b>Hyperliquid · Perps</b></div>
      <button class="go" type="button" disabled>Deposit</button>
      <p class="msg"></p></div>`;
    document.body.append(back);
    const $ = (s) => back.querySelector(s);
    const input = $("input"), max = $(".max"), go = $(".go"), msg = $(".msg");
    let bal = 0n, me = null, busy = false;
    const say = (t, cls = "") => { msg.textContent = t; msg.className = "msg " + cls; };
    const close = () => { if (!busy) back.remove(); };
    $(".x").onclick = close;
    back.addEventListener("click", (e) => e.target === back && close());

    const amountRaw = () => {
      const v = input.value.replace(",", ".").trim();
      if (!/^\d*\.?\d{0,6}$/.test(v) || !v || v === ".") return 0n;
      const [i, f = ""] = v.split(".");
      return BigInt(i || "0") * 1000000n + BigInt((f + "000000").slice(0, 6));
    };
    const refresh = () => {
      const a = amountRaw();
      go.disabled = busy || !me || a <= 0n || a > bal;
      if (me && a > bal) { say("Amount is more than your HyperEVM USDC balance.", "err"); msg.dataset.amt = "1"; }
      else if (msg.dataset.amt) { delete msg.dataset.amt; say(""); }
    };
    input.addEventListener("input", refresh);
    max.onclick = () => { input.value = (Number(bal) / 1e6).toString(); refresh(); };

    (async () => {
      try {
        me = await account();
        bal = await balanceOf(me);
        max.textContent = `MAX: ${fmt(bal)}`;
        if (bal === 0n) say("No USDC on HyperEVM in this wallet. Bridge USDC to HyperEVM first.", "err");
        refresh();
      } catch (e) {
        say(/reject|denied|cancel/i.test(e?.message || "") ? "Connect a wallet to deposit." : "Could not read your wallet: " + (e?.message || e), "err");
      }
    })();

    go.onclick = async () => {
      const amt = amountRaw();
      if (amt <= 0n || amt > bal) return;
      busy = true; refresh();
      try {
        say("Switch your wallet to HyperEVM…");
        await toHyperEVM();
        if ((await allowance(me)) < amt) {
          say("Step 1 of 2: approve USDC in your wallet…");
          const h = await send(me, USDC, "0x" + SEL.approve + pad(CORE_DEPOSIT) + word(amt));
          say("Step 1 of 2: waiting for approval to confirm…");
          await waitReceipt(h);
        }
        say("Step 2 of 2: confirm the deposit in your wallet…");
        const h2 = await send(me, CORE_DEPOSIT, "0x" + SEL.deposit + word(amt) + word(PERPS_DEX));
        say("Depositing… waiting for HyperEVM to confirm.");
        await waitReceipt(h2);
        say(`Deposited ${fmt(amt)} USDC to your Hyperliquid Perps balance. It can take a minute to show. Next: Enable trading.`, "ok");
        bal = await balanceOf(me).catch(() => bal - amt);
        max.textContent = `MAX: ${fmt(bal)}`;
        input.value = "";
      } catch (e) {
        const m = e?.message || String(e);
        say(/reject|denied|cancel/i.test(m) ? "Cancelled in your wallet. Nothing was sent." : "Deposit failed: " + m.slice(0, 200), "err");
      } finally { busy = false; refresh(); }
    };
  }
  window.dtOpenDeposit = open;

  // Add a "Deposit" button to the app header, and send "Deposit on Hyperliquid" links here.
  const addButton = () => {
    const right = document.querySelector(".tx-header-right");
    if (!right || right.querySelector(".dtd-btn")) return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "tx-btn tx-btn-ghost dtd-btn"; b.textContent = "Deposit";
    b.onclick = open;
    right.prepend(b);
  };
  new MutationObserver(addButton).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.('a[href*="app.hyperliquid.xyz"]');
    if (a && /deposit/i.test(a.textContent)) { e.preventDefault(); open(); }
  }, true);
})();
