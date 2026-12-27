# Tomato Dispatch

Zero-dependency food delivery dispatch backend built with Node.js 22.13+ (`node:http`, `node:sqlite`).

- **Demo UI:** `http://localhost:3000/` (requires `EVAL_HOOKS=true`)
- **API Docs:** `/docs` and `/openapi.json`
- **Health Check:** `/health`
- **Live Tracking (SSE):** `GET /api/orders/:id/track` (`Authorization: Bearer <token>` or `?token=<token>`)

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, data model, and trade-offs.

## Quick Setup

Requires **Node.js >= 22.13**.

1. Copy `.env.example` to `.env` and fill in your secrets (or pass env vars directly).
2. Run the test suite:
   ```bash
   npm test
   ```
3. Start the server:
   - **macOS / Linux / Git Bash:**
     ```bash
     EVAL_HOOKS=true WEBHOOK_SECRET=whsec_aiopen_r2_test JWT_SECRET=change-me npm start
     ```
   - **Windows PowerShell:**
     ```powershell
     $env:EVAL_HOOKS="true"; $env:WEBHOOK_SECRET="whsec_aiopen_r2_test"; $env:JWT_SECRET="change-me"; npm start
     ```
4. Optional — run the 200-order / 100-rider simulation against a running server:
   ```bash
   npm run simulate
   ```

## Environment Variables

Full template in [.env.example](.env.example):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `DB_PATH` | `tomato.db` | SQLite database file path (`Dockerfile` sets `/data/tomato.db`) |
| `JWT_SECRET` | random per boot | HS256 signing secret for auth tokens (set in prod so restarts keep tokens valid) |
| `WEBHOOK_SECRET` | random per boot | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `EVAL_HOOKS` | `false` | Set `true` to enable `POST /api/eval/actors` and the demo UI |
| `ADMIN_EMAIL` | unset | Optional admin account email created on startup |
| `ADMIN_PASSWORD` | unset | Optional admin account password created on startup |
| `OFFER_TTL_MS` | `30000` | Rider offer expiry time in ms |
| `OFFLINE_MS` | `60000` | Silence threshold before a rider is excluded from matching |
| `RADIUS_KM` | `5` | Maximum pickup search radius in km |
| `RIDER_SPEED_KMH` | `20` | Assumed rider speed used in ETA calculations |
| `ANTHROPIC_API_KEY` | unset | Optional; without it, `/api/support/ask` returns templated grounded replies |
| `SUPPORT_MODEL` | `claude-haiku-5-5` | Optional Anthropic model name for `/api/support/ask` |
| `BASE_URL` | `http://localhost:3000` | Target URL for `scripts/simulate.mjs` |

## Test Logins & Actors

No passwords are hardcoded in the database by default. Use any of these to test:

- **Demo UI / Eval actors** (`EVAL_HOOKS=true`):
  - Open `/` and click **Place order** — the UI automatically calls `POST /api/eval/actors` to create a customer, restaurant, and rider with JWT tokens.
  - Or call `POST /api/eval/actors` directly with `{ "riders": 2, "restaurants": 1, "customers": 1, "near": { "lat": 8.5241, "lng": 76.9366 }, "rider_capacity": 2 }`.
  - Eval riders must send a location ping (`POST /api/riders/:id/location`) before receiving offers.
- **Standard accounts:** register via `POST /api/auth/register` (roles: `customer`, `restaurant`, `rider`; password 8+ chars) and log in via `POST /api/auth/login`.
- **Admin account (for `GET /api/ops/delays`):** set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting the server, then log in via `POST /api/auth/login`.

## Feature Status

