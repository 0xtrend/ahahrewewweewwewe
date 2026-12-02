// Wallet picker: discovers every installed EVM wallet (EIP-6963, plus legacy
// window.ethereum / Phantom) and asks the user which one to use on "Connect Wallet".
// The app reads window.__dtWallet, a provider that routes calls to the chosen wallet.
(() => {
  const KEY = "dt.wallet.rdns";
  const found = new Map(); // rdns -> { info, provider }

  window.addEventListener("eip6963:announceProvider", (e) => {
    const { info, provider } = e.detail || {};
    if (info?.rdns && provider) found.set(info.rdns, { info, provider });
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));

  function legacy() {
    const list = [];
    const eth = window.ethereum;
    const known = new Set([...found.values()].map((w) => w.provider));
    const add = (p, name, rdns) => p && !known.has(p) && list.push({ info: { name, rdns, icon: "" }, provider: p });
    if (eth?.providers?.length) eth.providers.forEach((p, i) => add(p, p.isMetaMask ? "MetaMask" : p.isCoinbaseWallet ? "Coinbase Wallet" : `Wallet ${i + 1}`, `legacy.${i}`));
    else add(eth, eth?.isRabby ? "Rabby" : eth?.isMetaMask ? "MetaMask" : "Browser wallet", "legacy.ethereum");
    add(window.phantom?.ethereum, "Phantom", "legacy.phantom");
    return list;
  }
  const wallets = () => [...found.values(), ...legacy()];

  // ---------- WalletConnect (phone / hardware wallets) ----------
  const WC_RDNS = "walletconnect";
  let wcProjectId = null, wcWallet = null;
  fetch("/api/v1/config").then((r) => r.json()).then((c) => (wcProjectId = c.walletConnectProjectId || null)).catch(() => {});
  async function walletConnect(connectNow) {
    if (wcWallet) return wcWallet;
    const { EthereumProvider } = await import("https://esm.sh/@walletconnect/ethereum-provider@2.26.1");
    const provider = await EthereumProvider.init({
      projectId: wcProjectId,
      chains: [42161],
      optionalChains: [1, 10, 8453, 137, 56],
      showQrModal: true,
      methods: ["eth_requestAccounts", "eth_accounts", "eth_chainId", "personal_sign", "eth_signTypedData_v4", "wallet_switchEthereumChain", "wallet_addEthereumChain"],
      metadata: { name: "doubletuals", description: "Dual perps on Hyperliquid", url: location.origin, icons: [] },
    });
    if (connectNow && !provider.session) await provider.connect();
    if (!provider.session) return null;
    wcWallet = { info: { name: "WalletConnect", rdns: WC_RDNS, icon: "" }, provider };
    provider.on?.("disconnect", () => { wcWallet = null; if (chosen?.info.rdns === WC_RDNS) { chosen = null; localStorage.removeItem(KEY); } });
    return wcWallet;
  }

  let chosen = null;
  const listeners = new Map(); // event -> Set(fn)
  function choose(w) {
    if (chosen === w) return;
    if (chosen?.provider?.removeListener) for (const [ev, fns] of listeners) fns.forEach((fn) => chosen.provider.removeListener(ev, fn));
    chosen = w;
    localStorage.setItem(KEY, w.info.rdns);
    if (w.provider.on) for (const [ev, fns] of listeners) fns.forEach((fn) => w.provider.on(ev, fn));
  }
  async function saved() {
    const rdns = localStorage.getItem(KEY);
    if (rdns === WC_RDNS) {
      for (let i = 0; i < 20 && !wcProjectId; i++) await new Promise((r) => setTimeout(r, 100));
      return wcProjectId ? walletConnect(false).catch(() => null) : null;
    }
    return wallets().find((w) => w.info.rdns === rdns) || null;
  }

  // ---------- modal ----------
  const css = `
  .dtw-back{position:fixed;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;z-index:99999;font-family:"Instrument Sans",system-ui,sans-serif}
  .dtw{background:#1f1f22;color:#f2f2f3;border:1px solid #2e2e33;border-radius:16px;width:340px;max-width:calc(100vw - 32px);padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.5)}
  .dtw h3{margin:0 0 4px;font-size:17px;font-weight:600}.dtw p{margin:0 0 16px;color:#9a9aa2;font-size:13px}
  .dtw button.w{display:flex;align-items:center;gap:12px;width:100%;padding:12px;margin:0 0 8px;background:#26262a;border:1px solid #2e2e33;border-radius:12px;color:inherit;font:inherit;font-size:15px;cursor:pointer;text-align:left}
  .dtw button.w:hover{background:#2e2e34;border-color:#45454d}
  .dtw img,.dtw .ph{width:28px;height:28px;border-radius:8px;background:#38383f;flex:none}
  .dtw .x{display:block;margin:8px auto 0;background:none;border:0;color:#9a9aa2;font:inherit;font-size:13px;cursor:pointer}
  .dtw .empty{color:#c9c9cf;font-size:14px;line-height:1.5}`;
  function pick() {
    return new Promise((resolve, reject) => {
      window.dispatchEvent(new Event("eip6963:requestProvider"));
      setTimeout(() => {
        const list = wallets();
        const back = document.createElement("div");
        back.className = "dtw-back";
        back.innerHTML = `<style>${css}</style><div class="dtw" role="dialog" aria-label="Choose a wallet"><h3>Connect a wallet</h3><p>Choose which wallet to trade with.</p><div class="l"></div><button class="x" type="button">Cancel</button></div>`;
        const l = back.querySelector(".l");
        if (wcProjectId) list.push({ info: { name: "WalletConnect · phone or hardware wallet", rdns: WC_RDNS, icon: "" }, wc: true });
        if (!list.length) l.innerHTML = `<div class="empty">No EVM wallet found in this browser. Install MetaMask, Rabby, Phantom, Coinbase Wallet or another EVM wallet extension, then reload.</div>`;
        for (const w of list) {
          const b = document.createElement("button");
          b.type = "button"; b.className = "w";
          const icon = w.info.icon && /^data:image\/|^https:/.test(w.info.icon) ? Object.assign(document.createElement("img"), { src: w.info.icon, alt: "" }) : Object.assign(document.createElement("span"), { className: "ph" });
          b.append(icon, document.createTextNode(w.info.name));
          b.onclick = async () => {
            back.remove();
            if (!w.wc) return resolve(w);
            try {
              const c = await walletConnect(true);
              c ? resolve(c) : reject(Object.assign(new Error("User rejected the request: WalletConnect was closed."), { code: 4001 }));
            } catch (e) { reject(Object.assign(new Error(/reject|closed|cancel|reset/i.test(String(e?.message)) ? "User rejected the request." : "WalletConnect failed: " + (e?.message || e)), { code: 4001 })); }
          };
          l.append(b);
        }
        const cancel = () => { back.remove(); reject(Object.assign(new Error("User rejected the request: wallet selection cancelled."), { code: 4001 })); };
        back.querySelector(".x").onclick = cancel;
        back.addEventListener("click", (e) => e.target === back && cancel());
        document.body.append(back);
      }, 150);
    });
  }

  // ---------- provider the app talks to ----------
  window.__dtWallet = {
    async request(args) {
      if (args?.method === "eth_requestAccounts") {
        const w = await pick();
        choose(w);
        return w.provider.request(args);
      }
      const w = chosen || (await saved());
      if (!w) throw Object.assign(new Error("No wallet selected. Click Connect Wallet."), { code: 4100 });
      if (!chosen) choose(w);
      return w.provider.request(args);
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      if (chosen) chosen.provider.on?.(ev, fn);
      else saved().then((w) => w && !chosen && choose(w));
    },
    removeListener(ev, fn) {
      listeners.get(ev)?.delete(fn);
      chosen?.provider?.removeListener?.(ev, fn);
    },
  };
})();
