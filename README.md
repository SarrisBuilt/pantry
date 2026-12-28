# Pantry

**Self-hosted grocery list, pantry tracker, and fill-only Instacart cart builder. Skip the Sunday store-hopping.**

[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Fill-Only Carts](https://img.shields.io/badge/Instacart-fill--only-92E393)](#privacy-safety--security)
[![Docker Ready](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](#quickstart)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Keep one household grocery list, track what is actually in your kitchen, compare live prices across your Instacart stores, and fill your carts in one tap without handing your data to a third-party app server. **Pantry** runs on your own machine with PostgreSQL row-level security, drives your own logged-in local Chromium session strictly **fill-only** (it never opens checkout or places an order), and adds optional BYOK Anthropic AI for dinner recipes and cross-store product matching for pennies per run.

![Pantry mobile interface: multi-store grocery list with live prices, fee-aware smart cart planner, and inventory-driven AI dinner recipes](docs/images/ui-strip.jpg)

---

## Why Pantry

- **Paste one link, match every store:** Drop in a single Instacart product link and Pantry automatically checks for the exact same product ID at your other stores. With an optional Anthropic API key, it also searches store-brand equivalents, compares package sizes within 15%, auto-links close matches, and flags size mismatches for one-tap review.
- **Any Instacart store at your address:** Add up to 12 stores using their Instacart retailer slugs (Aldi, Costco, Kroger, Target, Publix, Sprouts, Safeway, Wegmans, H-E-B, or anything Instacart delivers to you) along with each store's delivery fee, service fee, free-delivery threshold, and order minimum.
- **Fee-aware smart cart planner + parallel cart filling:** Scouts fresh prices and stock across your saved links, runs a subset-enumeration heuristic to estimate a low-total store split including fees, lets you review the plan first, fills every planned cart in parallel tabs, and checks each cart back against the plan.
- **One-click single-store fills:** Routes each needed item to its favorite store or cheapest in-stock store, consolidates small under-5-item stores automatically, and fills one store's cart on demand.
- **Pantry inventory and restock cadences:** Track on-hand counts grouped by aisle. Hitting `0` automatically marks an item as needed; restocking clears it. Optional per-item cadences surface "due for restock" reminders.
- **Inventory-driven AI dinner recipes (optional BYOK):** Turns what is actually on hand into 4 structured dinner recipes tailored to your household (adults, kids, servings, allergies, dietary rules, likes/dislikes), with favorites organized by dish type and a rating loop (`Liked it` / `Meh` / `Pass`) that shapes future batches.
- **Strictly fill-only & private:** Never opens checkout, never submits payment or 2FA codes, never removes items already in a cart, and never lowers existing quantities. Zero analytics, zero intermediate servers, and dual-role PostgreSQL RLS under the hood.

---

## Quickstart

### Run with Docker (recommended)

```bash
git clone https://github.com/SarrisBuilt/pantry.git
cd pantry
cp .env.example .env
```

Generate your secrets and login password hash:

```bash
# 1. Generate AUTH_SECRET, POSTGRES_PASSWORD, and APP_DB_PASSWORD
openssl rand -hex 32
openssl rand -hex 24
openssl rand -hex 24

# 2. Build the image and print your AUTH_PASSWORD_HASH line
docker compose build app
docker compose run --rm --no-deps app node scripts/set-password.mjs
```

Fill in `AUTH_USERNAME`, `AUTH_PASSWORD_HASH`, `AUTH_SECRET`, `POSTGRES_PASSWORD`, and `APP_DB_PASSWORD` in `.env` (plus `ANTHROPIC_API_KEY` if you want AI recipes and close-match store search), then start the stack:

```bash
docker compose up -d
```

Open **http://localhost:3008**. Docker automatically initializes PostgreSQL 16, applies versioned Prisma migrations, sets up the restricted `app_user` role with forced row-level security, fixes `./data` permissions for uid `1000`, and seeds your household.

#### Connect your Instacart session (headless / Docker)

1. Log into `instacart.com` in your everyday browser and pick your delivery address.
2. Export `instacart.com` cookies as JSON (including `httpOnly` cookies) with a browser extension such as Cookie-Editor and save them to `./data/instacart-cookies.json`.
3. Import the session, delete the cookie file right away, and list the exact retailer slugs available at your address:

```bash
docker compose exec app npm run instacart:import
rm -f ./data/instacart-cookies.json
docker compose exec app npm run instacart:retailers
```

Sign in at **http://localhost:3008**, open **Stores & settings**, and add the stores you shop.

### Run directly with Node 24+

Requires **Node 24+**, **PostgreSQL 16+**, and Playwright Chromium (`npx playwright install chromium`).

```bash
git clone https://github.com/SarrisBuilt/pantry.git
cd pantry
npm install
cp .env.example .env
cp .env.admin.example .env.admin
```

Put your privileged PostgreSQL `DATABASE_URL` and `APP_DB_PASSWORD` in `.env.admin` (**never** in `.env`, because the running app loads `.env`). Put `APP_DATABASE_URL` (connecting as `app_user`), `AUTH_USERNAME`, `AUTH_SECRET`, and `AUTH_PASSWORD_HASH` (`npm run set-password`) in `.env`, then initialize and start:

```bash
npm run db:init
npm run build
npm start
```

On a machine with a display, you can log into Instacart in a visible browser window instead of exporting cookies:

```bash
npm run instacart:login
```

---

## What It Costs (BYOK, Optional)

Everything core (grocery list, inventory, cadences, exact-ID cross-store linking, price scouting, smart cart planning, and parallel cart filling) runs for **$0 with no API key**.

If you add an `ANTHROPIC_API_KEY` from [console.anthropic.com](https://console.anthropic.com/), you pay Anthropic directly under your own key. Estimates as of **2026-12-28** in USD from Anthropic's standard API pricing (`$3/$15` per 1M input/output tokens for Sonnet 4.6, `$1/$5` for Haiku 4.5):

| Action | Default Model | Estimated Cost |
|---|---|---|
| Core grocery, inventory, price scout, exact-ID match, cart fills | *(none required)* | **$0** |
| Generate 4 dinner recipes from inventory | `claude-sonnet-4-6` | ~$0.03 to $0.04 |
| AI close-match search across stores (per pasted item) | `claude-haiku-4-5` | ~$0.002 (under $0.01) |

- Set a monthly spend limit in your Anthropic Console to cap usage.
- You can override either model with `RECIPE_MODEL` or `MATCHER_MODEL` in `.env`.

---

## Using It on Your Phone

By default, Docker publishes port `3008` only on `127.0.0.1` (`BIND_HOST=127.0.0.1`) and local Node binds only to `127.0.0.1`.

### Option 1: Trusted home Wi-Fi (fastest)

Set your computer's LAN IP in `.env`:

```env
BIND_HOST=0.0.0.0
APP_URL=http://192.168.1.50:3008
TRUST_PROXY=0
```

Open **http://192.168.1.50:3008** on your phone. Because traffic is plain HTTP, only use this on a trusted private network.

### Option 2: Private HTTPS via Tailscale Serve, Caddy, nginx, or Cloudflare Tunnel (recommended)

Keep Pantry bound to loopback (`BIND_HOST=127.0.0.1`) and let a reverse proxy or tunnel terminate HTTPS:

```env
APP_URL=https://pantry.example.com
TRUST_PROXY=xff          # use "cloudflare" behind Cloudflare / Cloudflare Tunnel
```

- **Tailscale Serve:** `tailscale serve --bg 3008`
- **Caddy:** `pantry.example.com { reverse_proxy 127.0.0.1:3008 }`
- **nginx / Cloudflare Tunnel:** point upstream at `http://127.0.0.1:3008`

An `https://` `APP_URL` automatically enables `__Host-pantry_session` `Secure` cookies, HSTS, and server-action origin validation. With Docker, rebuild after changing `APP_URL` (`docker compose up -d --build`).

**Install like a native app:** Open Pantry on your phone and tap **Add to Home screen** in your browser menu.

---

## Privacy, Safety & Security

- **Local personal automation, strictly fill-only:** Pantry drives a local Chromium browser logged into your own Instacart account on your own machine. It never navigates to checkout, never enters payment or SMS codes, never places an order, and never clears or reduces existing cart contents. Automated browsing may conflict with retailer terms of service and breaks if page markup shifts; use responsibly on your own account.
- **Single-household, single-instance:** Built for one household and one running app instance backed by `./data/instacart-profile` and an OS-backed cross-process SQLite lock (`node:sqlite`) so web runs and CLI scripts never collide. Keep `./data` private (it holds your Instacart session, and `INSTACART_DIAG=1` screenshots can show your delivery address).
- **Strict dual-role PostgreSQL RLS:** Privileged `DATABASE_URL` exists only inside the one-shot `init` step (`scripts/init-db.mjs`). The running app connects solely as `app_user` (`APP_DATABASE_URL`), which owns zero database objects, has no superuser/BYPASSRLS/CREATEROLE rights, and has no bypass policy. The app verifies its connected role before its first tenant query.
- **Hardened browser & auth:** Automated contexts block service workers, validate every Instacart product URL and store slug, abort off-domain/private-IP navigations and all popup requests before they leave Chromium (`ctx.route` + CDP Fetch across every redirect hop), and guard login with `bcryptjs` + constant-time username checks, `HS256` JWT sessions, explicit single-header `TRUST_PROXY` lockout (8 tries / 15 min), and strict framing/security headers.

---

## Configuration (`.env`)

Real environment variables always override `.env`.

| Variable | Default | Description |
|---|---|---|
| `AUTH_USERNAME` | `household` | Login username for the household. |
| `AUTH_PASSWORD_HASH` | *(required)* | Printed by `npm run set-password`. |
| `AUTH_SECRET` | *(required)* | Cookie signing secret (at least 32 bytes). |
| `APP_URL` | `http://localhost:3008` | Public URL; `https://` turns on `Secure`/`__Host-` cookies and HSTS. |
| `ALLOWED_ORIGINS` | *(empty)* | Extra comma-separated `host:port` origins allowed for Server Actions. |
| `COOKIE_SECURE` | *(auto)* | Force `Secure` cookies on (`1`) or off (`0`). |
| `TRUST_PROXY` | `0` | Trusted client-IP header for rate limiting: `0`, `xff`, or `cloudflare`. |
| `PORT`, `BIND_HOST` | `3008`, `127.0.0.1` | Host port and Docker bind interface (`HOST` for local Node). |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | `pantry`, *(required)*, `pantry` | Postgres container credentials (Docker only; never passed to `app`). |
| `APP_DB_PASSWORD` | *(required)* | Password for restricted `app_user` (12 to 128 URL-safe chars). |
| `APP_DATABASE_URL` | *(local Node)* | Runtime `app_user` connection string (Docker sets this automatically). |
| `HOUSEHOLD_ID`, `SEED_HOUSEHOLD_NAME`, `SEED_OWNER_EMAIL` | `1`, `My Household`, `owner@example.com` | Single household seeded once on first init. |
| `ANTHROPIC_API_KEY` | *(empty)* | Optional BYOK Anthropic key for recipes and AI cross-store matching. |
| `RECIPE_MODEL`, `MATCHER_MODEL` | `claude-sonnet-4-6`, `claude-haiku-4-5` | Optional Anthropic model overrides. |
| `CRON_SECRET` | *(empty)* | Enables `POST /api/cron/scout` (`x-cron-secret` header) for overnight price refreshes. |
| `DATA_DIR` | `./data` | Storage folder for Instacart browser profile, lock, and optional diag screenshots. |
| `INSTACART_HEADLESS`, `INSTACART_DIAG` | `true`, `0` | Show browser locally (`false`) or save failure screenshots (`1`). |

**Optional overnight price scout:** Set `CRON_SECRET` in `.env` and call it from cron:

```cron
15 5 * * * curl -fsS -X POST -H "x-cron-secret: YOUR_CRON_SECRET" http://127.0.0.1:3008/api/cron/scout >/dev/null
```

**Backups & upgrades (Docker):**

```bash
# Backup database
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-pantry}" "${POSTGRES_DB:-pantry}" > pantry-backup.sql

# Upgrade in place (init automatically applies new migrations + RLS)
git pull && docker compose up -d --build
```

---

## Development & Tests

```bash
# 94 unit, real-Chromium navigation-guard, and multi-process lock tests (no DB or API key, $0)
npm test

# Lint and production build
npm run lint && npm run build

# 11 live PostgreSQL RLS, role-ownership, and store-slug-trigger integration tests
npm run test:rls
```

- `src/lib/instacart-bot.mjs` + `src/lib/navigation-guard.mjs` hold the fill-only Playwright engine and pre-request redirect/popup guards.
- `src/lib/optimizer.ts` holds the fee-aware subset-enumeration cart planner (heuristic, up to 12 enabled stores; items are assigned greedily per subset, so the plan is always shown for review first).
- `src/lib/recipes.ts` + `src/lib/meal-profile.ts` hold the BYOK recipe generator and household profile prompts.
- `prisma/rls.sql` + `scripts/init-db.mjs` enforce strict dual-role tenant isolation.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Instacart or Anthropic.
