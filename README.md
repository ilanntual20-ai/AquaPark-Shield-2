# Technified Shield

A Node.js REST API for detecting and flagging NSFW / condo players on Roblox and Discord. Roblox games query this API at join-time and kick flagged players automatically using the included Lua ModuleScript.

---

## Features

| Feature | Description |
|---|---|
| **Roblox group scanning** | Scans all members of any public Roblox group and flags them |
| **Discord server scanning** | Bot joins via invite link, scans all members, then leaves |
| **Game check endpoint** | Roblox games query `/api/check/:id` before allowing a player to join |
| **Batch checking** | Check up to 100 players in a single request |
| **Admin dashboard** | Web UI at `/` for managing everything |
| **Admin management** | Full CRUD for flagged players, API keys, watched groups/servers |
| **Automatic re-scanning** | Cron-driven re-scanning of all watched Roblox groups |
| **API key auth** | Per-game keys for developers; separate admin key for management |
| **Lua ModuleScript** | Drop-in client for Roblox games (`TechnifiedShieldClient.lua`) |

---

## Requirements

- **Node.js** 18 or later
- **npm**
- A **Discord bot token** (only needed for Discord scanning)
- A server / hosting environment (Railway recommended — see below)

---

## Installation

```bash
# 1. Clone / download the project
git clone https://github.com/your-username/technified-shield.git
cd technified-shield

# 2. Install dependencies
npm install

# 3. Copy the environment template
cp .env.example .env

# 4. Edit .env — at minimum set ADMIN_KEY and DISCORD_BOT_TOKEN

# 5. Run the interactive setup script
npm run setup

# 6. Start
npm start

# Dev mode (auto-restarts)
npm run dev
```

---

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `3000` | HTTP port |
| `NODE_ENV` | No | `development` | `production` or `development` |
| `ADMIN_KEY` | **Yes** | — | Master admin key — use a long random string |
| `DISCORD_BOT_TOKEN` | For Discord scans | — | Discord bot token |
| `DB_PATH` | No | `./data/moderation.db` | SQLite database path |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Rate-limit window in ms |
| `RATE_LIMIT_MAX` | No | `100` | Max requests per window per key |
| `RESCAN_CRON` | No | `0 */6 * * *` | Cron for automatic group rescans |
| `LOG_LEVEL` | No | `info` | `error` / `warn` / `info` / `debug` |

---

## Hosting on Railway

1. Push to GitHub
2. **railway.app** → New Project → Deploy from GitHub repo
3. **Add a Volume** → Mount Path: `/data`
4. Set environment variables in the **Variables** tab:
   - `ADMIN_KEY` — strong random string
   - `DISCORD_BOT_TOKEN` — your bot token
   - `DB_PATH` — `/data/moderation.db`
   - `NODE_ENV` — `production`
5. Your URL (e.g. `https://technified-shield.up.railway.app`) goes into `TechnifiedShieldClient.lua`

---

## Discord Bot Setup

1. Go to **https://discord.com/developers/applications** and create an application.
2. Click **Bot** → **Add Bot**.
3. Under **Privileged Gateway Intents**, enable **Server Members Intent**.
4. Copy the token → set `DISCORD_BOT_TOKEN` in `.env`.
5. The bot does **not** need to be pre-invited — it joins via invite code and leaves after scanning.

---

## API Reference

### Authentication

| Endpoint type | Header |
|---|---|
| Game developer (`/api/*`) | `X-API-Key: ts_...` |
| Admin (`/admin/*`) | `X-Admin-Key: your-admin-key` |

---

### Player Check Endpoints

#### `GET /api/check/:robloxId`

Check whether a single Roblox player is flagged.

**Response — clean:**
```json
{ "flagged": false, "robloxId": "123456789" }
```

**Response — flagged:**
```json
{
  "flagged": true,
  "robloxId": "123456789",
  "username": "BadActor",
  "reason": "Member of flagged Roblox group: NSFW Condos Hub",
  "flaggedAt": "2024-06-01T12:00:00",
  "source": "roblox_group"
}
```

---

#### `POST /api/check/batch`

Check up to **100** players at once.

```json
{ "ids": ["111", "222", "333"] }
```

---

### Admin Endpoints

All require `X-Admin-Key` header.

| Method | Path | Description |
|---|---|---|
| `POST` | `/admin/scan/group` | Scan a Roblox group `{ "groupId": "..." }` |
| `POST` | `/admin/scan/discord` | Scan a Discord server `{ "invite": "..." }` |
| `POST` | `/admin/scan/rescan-all` | Rescan all watched groups |
| `GET` | `/admin/flagged` | List flagged Roblox players |
| `POST` | `/admin/flagged` | Manually flag a player |
| `DELETE` | `/admin/flagged/:robloxId` | Unflag a player |
| `GET` | `/admin/discord-flagged` | List flagged Discord members |
| `GET` | `/admin/apikeys` | List API keys |
| `POST` | `/admin/apikeys` | Create API key |
| `DELETE` | `/admin/apikeys/:id` | Deactivate API key |
| `GET` | `/admin/stats` | Dashboard stats |
| `GET` | `/admin/scans` | Scan history |
| `GET` | `/admin/groups` | Watched groups |
| `GET` | `/admin/servers` | Watched Discord servers |
| `GET` | `/health` | Health check |

---

## Roblox Integration

### Step 1 — Add the ModuleScript

1. Open **Roblox Studio**
2. In **Explorer**, right-click `ServerScriptService` → Insert Object → **ModuleScript**
3. Rename it to `TechnifiedShieldClient`
4. Paste the contents of `TechnifiedShieldClient.lua`

### Step 2 — Configure

```lua
local CONFIG = {
    API_URL  = "https://technified-shield.up.railway.app",
    API_KEY  = "ts_your_key_here",
}
```

### Step 3 — Create the loader Script

Add a **Script** (not LocalScript) in `ServerScriptService`:

```lua
local TechnifiedShield = require(script.Parent.TechnifiedShieldClient)
TechnifiedShield.Start()
```

### Step 4 — Enable HTTP

**Game Settings → Security → Allow HTTP Requests** ✓

---

## cURL Examples

```bash
# Scan a Roblox group
curl -X POST https://your-url.up.railway.app/admin/scan/group \
  -H "X-Admin-Key: your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"groupId": "12345678"}'

# Scan a Discord server
curl -X POST https://your-url.up.railway.app/admin/scan/discord \
  -H "X-Admin-Key: your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"invite": "https://discord.gg/abcdefg"}'

# Check a player
curl https://your-url.up.railway.app/api/check/123456789 \
  -H "X-API-Key: ts_your_key"

# Manually flag a player
curl -X POST https://your-url.up.railway.app/admin/flagged \
  -H "X-Admin-Key: your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"robloxId": "123456789", "username": "BadActor", "reason": "Known condo host"}'

# Create a game API key
curl -X POST https://your-url.up.railway.app/admin/apikeys \
  -H "X-Admin-Key: your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"name": "Sword Fight Simulator", "owner": "MyUsername"}'
```

---

## Security

- Use **HTTPS** in production (Railway provides this automatically)
- Rotate keys instantly via `DELETE /admin/apikeys/:id`
- Set a strong `ADMIN_KEY` — at least 32 random characters
- Never commit `.env` (it's in `.gitignore`)

---

## License

MIT