| Feature | Status | Notes |
| --- | --- | --- |
| Auth (`register` / `login`, JWT, scrypt) | Working | Validates `role`, `email`, `password`, `location`, `capacity` (fixed mass-assignment via `location`) |
| Idempotent orders (`Idempotency-Key`) | Working | Enforces `UNIQUE(customer_id, idem_key)` and body hash conflict check; rejects non-finite totals |
| Payment webhook (HMAC-SHA256 + timestamp + dedup) | Working | Verifies raw body signature and 300 s window; handles `payment.succeeded` before `ACCEPTED` |
| Transactional rider dispatch & offer expiry | Working | Durable `jobs` table, 100 ms worker, one live offer per order, capacity counts open offers |
| Rider location grid & offline filtering | Working | In-memory 0.01° cells with 60 s offline sweep |
| Live tracking (SSE) & ETA | Working | `snapshot`, `status`, `location` events with 10 s heartbeat |
| Order support (`/api/support/ask`, `get_order` tool) | Working | Uses Anthropic API when `ANTHROPIC_API_KEY` is set; grounded template fallback otherwise |
| Ops delay diagnostics (`/api/ops/delays`) | Working | Admin-only rule-based delay reasons |
| API docs (`/docs` & `/openapi.json`) | Working | Styled with `/style.css` matching the main app |
| Interactive demo UI (`/`) & simulation script | Working | Verified 200/200 delivered in `scripts/simulate.mjs` |
| Multi-instance scaling (Redis / Postgres) | Not built | Single-instance design; see `ARCHITECTURE.md` |
| Auto-reassign offline assigned rider | Not built | Flagged as `RIDER_OFFLINE` in `/api/ops/delays` |
| Menu / server-side pricing service | Not built | Prices come from the request body |

## Deployment

This app requires **one persistent Node.js process** (SQLite + in-memory geo grid + SSE + background worker), so deploy using the included `Dockerfile` on a container host with a single instance (e.g., **Render**, **Railway**, or **Fly.io**).

### Render (recommended — Blueprint included)

This repo includes [render.yaml](render.yaml) configured for a single-instance Docker web service with `/health` check:

1. Push this repo to GitHub (public).
2. In Render, click **New +** → **Blueprint** (or **Web Service**) and select your repository.
3. Configure these environment variables in Render:

| Variable | Value on Render | Notes |
| --- | --- | --- |
| `PORT` | `3000` | Matches `EXPOSE 3000` in `Dockerfile` (Render also injects `PORT`) |
| `DB_PATH` | `/data/tomato.db` | Matches `/data` created in `Dockerfile` (attach a persistent disk at `/data` on paid plans to persist across restarts) |
| `JWT_SECRET` | Auto-generated (`generateValue: true`) | Long random secret so tokens stay valid across restarts |
| `WEBHOOK_SECRET` | Prompted (`sync: false`) | Set a strong secret in the Render dashboard (use `whsec_aiopen_r2_test` only if you want the demo UI input default to work as-is) |
| `EVAL_HOOKS` | `true` | Enables `/api/eval/actors` so the interactive demo UI on `/` works |
| `OFFER_TTL_MS` | `30000` | Optional tuning |
| `OFFLINE_MS` | `60000` | Optional tuning |
| `RADIUS_KM` | `5` | Optional tuning |
| `RIDER_SPEED_KMH` | `20` | Optional tuning |
| `SUPPORT_MODEL` | `claude-haiku-5-5` | Optional; used only if `ANTHROPIC_API_KEY` is set |
| `ADMIN_EMAIL` | Optional (`sync: false`) | Set if you want an admin account for `GET /api/ops/delays` |
| `ADMIN_PASSWORD` | Optional (`sync: false`) | Password for the admin account |
| `ANTHROPIC_API_KEY` | Optional (`sync: false`) | Leave blank to use templated grounded support answers |

4. After deploy, verify in an incognito window:
   - `GET /health` → `{"ok":true}`
   - `GET /` → demo flow works end-to-end
   - `GET /docs` → API docs load with styling

> **Free tier note:** Render's free plan does not include a persistent disk, so `/data/tomato.db` resets on redeploy/sleep. The demo flow on `/` still works because **Place order** creates fresh actors. For persistent SQLite storage across restarts, attach a persistent volume at `/data` (Render paid disk, Railway, or Fly.io).

## AI Usage Log

- **Audit & debugging (Antigravity):** Reviewed all source files, identified and reproduced bugs (`register()` spreading `...b.location` over validated fields, missing `kind === 'offers'` check on the offer-accept route, missing `Number.isFinite(total)` check in `createOrder()`), diagnosed `EADDRINUSE` on port 3000 (previous `node src/server.mjs` instance running), and stopped/restarted the server.
- **UI styling (Antigravity):** Styled `/docs` (`src/docs.mjs` + `public/style.css`) so the API docs link and match the main app stylesheet.
- **Documentation (Antigravity):** Generated `.env.example`, `ARCHITECTURE.md`, and expanded `README.md` for submission readiness.
- **Verification (Antigravity):** Checked syntax, ran `npm test`, and verified live HTTP responses for `/`, `/docs`, `/style.css`, and bug fixes.
