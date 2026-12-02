# doubletuals: frontend + backend

Dual-perp trading on Hyperliquid: two perpetuals traded as one position.

- `public/`: the web app (landing page, `/app` trading, `/app/analytics`, `/docs`)
- `public/wallet-picker.js`: wallet chooser (every installed EVM wallet, plus WalletConnect)
- `public/deposit.js`: in-app deposit of USDC from HyperEVM to Hyperliquid (Circle CoreDepositWallet)
- `server.js`: Express server, market data, candles, analytics, wallet sign-in
- `trading.js`: quotes, safety checks, order intents, position ledger, order/trade/funding history

The server never holds keys or funds. The browser signs orders with a trading key the user
approves once (it cannot withdraw) and sends them straight to Hyperliquid. The server prices
quotes, builds the orders and keeps a record. Unified Hyperliquid accounts are supported.

## Run

```bash
npm install
npm start            # http://localhost:3000
```

Environment variables:

| Variable | Purpose |
| --- | --- |
| `PORT` | Port to listen on (default 3000) |
| `DOMAIN` | Domain shown in the sign-in message (default `doubletuals.xyz`) |
| `NODE_ENV=production` | Marks the session cookie `Secure` (use behind HTTPS) |
| `WC_PROJECT_ID` | WalletConnect project ID from cloud.reown.com (enables phone/hardware wallets) |

Data is stored in `data.json` (created on first run). Use a real database before serving many users.

## API (`/api/v1`)

`GET /config`, `GET /markets`, `GET /markets/:id/candles`, `GET /analytics`,
`POST /auth/challenge`, `POST /auth/verify`, `POST /auth/logout`, `GET /account`,
`POST /authorization`, `GET /positions`, `GET /orders`, `GET /trades`, `GET /funding/history`,
`POST /dual/quote`, `POST /dual/orders`, `POST /dual/intents/:id/report`,
`POST /dual/positions/:id/{close|reduce|recover}`

Real funds: start with small sizes.
