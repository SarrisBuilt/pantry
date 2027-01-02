# Pantry

**Self-hosted grocery list, pantry tracker, and fill-only Instacart cart builder. Skip the Sunday store-hopping.**

[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Fill-Only Carts](https://img.shields.io/badge/Instacart-fill--only-92E393)](#privacy-safety--security)
[![Docker Ready](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](#quickstart)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Keep one household grocery list, track what is actually in your kitchen, compare live prices across your Instacart stores, and fill your carts in one tap without handing your data to a third-party app server. **Pantry** runs on your own machine with PostgreSQL row-level security, drives your own logged-in local Chromium session strictly **fill-only** (it never opens checkout or places an order), and supports **optional AI on any provider**: your own API key (Anthropic, OpenAI, Google Gemini, OpenRouter), free local models via Ollama / LM Studio, or a subscription you already have through the `agy`, `claude`, or `codex` CLI. Keep several connected, and pick the provider, model and effort in the app. Zero vendor AI SDKs.

![Pantry mobile interface: multi-store grocery list with live prices, fee-aware smart cart planner, and inventory-driven AI dinner recipes](docs/images/ui-strip.jpg)

---

## Why Pantry

- **Paste one link, match every store:** Drop in a single Instacart product link and Pantry automatically checks for the exact same product ID at your other stores with no AI needed. Plug in any optional AI provider and it also searches store-brand equivalents, compares package sizes within 15%, auto-links close matches, and flags size mismatches for one-tap review.
- **Any Instacart store at your address:** Add up to 12 stores using their Instacart retailer slugs (Aldi, Costco, Kroger, Target, Publix, Sprouts, Safeway, Wegmans, H-E-B, or anything Instacart delivers to you) along with each store's delivery fee, service fee, free-delivery threshold, and order minimum.
- **Fee-aware smart cart planner + parallel cart filling:** Scouts fresh prices and stock across your saved links, runs a subset-enumeration heuristic to estimate a low-total store split including fees, lets you review the plan first, fills every planned cart in parallel tabs, and checks each cart back against the plan.
- **One-click single-store fills:** Routes each needed item to its favorite store or cheapest in-stock store, consolidates small under-5-item stores automatically, and fills one store's cart on demand.
- **Pantry inventory and restock cadences:** Track on-hand counts grouped by aisle. Hitting `0` automatically marks an item as needed; restocking clears it. Optional per-item cadences surface "due for restock" reminders.
- **Inventory-driven AI dinner recipes (optional):** Turns what is actually on hand into 4 structured dinner recipes tailored to your household (adults, kids, servings, allergies, dietary rules, likes/dislikes), with favorites organized by dish type and a rating loop (`Liked it` / `Meh` / `Pass`) that shapes future batches.
- **MCP server and Fit bridge (optional):** Let an MCP client read your pantry and add to the grocery list, or connect a Fit install so recipes aim for its dinner targets. Off until you set a token.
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

Fill in `AUTH_USERNAME`, `AUTH_PASSWORD_HASH`, `AUTH_SECRET`, `POSTGRES_PASSWORD`, and `APP_DB_PASSWORD` in `.env` (plus an optional AI provider key or local `AI_BASE_URL` if you want AI recipes and close-match store search), then start the stack:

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

Runs natively on **Linux, macOS and Windows** (no WSL needed), subscription CLIs included. Requires **Node 24+**, **PostgreSQL 16+**, and Playwright Chromium (`npx playwright install chromium`).

```bash
git clone https://github.com/SarrisBuilt/pantry.git
cd pantry
npm install
cp .env.example .env
cp .env.admin.example .env.admin
```

(In the Windows command prompt, `copy` instead of `cp`.) Put your privileged PostgreSQL `DATABASE_URL` and `APP_DB_PASSWORD` in `.env.admin` (**never** in `.env`, because the running app loads `.env`). Put `APP_DATABASE_URL` (connecting as `app_user`), `AUTH_USERNAME`, `AUTH_SECRET`, and `AUTH_PASSWORD_HASH` (`npm run set-password`) in `.env`, then initialize and start:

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

## Optional AI (API Key, Local Model or Subscription CLI)

Everything core (grocery list, pantry inventory, restock cadences, exact-ID cross-store linking, price scouting, smart cart planning, and parallel cart filling) runs for **$0 with no AI configured**.

AI is only used in **two optional places**:
1. **Dinner recipes** (`/recipes`): generates 4 structured dinner recipes from what is on hand.
2. **Cross-store close-match search** ("Find at other stores"): strips store brands into a search query, auto-names pasted links, and picks the closest match when another store does not carry the exact same product ID.

Pantry talks directly to whichever provider you choose: over HTTP with Node 24's built-in `fetch` (zero vendor AI SDKs), or through a CLI on the same machine that is signed in to your subscription. Set up one, or [as many as you like](#several-providers-at-once) and switch between them in the app:

| Provider | `.env` setting | Default recipe / matcher model | Billing |
|---|---|---|---|
| **None (core only)** | *(leave AI section blank)* | *(none)* | **$0** |
| **Local / OpenAI-compatible** (Ollama, LM Studio, OpenRouter, Groq, vLLM) | `AI_BASE_URL` + `AI_MODEL` (or `AI_RECIPE_MODEL`) | *(you set the model)* | **$0 local** (or server rates) |
| **Google Gemini** | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` | Direct Google AI API rates |
| **OpenAI** | `OPENAI_API_KEY` | `gpt-6-luna` | Direct OpenAI API rates |
| **Anthropic** | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` / `claude-haiku-4-5` | Direct Anthropic API rates |
| **Antigravity CLI** | Turn on in the app, or `AI_PROVIDER=agy` | `Gemini Helium (High)` | Your subscription (not tracked here) |
| **Claude CLI** | Turn on in the app, or `AI_PROVIDER=claude` | `sonnet` | Your subscription (not tracked here) |
| **Codex CLI** | Turn on in the app, or `AI_PROVIDER=codex` | `gpt-6-astra` | Your subscription (not tracked here) |

- **Pick provider, model and effort in the app:** **Stores & settings** has the active provider and a model and effort for each job (recipes and matching), saved per household. **Recipes** has the same pickers for a single batch.
- **Effort** is how hard a model thinks first. The app shows exactly the levels each model has, and no effort picker for a model without one:

  | Provider | Effort levels |
  |---|---|
  | Antigravity CLI | Part of the model name, such as `Gemini Neon (XHigh)`. The list is the one `agy` itself reports. |
  | Claude CLI | `sonnet`, `opus`: `low`, `medium`, `high`, `xhigh`, `max`. `haiku`: none. |
  | Codex CLI | `gpt-6-astra`: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. `gpt-5.6-luna`: the same without `ultra`. |
  | Anthropic | `claude-sonnet-4-6`: `low`, `medium`, `high`, `max`. The 5.5 and 5.6 models: also `xhigh`. `claude-haiku-4-5`: none. |
  | OpenAI | `low`, `medium`, `high`, `xhigh` |
  | Google Gemini | `gemini-3.5-flash-lite`: `minimal`, `low`, `medium`, `high`. `gemini-3.8-flash`: the same without `minimal`. |
  | Models you add yourself | None, unless you list what they take in `AI_CUSTOM_EFFORTS` (or one provider's own, such as `COMPATIBLE_CUSTOM_EFFORTS=low,medium,high`). Pantry does not guess. Only a model added in the app to an OpenAI-compatible server can be set to `low`, `medium`, `high` or `xhigh` without that; whether the server takes it is up to the server. |

  Every model with levels also has `default`, which sends nothing and leaves it to the provider. Without a pick, the Claude CLI starts on `high`, the Codex CLI on `medium`, and the APIs on `default`. Higher levels take longer and use more of your plan or budget.
- **Your own API models, added in the app:** the API models Pantry lists are only defaults. With an API provider picked, **Stores & settings** has **Custom API models**: type a model ID (`gemini-2.5-pro`, `provider/model` for OpenRouter, `llama3.2-vision:11b` for Ollama) and **Add** it, then pick it for a job and save. No change to `.env` and no restart. **Remove** takes it off again, once no job is saved with it. Pantry does not check that the provider has such a model. They are saved per household, and the subscription CLIs keep their own lists.
- **More models in `.env`:** `AI_MODELS` adds to the list of the default provider, and `ANTHROPIC_MODELS`, `OPENAI_MODELS`, `GEMINI_MODELS`, `COMPATIBLE_MODELS`, `CLAUDE_MODELS` or `CODEX_MODELS` to that of one provider (comma separated, 50 per provider in all, those added in the app included). These cannot be removed in the app.
- **Defaults in `.env`:** `AI_MODEL` (both jobs), `AI_RECIPE_MODEL`, or `AI_MATCHER_MODEL`, and `AI_EFFORT` (or one provider's own, such as `CLAUDE_EFFORT`). What is picked in the app wins while it is still on the list.
- For `AI_BASE_URL`, include the API prefix (usually `/v1`, e.g. `http://127.0.0.1:11434/v1` for local Ollama or `https://openrouter.ai/api/v1` for OpenRouter) and leave off `/chat/completions`. With Docker, use `http://host.docker.internal:11434/v1` for a server on the same machine (see [Local models with Docker](#local-models-with-docker)).
- `AI_OUTPUT_MODE` (for `AI_BASE_URL` only) defaults to `auto` (`json_schema` first, falling back once to `json_object` if unsupported); you can also set `json_schema`, `json_object`, or `prompt`. Use `prompt` if your server refuses both formats.
- **Stores & settings** always lists all seven providers. One that cannot be used is greyed, with the reason: a CLI that is not connected or turned off, and an API provider that is not set in `.env`, or is set but left out by `AI_PROVIDER`, `AI_API_PROVIDERS` or `AI_MODE`. The connection of an API provider is not tested, and a key is never shown.
- After editing `.env`, restart the app (local Node) or recreate its container (Docker); a plain `docker compose restart` keeps the old settings:

  ```bash
  docker compose up -d --no-deps --force-recreate app
  ```

- Always set a monthly spend cap in your cloud provider's billing console.

### Subscription CLIs (local Node only)

If you already pay for a plan that comes with the Antigravity (`agy`), Claude Code (`claude`), or Codex (`codex`) CLI, Pantry can ask it instead of an API. Install the CLI on the machine that runs Pantry, sign in with your subscription as the same user, then open **Stores & settings** and turn it on. Nothing has to be set in `.env`.

- **Off until you say so:** the page shows which CLIs are installed and signed in, with a switch for each. Being installed is not enough to be used. Looking at a CLI only reads its help text, sign-in, plan and model list; it is never asked a question for that, and the answer is kept for about 15 seconds (**Refresh** asks again).
- **The switch wins over `.env`:** naming a CLI in `AI_PROVIDER`, `AI_SUB_PROVIDER` or `AI_SUB_PROVIDERS` turns it on for a household that never touched the switch. Once somebody has, their choice holds, also after a restart or a change of `.env`.
- **Turning off the one in use pauses AI:** recipes and close matches stop until somebody picks and saves another provider. The same happens when the CLI is no longer signed in, or when the API key of the saved provider is removed from `.env`. Pantry never moves to another provider on its own.

The Docker image contains none of the CLIs, so this needs [Pantry on local Node](#run-directly-with-node-24).

- **No API key, no fallback:** the CLI gets a short list of environment variables and none of your keys. When it fails, or the plan is used up, Pantry says so and stops; it never turns to an API key.
- **Checked before each question:** the sign-in has to prove to be a subscription (`claude auth status`, `codex login status`, or the plan and quota `agy` reports). An API-key sign-in, a plan Pantry does not know, or an answer it cannot read ends the run before anything is sent.
- **Codex works from a copy of its sign-in:** each run gets a checked, private snapshot of `auth.json` from `CODEX_HOME` (default `~/.codex`), and nothing else from that folder; `AGENTS.md` files in folders above are not read either. It has to be a regular file that is not behind a link, neither itself nor a folder above it, and has no second name (hard link); on Linux and macOS with mode `600`. A sign-in kept only in the system keyring is not supported: put `cli_auth_credentials_store = "file"` in `config.toml` of the same folder and run `codex login` again. On macOS this is the first thing to check. Renewals are not made on the copy, so when the session is about to expire Pantry asks you to run `codex` once; if that is not enough, run `codex login` again.
- **No tools:** each run gets an empty private folder under `./data/tmp`, with built-in tools, MCP servers, hooks, and personal settings turned off. A tool that starts anyway gets the program killed at once. The first time a CLI is used, Pantry reads its `--help` and refuses a version that lacks one of the flags this depends on.
- **Usage is not tracked here:** look at your plan's own usage page. For `agy`, Pantry stops at 3% of the quota left (`AGY_QUOTA_RESERVE`; `0` uses it all), and `AGY_REQUIRE_TIER` can insist on a plan by name.
- **Not in PATH?** Set `AGY_BIN`, `CLAUDE_BIN`, or `CODEX_BIN` to the full path of the program, or of its Node script (`.js`, `.mjs`, `.cjs`).

#### On Windows

- **No shell in between:** Pantry starts an `.exe` directly. For a CLI installed with npm it reads the `.cmd` file npm made, finds the Node script in it, and runs that. It accepts only files exactly as npm, pnpm and yarn write them for a Node script in a folder below; for any other `.cmd` or `.bat` (also pnpm's when it sets `NODE_PATH`) the app asks you to set the full path:

  ```env
  CODEX_BIN=C:\Users\you\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js
  ```

  Spaces are fine and quotes are not needed. Network paths (`\\server\share`) are not accepted.
- **Who can read your sign-in:** Windows has no mode `600`, so Pantry does not check that there. Keep the CLI's folder inside your user profile, which Windows closes to other users, and `DATA_DIR` too, since each Codex run has a short-lived copy of the sign-in there.
- **Nothing gets away:** each CLI runs in a Windows job object, which also holds everything it starts and is ended as a whole. Node cannot make one, so Pantry has the Windows PowerShell that comes with Windows do it: one hidden copy, started with the first CLI run. Where a policy or a virus scanner blocks that, the CLIs are not started.
- **Folders of old runs:** when a program cannot be shown to have ended, its folder under `./data/tmp` stays, and the next start of Pantry tries again.

### Several providers at once

List the API providers to offer, fill in the key of each, and turn on the CLIs you want in the app (or name them here):

```env
AI_API_PROVIDERS=anthropic,openai
ANTHROPIC_API_KEY=your-key
OPENAI_API_KEY=your-other-key
AI_SUB_PROVIDERS=claude,codex
AI_MODE=subscription
```

**Stores & settings** then has all of them under **Active provider**, each with its own saved models and efforts, and **Recipes** can use another one for a single batch. No restart is needed to switch.

- **Where a household starts:** `AI_MODE` picks the kind (`subscription` when blank and a CLI is named). Of each kind it is the first one listed, unless `AI_PROVIDER` or `AI_SUB_PROVIDER` names one. With `AI_MODE=subscription`, a CLI turned on in the app counts as well as one named here. With neither, AI stays off, also when there is an API key.
- **`AI_MODE=subscription` and keys:** an API provider is then offered next to the CLIs only when `AI_PROVIDER` or `AI_API_PROVIDERS` names it. A key that just happens to be set is not used.
- **Shared model settings:** `AI_MODEL` and the like are about the default API provider; `AI_SUB_MODEL`, `AI_SUB_RECIPE_MODEL`, `AI_SUB_MATCHER_MODEL`, and `AI_SUB_MODELS` about the default CLI next to it. When `.env` names no CLI, they are about the one a household turned on and uses, and without an API provider so are `AI_MODEL` and the like. A model of another maker is passed over there.
- **Only one key, as before:** with a single key set, or `AI_PROVIDER` naming one, `AI_API_PROVIDERS` can stay blank. With more than one key and neither of the two, Pantry asks you to choose, since guessing could bill the wrong account.

### Local models with Docker

Inside a container, `127.0.0.1` is the container itself. Point Pantry at the host instead (`docker-compose.yml` maps the name on Linux through `extra_hosts`; Docker Desktop has it built in):

```env
AI_BASE_URL=http://host.docker.internal:11434/v1
AI_MODEL=llama3.1
```

**The model server must also listen where Docker can reach it.** Ollama and LM Studio listen on the host's `127.0.0.1` by default, so containers cannot reach them until you bind them to a Docker-reachable interface. (Some Docker Desktop versions forward to the host's `127.0.0.1` on their own; try it before changing anything there.) These servers normally have no password, so do not open them to your whole network.

**Ollama on Linux:** bind it to the Docker bridge gateway, which containers can reach and other machines on your LAN normally cannot. It is usually `172.17.0.1`; check with `ip -4 addr show docker0`. For the systemd service, run `sudo systemctl edit ollama.service` and add:

```ini
[Service]
Environment="OLLAMA_HOST=172.17.0.1:11434"
```

Then restart it and pull the model before first use (the `ollama` command needs the new address too):

```bash
sudo systemctl daemon-reload && sudo systemctl restart ollama
OLLAMA_HOST=172.17.0.1:11434 ollama pull llama3.1
```

- **Firewall on the host:** if it blocks incoming traffic, allow the port only on Pantry's own Docker bridge interface and subnet (never a broad private range like `172.16.0.0/12`, which can overlap LAN or VPN networks). Find Pantry's Compose network with `docker network ls` (usually `<folder>_default`), inspect its ID and subnet with `docker network inspect <network> --format 'br-{{slice .Id 0 12}} {{(index .IPAM.Config 0).Subnet}}'`, and allow only that pair: `sudo ufw allow in on <bridge> from <subnet> to any port 11434 proto tcp`.
- **If you bind to `0.0.0.0` instead:** add that same interface-and-subnet rule and deny port `11434` on all other interfaces so LAN and VPN clients cannot reach it.
- **LM Studio:** its **Serve on Local Network** option listens beyond `127.0.0.1` (making it reachable to other devices on your network unless firewalled). Restrict its port to Pantry's Docker bridge interface and subnet in the same way, load the model first, and put the port LM Studio shows into `AI_BASE_URL`.

---

## Optional MCP Bridge (Fit and Other MCP Clients)

Pantry works on its own with all of this left blank. Both directions are set in `.env`, and **Stores & settings** shows what is set up.

### Pantry as an MCP server

Set a token, made with `openssl rand -hex 32`, and restart. The server is at `/api/mcp` under your Pantry address: stateless Streamable HTTP, protocol `2025-03-26`, `Authorization: Bearer` only.

- `MCP_SECRET` reads and writes. `MCP_READ_SECRET` only reads.
- `MCP_ALLOWED_TOOLS` narrows either one to the tools you list. It never gives a read-only token a tool that writes.

| Tool | Writes | What it does |
|---|---|---|
| `get_pantry_inventory` | no | What is on hand, what is needed, and who the household cooks for. |
| `list_pantry_recipes` | no | Up to 30 recipes, with nutrition per serving. |
| `add_to_grocery_list` | yes | Marks up to 15 items as needed. Never changes an on-hand count, and asking twice changes nothing. |
| `save_recipe_from_fit` | yes | Saves a meal as a recipe: ingredients, steps, times, servings and nutrition, each only when the caller knows it. The same `sourceId` replaces it instead of adding another, and keeps its favorite and rating. |

No tool opens the browser, fills a cart or orders anything. Most MCP clients take a config like this:

```json
{
  "mcpServers": {
    "pantry": {
      "type": "http",
      "url": "http://127.0.0.1:3008/api/mcp",
      "headers": { "Authorization": "Bearer YOUR_MCP_SECRET" }
    }
  }
}
```

A browser page may call it only from your `APP_URL` or from this machine. Use HTTPS as soon as a request leaves the machine, since the token travels with it.

### Pantry as a client of Fit

Set `FIT_MCP_URL` (Fit's address ending in `/api/mcp`) and `FIT_MCP_TOKEN` (the `MCP_SECRET` of that Fit), then press **Test connection** in **Stores & settings**.

- New recipe batches aim each adult serving at Fit's dinner calories and protein. Your household's allergies, dietary rules and kids come first. Fit's targets, dietary notes and training goal go to your AI provider with the rest of the recipe request.
- Each recipe of Pantry's own gets a **Send to Fit** button, which saves it as a favorite meal there: ingredients, steps, times, servings, and nutrition per serving. A Fit version that does not know some of these leaves them out.
- When Fit does not answer, recipes are made without it and the page says so.
- Recipes saved from Fit carry a **From Fit** badge and stay when a new batch replaces the suggestions.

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

**Install like a native app:** Includes dark and light themes out of the box. Open Pantry on your phone and tap **Add to Home screen** in your browser menu.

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
| `AI_PROVIDER` | *(auto)* | Optional: `anthropic`, `openai`, `gemini`, or `openai-compatible` (with multiple keys/URLs set, this or `AI_API_PROVIDERS` is required). Or `agy`, `claude`, or `codex` to use only that subscription CLI (local Node). |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | *(empty)* | Set one cloud provider key to enable optional AI recipes and close-match search. |
| `AI_BASE_URL`, `AI_API_KEY`, `AI_OUTPUT_MODE` | *(empty)*, *(empty)*, `auto` | OpenAI-compatible API prefix (e.g. `http://127.0.0.1:11434/v1` for Ollama, or `http://host.docker.internal:11434/v1` from Docker) + optional key + output mode (`auto`, `json_schema`, `json_object`, `prompt`). |
| `AI_MODEL`, `AI_RECIPE_MODEL`, `AI_MATCHER_MODEL` | *(provider default)* | Optional model overrides (`AI_MODEL` or `AI_RECIPE_MODEL` required with `AI_BASE_URL`). |
| `AI_API_PROVIDERS` | *(empty)* | Several API providers to switch between in the app, comma separated. Each needs its key or URL. |
| `AI_MODELS` | *(empty)* | More models to offer in the app, comma separated (50 in all, Pantry's own list included). |
| `ANTHROPIC_MODELS`, `OPENAI_MODELS`, `GEMINI_MODELS`, `COMPATIBLE_MODELS`, `AGY_MODELS`, `CLAUDE_MODELS`, `CODEX_MODELS` | *(empty)* | The same for one provider. |
| `AI_EFFORT` | *(model default)* | How hard models think to start with: `default`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`, wherever a model has that level. |
| `ANTHROPIC_EFFORT`, `OPENAI_EFFORT`, `GEMINI_EFFORT`, `COMPATIBLE_EFFORT`, `CLAUDE_EFFORT`, `CODEX_EFFORT` | *(empty)* | The same for one provider. |
| `AI_CUSTOM_EFFORTS` | *(empty)* | The efforts that models you added take, comma separated. Blank: none are offered for them. Also per provider, such as `COMPATIBLE_CUSTOM_EFFORTS`. |
| `AI_SUB_PROVIDER`, `AI_SUB_PROVIDERS` | *(empty)* | One or several subscription CLIs (`agy`, `claude`, `codex`) that are on without anybody turning them on in the app. |
| `AI_MODE` | `subscription` | With both kinds set up, the one a household starts with: `api` or `subscription`. Set to `subscription`, an API key counts only when `AI_PROVIDER` or `AI_API_PROVIDERS` names its provider. |
| `AI_SUB_MODEL`, `AI_SUB_RECIPE_MODEL`, `AI_SUB_MATCHER_MODEL`, `AI_SUB_MODELS` | *(CLI default)* | The model settings of the default subscription CLI. |
| `AGY_BIN`, `CLAUDE_BIN`, `CODEX_BIN` | `agy`, `claude`, `codex` | Program name or full path of each CLI, or full path of its Node script. |
| `AGY_QUOTA_RESERVE`, `AGY_REQUIRE_TIER` | `0.03`, *(empty)* | `agy` only: share of the quota to leave unused (`0` uses it all), and a plan name to insist on. |
| `MCP_SECRET`, `MCP_READ_SECRET` | *(empty)* | Turn on the MCP server at `/api/mcp`: one token that reads and writes, one that only reads. |
| `MCP_ALLOWED_TOOLS` | *(empty)* | Only these MCP tools, comma separated. Blank: all that the token may use. |
| `FIT_MCP_URL`, `FIT_MCP_TOKEN` | *(empty)* | A Fit install to take calorie and protein targets from and send recipes to. |
| `CRON_SECRET` | *(empty)* | Enables `POST /api/cron/scout` (`x-cron-secret` header) for overnight price refreshes. |
| `DATA_DIR` | `./data` | Storage folder for Instacart browser profile, lock, optional diag screenshots, and short-lived AI CLI job folders. |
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
# Unit, provider-adapter, stand-in CLI, real-Chromium navigation-guard, and multi-process lock tests (no DB, API key or subscription, $0)
npm test

# Lint and production build
npm run lint && npm run build

# 13 live PostgreSQL RLS, role-ownership, and store-slug-trigger integration tests
npm run test:rls
```

- `.github/workflows/ci.yml` runs the tests, lint and build on Linux, macOS and Windows.
- `src/lib/instacart-bot.mjs` + `src/lib/navigation-guard.mjs` hold the fill-only Playwright engine and pre-request redirect/popup guards.
- `src/lib/optimizer.ts` holds the fee-aware subset-enumeration cart planner (heuristic, up to 12 enabled stores; items are assigned greedily per subset, so the plan is always shown for review first).
- `src/lib/ai.ts`, `src/lib/recipes.ts`, and `src/lib/meal-profile.ts` hold the zero-SDK provider-agnostic AI client and household recipe prompts.
- `src/lib/cli-providers.ts`, `src/lib/cli-exec.ts`, `src/lib/windows-jobs.ts`, and `src/lib/agy-gate.mjs` run the subscription CLIs: sign-in checks, no tools, one private folder per run. `src/lib/ai-prefs.ts` holds what each household turned on and picked.
- `src/lib/mcp-server.ts` is the MCP protocol and who may call what, `src/lib/mcp-pantry.ts` the four tools, and `src/lib/mcp-client.ts` the calls to Fit.
- `prisma/rls.sql` + `scripts/init-db.mjs` enforce strict dual-role tenant isolation.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Instacart, Anthropic, OpenAI, or Google.
