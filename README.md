# Pantry

**Self-hosted household grocery list, pantry inventory, AI dinner planner, and fill-only Instacart cart builder.**

[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Docker Ready](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](#quickstart-with-docker)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Paste one product link, match it across your other grocery stores, track real-time prices and delivery fees, fill your Instacart carts in parallel, and turn whatever is in your kitchen into dinners your household actually wants to eat.

**Fill-only by design:** Pantry runs locally on your own machine using your own logged-in Instacart browser session. It never opens checkout, never touches payment controls, never places an order, and never removes items already in your carts. You review every cart and check out yourself on Instacart.

---

## What It Does

- **Any Instacart store:** Add up to 12 stores with their Instacart retailer slugs (Aldi, Costco, Kroger, Target, Publix, Sprouts, Safeway, Wegmans, H-E-B, or any store Instacart serves at your address) along with each store's delivery fee, service fee percentage/minimum, free-delivery threshold, and order minimum.
- **Paste one link, match across stores:** Paste a single Instacart product link and Pantry finds the exact same product ID at your other stores automatically. With an optional Anthropic API key (BYOK), it also searches stores that carry a store-brand equivalent, checks package size within 15%, auto-links close matches, and surfaces size/variety mismatches as one-tap suggestions.
- **Price scouting and fee-aware smart cart plans:** Refreshes prices and stock across your saved store links (on demand or via an optional nightly cron endpoint), then runs a subset-enumeration planner across your enabled stores to suggest a low-total store split including delivery and service fees. You review the plan first, then Pantry fills all planned carts in parallel tabs and verifies each cart back against the plan.
- **One-click single-store fills:** Assigns each needed item to its favorite store (if set) or cheapest cached in-stock store, consolidates small under-5-item stores automatically, and fills one store's cart on demand.
- **Pantry inventory and restock cadences:** Track on-hand unit counts grouped by aisle. Hitting `0` automatically marks an item as needed; restocking clears it. Optional per-item restock cadences surface "due for restock" reminders.
- **BYOK AI dinner recipes with a feedback loop:** Generates 4 dinner recipes from items currently on hand, tailored to your household profile (adults, kids, servings, allergies, dietary rules, likes/dislikes). Favorites organize by dish type, and past ratings (`Liked it` / `Meh` / `Pass`) feed back into future suggestions. Everything except recipe generation and AI cross-store matching works with zero API key.

---

## Important Notice (Local Personal Automation)

- Pantry automates a local Chromium browser logged into **your own** Instacart account on **your own** machine.
- It is **strictly fill-only**: it never navigates to checkout, never submits payment or 2FA codes, never places orders, and never decreases or clears items already in a cart.
- It is designed for **one household and one app instance** per install (because a single local Chromium profile and single-flight run lock back the browser).
- Instacart's page markup can change without notice, and automated browsing may conflict with retailer terms of service. Use responsibly on your own personal account. Pantry is not affiliated with, endorsed by, or sponsored by Instacart or Anthropic.

---

## Quickstart with Docker

### 1. Clone and configure `.env`

```bash
git clone https://github.com/SarrisBuilt/pantry.git
cd pantry
cp .env.example .env
```

Generate the secrets you need:

```bash
# Session signing secret (AUTH_SECRET)
openssl rand -hex 32

# Two database passwords (POSTGRES_PASSWORD and APP_DB_PASSWORD)
openssl rand -hex 24
openssl rand -hex 24
```

Build the app image and generate your login password hash (`AUTH_PASSWORD_HASH`):

```bash
docker compose build app
docker compose run --rm --no-deps app node scripts/set-password.mjs
```

Paste the printed `AUTH_PASSWORD_HASH=...` line into `.env`, set `AUTH_USERNAME`, `AUTH_SECRET`, `POSTGRES_PASSWORD`, and `APP_DB_PASSWORD`, and optionally add `ANTHROPIC_API_KEY`.

### 2. Start the stack

```bash
docker compose up -d
```

Docker starts PostgreSQL 16, runs the one-shot `init` service (versioned Prisma migrations, restricted `app_user` role, forced row-level security, and initial household seed), fixes `./data` ownership for uid `1000`, and boots the app on **http://127.0.0.1:3008**.

### 3. Connect your Instacart session

Docker runs headless, so import your logged-in Instacart cookies once (and again whenever Instacart expires your session):

1. In your everyday browser, log into `instacart.com` and select your delivery address.
2. Export `instacart.com` cookies as JSON (including `httpOnly` cookies) using a browser extension such as Cookie-Editor.
3. Save the file to `./data/instacart-cookies.json`.
4. Run the import and **delete the cookie file immediately** (it is equivalent to your account password):

```bash
docker compose exec app npm run instacart:import
rm -f ./data/instacart-cookies.json
```

### 4. Add your stores

Discover the exact Instacart retailer slugs available at your delivery address:

```bash
docker compose exec app npm run instacart:retailers
```

Open **http://localhost:3008**, sign in, open **Stores & settings**, and add the stores you shop along with their fees and minimums.

---

## Running Locally with Node 24+ (No Docker)

Requires **Node 24+**, **PostgreSQL 16+**, and Playwright Chromium (`npx playwright install chromium`).

```bash
git clone https://github.com/SarrisBuilt/pantry.git
cd pantry
npm install
cp .env.example .env
cp .env.admin.example .env.admin
```

1. Put your privileged PostgreSQL connection string (`DATABASE_URL`) and desired `APP_DB_PASSWORD` in `.env.admin` (**never** put `DATABASE_URL` in `.env`, because Next.js loads `.env` at runtime).
2. In `.env`, set `APP_DATABASE_URL` (using `app_user` and the same `APP_DB_PASSWORD`), `AUTH_USERNAME`, `AUTH_SECRET`, and `AUTH_PASSWORD_HASH` (`npm run set-password`).
3. Initialize the database, build, and start:

```bash
npm run db:init
npm run build
npm start
```

On a machine with a display, you can log into Instacart interactively in a visible browser window instead of exporting cookies:

```bash
npm run instacart:login
```

---

## Using It on Your Phone or Behind HTTPS

By default, Docker publishes port `3008` only on `127.0.0.1` (`BIND_HOST=127.0.0.1`) and local Node listens only on `127.0.0.1`.

### Option 1: Reverse proxy or tunnel over HTTPS (recommended)

Keep `BIND_HOST=127.0.0.1` and point Caddy, nginx, Traefik, Tailscale Serve, or a Cloudflare Tunnel at `127.0.0.1:3008`:

```env
APP_URL=https://pantry.example.com
TRUST_PROXY=xff          # use "cloudflare" for Cloudflare / Cloudflare Tunnel
```

Setting an `https://` `APP_URL` automatically enables `__Host-pantry_session` `Secure` cookies, HSTS, and server-action origin checks. With Docker, rebuild after changing `APP_URL` (`docker compose up -d --build`).

### Option 2: Trusted home LAN (plain HTTP)

```env
BIND_HOST=0.0.0.0
APP_URL=http://192.168.1.50:3008
TRUST_PROXY=0
```

Only expose plain HTTP on a trusted private network.

---

## Optional Overnight Price Scout

Set `CRON_SECRET` in `.env` (e.g. `openssl rand -hex 24`) to enable `POST /api/cron/scout`, which refreshes prices older than 24 hours while sharing the same single-flight browser lock as the UI.

Example crontab entry (runs daily at 5:15 AM):

```cron
15 5 * * * curl -fsS -X POST -H "x-cron-secret: YOUR_CRON_SECRET" http://127.0.0.1:3008/api/cron/scout >/dev/null
```

---

## Bring Your Own AI Key (Optional)

Everything except **Recipes** and **AI cross-store product matching** works without an API key (exact same-product-ID matching across stores still works without AI).

To enable both, set `ANTHROPIC_API_KEY` from [console.anthropic.com](https://console.anthropic.com/) in `.env`:

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | *(empty)* | Your Anthropic API key, billed directly to your account. |
| `RECIPE_MODEL` | `claude-sonnet-4-6` | Model used for generating structured dinner recipes. |
| `MATCHER_MODEL` | `claude-haiku-4-5` | Fast model used for naming pasted products and comparing search results. |

---

## How the Optimizer Works

The smart cart planner uses a **subset-enumeration heuristic** across up to **12 enabled stores** (`4,095` subsets). Within each candidate store subset, every needed item is assigned to its cheapest in-stock store scaled by that store's percentage service fee; flat delivery fees, free-delivery thresholds, service-fee minimums, and order minimums are then applied per store.

Because item assignment inside a subset is greedy, the planner will not deliberately pay more for an item to push a store across an order minimum or free-delivery threshold. It is an estimate shown for your review before any cart is touched.

---

## Security and Isolation

- **Strict dual-role PostgreSQL RLS:** Privileged `DATABASE_URL` is used only by the one-shot `init` step (`scripts/init-db.mjs`). The running app connects solely as `app_user` (`APP_DATABASE_URL`), which owns no database objects, has no superuser/BYPASSRLS/CREATEROLE rights, and has no bypass policy (`is_owner` does not exist). The app verifies its connected database role before running its first tenant query.
- **Browser navigation guard:** Every automated browser context runs with service workers blocked, strict Instacart URL/slug validation, `ctx.route` pre-request filtering (including blocking all popup navigations before their first request), and Chromium CDP Fetch interception across every HTTP redirect hop.
- **Cross-process profile lock:** Web actions and CLI scripts share an OS-backed exclusive SQLite lock (`node:sqlite`) in `DATA_DIR` so concurrent runs cannot corrupt the Chromium profile and crashed processes release immediately.
- **Auth hardening:** `bcryptjs` password verification (constant-time username check + dummy hash round on unknown usernames), `HS256` JWT sessions (`jose`), explicit single-header `TRUST_PROXY` login rate limiting (8 attempts per 15 minutes), and strict security headers.
- **Keep `./data` private:** `./data/instacart-profile` holds your logged-in Instacart session. If you enable `INSTACART_DIAG=1`, failure screenshots under `./data/diag` may show your delivery address.

---

## Configuration Reference

| Variable | Default | Description |
|---|---|---|
| `AUTH_USERNAME` | `household` | Login username. |
| `AUTH_PASSWORD_HASH` | *(required)* | Generated by `npm run set-password`. |
| `AUTH_SECRET` | *(required)* | Session signing key (at least 32 bytes). |
| `APP_URL` | `http://localhost:3008` | Public URL used for origin checks, HSTS, and cookie security. |
| `ALLOWED_ORIGINS` | *(empty)* | Extra comma-separated `host:port` origins for Server Actions. |
| `COOKIE_SECURE` | *(auto)* | Force `Secure` + `__Host-` cookie on (`1`) or off (`0`). |
| `TRUST_PROXY` | `0` | Proxy IP header to trust for rate limiting: `0`, `xff`, or `cloudflare`. |
| `PORT`, `BIND_HOST` | `3008`, `127.0.0.1` | Host port and bind interface (Docker). |
| `HOST` | `127.0.0.1` | Bind address (local Node). |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | `pantry`, *(required)*, `pantry` | Postgres container credentials (Docker only). |
| `APP_DB_PASSWORD` | *(required)* | Password assigned to restricted `app_user` (12 to 128 URL-safe chars). |
| `APP_DATABASE_URL` | *(local Node)* | Runtime connection string for `app_user` (Docker sets this automatically). |
| `HOUSEHOLD_ID` | `1` | Household ID served by this single-household instance. |
| `SEED_HOUSEHOLD_NAME`, `SEED_OWNER_EMAIL` | `My Household`, `owner@example.com` | Initial household name and owner record created by `db:init`. |
| `ANTHROPIC_API_KEY` | *(empty)* | Optional Anthropic API key for recipes and AI cross-store matching. |
| `RECIPE_MODEL`, `MATCHER_MODEL` | `claude-sonnet-4-6`, `claude-haiku-4-5` | Optional Anthropic model overrides. |
| `CRON_SECRET` | *(empty)* | Secret for `POST /api/cron/scout` (`x-cron-secret` header). |
| `DATA_DIR` | `./data` | Storage folder for Instacart browser profile, lock, and optional diag screenshots. |
| `INSTACART_HEADLESS` | `true` | Set `false` locally (with a display) to watch Chromium run. |
| `INSTACART_DIAG` | `0` | Set `1` to save failure screenshots under `DATA_DIR/diag`. |

---

## Backups and Upgrades

**Backup PostgreSQL (Docker):**

```bash
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-pantry}" "${POSTGRES_DB:-pantry}" > pantry-backup.sql
```

**Upgrade:**

```bash
git pull
docker compose up -d --build
```

The `init` service automatically applies any new Prisma migrations and re-applies `prisma/rls.sql` safely before starting `app`. For local Node installs, run `npm install && npm run db:init && npm run build` and restart.

---

## Development and Tests

```bash
# Unit + real-Chromium navigation-guard + multi-process lock tests (no DB or API key needed)
npm test

# Lint and production build
npm run lint
npm run build

# Live PostgreSQL RLS, role-ownership, and store-slug-trigger integration tests
# (requires DATABASE_URL in .env.admin and APP_DATABASE_URL in .env)
npm run test:rls
```

## License

[MIT](LICENSE). Not affiliated with or endorsed by Instacart or Anthropic.
