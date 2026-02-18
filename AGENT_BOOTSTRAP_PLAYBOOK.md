# OpenCode Discord Bridge Agent Bootstrap Playbook

This guide walks a new user from zero to a working Discord bridge, including Discord app setup, local config, startup, and verification.

## 0) Prerequisites

1. OS: Windows (this project ships `bootstrap.ps1`).
2. Node.js: `>=20`.
3. OpenCode CLI installed and available in PATH (`opencode`).
4. A Discord account with permission to create/manage apps and invite bots to a server.

## 1) Clone and install

```powershell
cd D:\path\to\your\repo
cd .\tools\opencode_discord_bridge
npm install
npm run check
```

## 2) Create Discord application and bot

1. Go to Discord Developer Portal -> Applications -> New Application.
2. Open the app -> Bot tab -> Add Bot (if not already added).
3. Generate/copy bot token.
4. Copy these IDs:
   - Application ID
   - Guild (Server) ID where you will run the bridge
   - Control channel ID (recommended)

### Required intents

- Always needed: `Guilds`.
- Needed for natural chat mode (`DISCORD_ENABLE_NATURAL_CHAT=true`):
  - `Guild Messages`
  - `Message Content` (privileged intent, must be enabled in Bot settings)

## 3) Invite bot to server

In OAuth2/Installation settings, include scopes:

- `bot`
- `applications.commands`

Recommended bot permissions:

- View Channels
- Send Messages
- Read Message History
- Manage Channels (needed for launch/remap/category flows)
- Manage Roles (policy warning appears if missing)

## 4) Create local env/config files

From `tools/opencode_discord_bridge`:

1. Copy `.env.example` -> `.env` and fill values.
2. Copy `bridge.config.example.json` -> `bridge.config.json` and set local machine-specific values.

### Minimum `.env` to run

- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_ID`
- `DISCORD_CONTROL_CHANNEL_ID` (or `DISCORD_CONTROL_CHANNEL_NAME`)
- `ALLOWED_DISCORD_USER_IDS` (use `*` for open testing)
- `ALLOWED_DISCORD_CHANNEL_IDS` (use `*` for open testing)
- `OPENCODE_BASE_URL` / `OPENCODE_PORT`

### Recommended `.env` values

- `DISCORD_GUILD_ID` (faster slash-command registration for development)
- `DISCORD_ENABLE_NATURAL_CHAT=true`
- `DISCORD_NOTIFY_CHANNEL_IDS` (or `DISCORD_NOTIFY_CHANNEL_NAME`)
- `DISCORD_NOTIFY_USER_ID` (if you want final-response mention pings)

### `bridge.config.json` fields

- `machineName`: category naming label.
- `notifyUserId`: optional user mention target for final responses.
- `workspaceDir`: path used in restart/attach instructions.
- `bridgeDir`: path used in restart instructions.

## 5) Start bridge stack

```powershell
cd .\tools\opencode_discord_bridge
.\bootstrap.ps1 start
```

What this does:

- Ensures OpenCode API is reachable (starts/adopts `opencode serve` when needed).
- Starts bridge process (`src/main.js`).
- Writes logs and runtime metadata in `.run/`.

## 6) Verify status and logs

```powershell
.\bootstrap.ps1 status
Get-Content .\.run\bridge.out.log -Wait
Get-Content .\.run\bridge.err.log -Wait
```

Expected signs:

- OpenCode API reachable.
- Bridge running.
- Command registration message appears.
- Discord client ready line appears.

## 7) Verify in Discord

1. In control channel, type `/help`.
2. Run `/sessions mode:all`.
3. Run `/use session:[1]` (or explicit `ses_...`).
4. Run `/status`.
5. If natural chat enabled, send plain text message and verify a response.

## 8) Subchannel and lifecycle checks

1. Launch a managed subchannel (via control-plane message/tool flow).
2. In subchannel test:
   - `/activate`
   - `/deactivate`
   - `/interrupt`
3. Verify transcript catch-up and live stream behavior.

## 9) Question/permission flow checks

Use these commands when OpenCode asks for input:

- `/pending`
- `/perm request_id:<id> decision:once|always|reject [message]`
- `/question_reply request_id:<id> answers_json:[["A"],["B"]]`
- `/question_reject request_id:<id>`

Interactive components are also supported for many question/permission prompts.

## 10) Runtime state notes

- `.run/runtime-state.json` is a cache for control session id, channel-session mappings, and cursor checkpoints.
- If missing, bridge still starts and recreates it later.
- Keep `.run/` local and uncommitted.

## 11) Security checklist before sharing/publishing

1. Never commit `.env`.
2. Never commit `.run/`.
3. Never commit `bridge.config.json` (local only).
4. Rotate bot token if it was ever exposed in logs/screenshots/chats.
5. Confirm `.gitignore` includes:
   - `.env`
   - `.run/`
   - `bridge.config.json`
   - `node_modules/`

## 12) Common commands

```powershell
# Start
.\bootstrap.ps1 start

# Stop bridge only
.\bootstrap.ps1 stop

# Stop bridge + managed OpenCode
.\bootstrap.ps1 stopall

# Restart
.\bootstrap.ps1 restart

# Health/status
.\bootstrap.ps1 status
```

## 13) Quick troubleshooting

- Slash commands not visible:
  - Check bot invite scopes include `applications.commands`.
  - Confirm `DISCORD_GUILD_ID` is correct (for guild-scoped registration).
- Natural chat not responding:
  - Set `DISCORD_ENABLE_NATURAL_CHAT=true`.
  - Enable Message Content intent in bot settings.
- Cannot launch/remap channels:
  - Grant bot `Manage Channels`.
- Mention pings missing:
  - Set `DISCORD_NOTIFY_USER_ID` in `.env` or `notifyUserId` in `bridge.config.json`.
- OpenCode API unreachable:
  - Check `OPENCODE_BASE_URL` and run `.\bootstrap.ps1 status`.
