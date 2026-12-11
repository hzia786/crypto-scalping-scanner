# Crypto Scalping Scanner (Web / Edge)

**Author:** Hassan Zia — [seoxoom.com](https://seoxoom.com)  
**Product site:** [orbitzo.com](https://orbitzo.com)  
**Version:** 12.5.0  

Standalone **scalping decision-support** tool. Not a WordPress plugin.  
Runs on **Cloudflare Workers** (API) + **Cloudflare Pages** or **GitHub Pages** (UI).

This design avoids:

- PHP / WordPress execution time limits  
- Cloudflare **504** on long origin requests  
- Shared-host cron unreliability  

Scans run at the **edge**, talking directly to Binance public futures APIs.

---

## What it implements (V1 rules)

1. **Liquidity** — min 24h USDT quote volume  
2. **RVOL** — relative volume vs recent average  
3. **Volatility** — range expansion vs average  
4. **Open Interest** — change vs stored history (Cloudflare KV)  
5. **Direction** — EMA 9/21 + price structure  
6. **BTC relative strength** — coin % change vs BTC  
7. **Score 0–100** + shortlist (or watchlist if nothing fully qualifies)

**No trade execution.** Analysis only.

---

## Architecture

```
GitHub repo
├── frontend/          → Cloudflare Pages or GitHub Pages
├── worker/src/        → Cloudflare Worker (/api/scan, /api/coin)
├── wrangler.toml
└── README.md
```

| Layer | Host | Role |
|--------|------|------|
| UI | Cloudflare Pages or GitHub Pages | Dashboard, settings, results |
| API | Cloudflare Worker | Scan engine, indicators, OI history |
| OI store | Cloudflare KV | Previous OI snapshots |

---

## 1) Create KV namespace

```bash
npm install
npx wrangler login
npx wrangler kv namespace create OI_HISTORY
npx wrangler kv namespace create OI_HISTORY --preview
```

Paste the IDs into `wrangler.toml`:

```toml
[[kv_namespaces]]
binding = "OI_HISTORY"
id = "xxxxxxxx"
preview_id = "yyyyyyyy"
```

## 2) Deploy the Worker

```bash
npm run deploy:worker
```

Note the URL, e.g. `https://crypto-scalping-scanner.<account>.workers.dev`  
Example: `https://crypto-scalping-scanner.booking-swaylimo.workers.dev`

## 3) Deploy the frontend

### Option A — Cloudflare Pages

1. Push this repo to GitHub.  
2. Cloudflare Dashboard → **Pages** → Connect repo.  
3. Build settings:
   - Framework preset: **None**
   - Build command: *(empty)*
   - Output directory: `frontend`
4. Deploy.

### Option B — GitHub Pages

1. Repo **Settings → Pages**  
2. Source: Deploy from branch, folder `/frontend` (or use Actions to publish `frontend/`).  
3. Site will be on `https://<user>.github.io/<repo>/`

## 4) Connect UI to API

Open the live site → **Settings**:

- **API base URL** = your Worker URL (no trailing slash)  
- Adjust RVOL / volume / OI filters  
- **Save settings** (stored in browser `localStorage`)  
- **Run Scan Now**

---

## Quick links (after deploy)

| Link | Purpose |
|------|---------|
| `https://YOUR_WORKER.workers.dev/api/health` | Health check |
| `https://YOUR_WORKER.workers.dev/api/scan` | Full scan JSON |
| `https://YOUR_WORKER.workers.dev/api/coin?symbol=SOLUSDT` | Single coin |
| https://orbitzo.com | Product site |
| https://seoxoom.com | Author |

## API

### `GET /api/health`
```json
{ "ok": true }
```

### `GET /api/scan`
Query params (optional):

| Param | Default | Meaning |
|--------|---------|---------|
| `maxCoins` | 25 | Coins after liquidity filter |
| `minQuoteVolume` | 10000000 | Min 24h quote volume |
| `minRvol` | 1.5 | Min relative volume |
| `minVolatilityRatio` | 1.2 | Min range expansion |
| `minOiChangePct` | 2 | Min \|OI change\| % (when history exists) |
| `requireClearDirection` | false | Reject neutral |
| `shortlistSize` | 5 | Top N returned |

### `GET /api/coin?symbol=SOLUSDT`
Single-pair live analysis.

---

## Local development

```bash
npm install
npx wrangler dev
```

Worker: `http://127.0.0.1:8787`  

Open `frontend/index.html` via any static server, set API base to `http://127.0.0.1:8787`.

```bash
npx serve frontend
```

---

## Performance notes

- Coins analyzed in **parallel batches of 5** on the Worker.  
- Typical full scan: **5–25 seconds** (depends on `maxCoins`).  
- Worker CPU limits still exist, but are far higher than PHP shared hosting and **not** subject to Cloudflare 504 on a slow WordPress origin.  
- First OI scans have no history; after a few runs, OI change becomes meaningful via KV.

---

## Security

- Public market data only (no API keys required for Binance public endpoints).  
- Do not put private exchange keys in the Worker unless you add auth and secrets.  
- This tool does **not** place orders.

---

## License

GPL-2.0-or-later  

© Hassan Zia · Orbitzo

## Binance HTTP 403 from Cloudflare

Binance often blocks **Cloudflare Worker egress IPs**. API keys do **not** fix public `fapi` market-data bans.

This Worker defaults to:

1. **Bybit** linear  
2. **OKX** SWAP  
3. **Binance** (last)

### Check sources

`GET /api/sources`

### Force exchange

`GET /api/scan?exchange=bybit`  
`GET /api/scan?exchange=okx`

### Optional Binance proxy (VPS, not Cloudflare)

```toml
[vars]
BINANCE_DATA_API_BASE = "https://your-vps.example.com"
```
