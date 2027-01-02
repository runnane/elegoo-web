# elegoo-web

A web frontend + backend service for Elegoo Centauri Carbon 2 (CC2) FDM printers. The Node.js service maintains a single MQTT connection to the printer and exposes state to browsers via WebSocket, REST API, and Prometheus metrics.

<img width="1837" height="1042" alt="image" src="https://github.com/user-attachments/assets/b03b7c2d-72e8-4883-a61d-82243d4f65d5" />


## Features

- **Two-panel dashboard**: Resizable sidebar + main grid, collapsible/reorderable cards, responsive breakpoints
- **Print status**: Progress with thumbnail, temperatures, fan speeds, toolhead position, active filament
- **3D gcode preview**: Three.js toolpath visualization with layer follow mode and nozzle tracking
- **Live charts**: Temperature, fan speed, print speed, AI confidence, and layer time graphs with zoom/pan
- **Canvas/AMS display**: Spool-style filament slots with colors, types, filament editing, load/unload
- **Camera feed**: Live MJPEG stream with single-upstream fan-out proxy, snapshot button, fullscreen overlay
- **Printer control**: Temperature presets, fans, speed mode, LED toggle, XY/Z movement, emergency stop
- **Print management**: File browser with thumbnails/popovers, start dialog, pause/resume/stop, USB support
- **Zone detection**: Server-side toolhead zone tracking (print area, cutter, purge) for AI/event suppression
- **AI print monitoring**: Motion-based stall detection, SigLIP zero-shot classification, VLM analysis, zone-aware suppression, customizable labels
- **Telegram notifications**: Print events, progress updates, camera snapshots, AI alerts, firmware-update progress (one "do not power off" message when the printer starts an OTA flash, one when it completes or fails)
- **MQTT Log**: Real-time structured log with diff view, method filtering, pinning
- **Debug panel**: Live state tree with change tracking, watched paths, export
- **Event log**: Print events, errors, milestones with timestamps and severity
- **Print history**: Method 1036 history with auto-load on connect
- **Print reports**: PDF generation with stats, charts, snapshots
- **Timelapse viewer**: Download/play timelapse videos
- **Spool calculator**: Remaining weight/meters from measured thickness
- **Moonraker/OctoPrint compatibility**: API layers for Mainsail/Fluidd/KlipperScreen and OctoPrint clients
- **MCP server**: Model Context Protocol for AI agent integration — [6 resources, 48 tools](MCP.md)
- **Prometheus metrics**: `/api/metrics/prometheus` endpoint for monitoring
- **PWA support**: Installable app with manifest + service worker
- **Dark theme**: Modern UI with CSS custom properties, responsive at 1200/800/480px breakpoints

## How It Works

The Node.js backend service (`src/server/`) connects to the printer's MQTT broker over TCP:1883 and acts as a bridge:
- **WebSocket** (`/ws`): Real-time state updates pushed to all connected browsers
- **REST API** (`/api/*`): Snapshots, file operations, camera proxy, commands
- **Static files**: Serves the built `dist/` frontend in production (SPA fallback to `index.html`)
- **Prometheus** (`/api/metrics`): Printer telemetry for monitoring

The CC2 printer runs its own MQTT broker on two ports:
- **Port 1883** — MQTT over TCP (used by the service)
- **Port 9001** — MQTT over WebSocket (legacy direct-connect mode)

### Protocol

Communication uses the CC2 MQTT protocol:
1. **Discovery**: UDP broadcast on port 52700 (not available from browser — IP entered manually)
2. **Connect**: MQTT 3.1.1 over WebSocket, auth `elegoo`/`123456` (or access code)
3. **Register**: Publish to `elegoo/<sn>/api_register`
4. **Subscribe**: `elegoo/<sn>/api_status` for delta status updates
5. **Commands**: Publish to `elegoo/<sn>/<client_id>/api_request`
6. **Heartbeat**: PING every 10 seconds to maintain connection

See [CC2 Protocol Documentation](https://github.com/danielcherubini/elegoo-homeassistant/blob/main/docs/CC2_PROTOCOL.md) for the full protocol reference.

## Docker

### Quick Start (docker run)

```bash
docker run -d \
  --name elegoo-web \
  --restart unless-stopped \
  -p 8088:8088 \
  -p 7125:7125 \
  -e PRINTER_IP=192.168.1.150 \
  -v elegoo-data:/app/data \
  ghcr.io/runnane/elegoo-web:latest
```

Web UI: `http://localhost:8088` · Moonraker API: `http://localhost:7125`

To keep the data on a host path you can browse, instead of a named volume:

```bash
mkdir -p ./elegoo-data
docker run -d \
  --name elegoo-web \
  --restart unless-stopped \
  -p 8088:8088 \
  -p 7125:7125 \
  -e PRINTER_IP=192.168.1.150 \
  -v ./elegoo-data:/app/data \
  ghcr.io/runnane/elegoo-web:latest
```

Everything then appears under `./elegoo-data` — `reports/`, `gcode-cache/`, `logs/`,
`state.json`, `moonraker-db.json`.

> **Mount the directory, not the individual files.** A bind mount whose source does not
> exist yet is created by Docker as a **directory**, so `-v ./elegoo-data/state.json:
> /app/data/state.json` gives the service a directory where it expects a file. It does
> not crash — the container stays `Up` and the UI works — it just logs
> `EISDIR: illegal operation on a directory` and silently never persists anything.

### Docker Compose

Copy the example file and edit your printer IP:

```bash
cp docker-compose.example.yml docker-compose.yml
# Edit PRINTER_IP in docker-compose.yml
docker compose up -d
```

See [`docker-compose.example.yml`](docker-compose.example.yml) for all available environment variables (Telegram, AI monitoring, camera, etc.).

### Image tags

| Tag | What it is |
|-----|------------|
| `latest` | the newest build of `main` — use this unless you have a reason not to |
| `x.y.z`, `x.y` | a specific release, pinned |

Images are built for **linux/amd64 and linux/arm64**, so a Raspberry Pi next to the
printer works. Each image carries its own build stamp — the version shows in the web UI's
status dropdown, which is the first thing to quote when reporting a problem.

### Build Locally

```bash
docker build -t ghcr.io/runnane/elegoo-web:local .
docker run -d -p 8088:8088 -p 7125:7125 -e PRINTER_IP=192.168.1.150 ghcr.io/runnane/elegoo-web:local
```

A locally built image reports its version as `unknown`, which is expected: the stamp is
supplied by the publish workflow, not by `docker build`.

### If you enable local AI (`AI_LOCAL_ENABLED`)

Mount a volume at **`/app/.cache`** as well. The CLIP model cache lives there, not under
`/app/data`, because transformers.js resolves its cache path relative to the working
directory. Without that volume the model is re-downloaded every time the container is
recreated — about 200 MB and roughly 95 seconds here, and a good deal slower on a Pi.

```bash
-v elegoo-model-cache:/app/.cache
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PRINTER_IP` | **required** | Printer IPv4 address. The service refuses to start without it |
| `PRINTER_PASSWORD` | `123456` | Printer access code |
| `PRINTER_SN` | — (discovered) | Printer serial number, e.g. `F01U3UD3798YT8K`. Normally discovered automatically and then cached in `<DATA_DIR>/printer-sn.json`, so this is rarely needed. Set it if a **first** start hangs at "registering": the printer only publishes while a client is registered, so a service that has never learned the serial has nothing to overhear |
| `SERVICE_PORT` | `8088` | Web UI / API / WebSocket port |
| `MOONRAKER_PORT` | `7125` | Moonraker compatibility API port |
| `BIND_ADDRESS` | `0.0.0.0` | Interface both HTTP servers listen on. IPv4 only — see [`.agents/security.md`](.agents/security.md) before narrowing it in production |
| `CAMERA_ENABLED` | `true` | Enable camera MJPEG proxy |
| `CAMERA_URL` | `http://<PRINTER_IP>:8080` | Override camera URL. Applies to the `PRINTER_IP` printer only; a saved connection preset uses `http://<its address>:8080` |
| `SERVICE_API_KEY` | — (writes open) | Shared key that every `/api/*` **write** needs: uploads, the print queue, settings changes, debug commands and connection presets — and every `/ws` printer command that is not a proven read (the WebSocket stream itself stays open). Send it as `Authorization: Bearer <key>` or `X-Api-Key: <key>` (on `/ws`, as an `{"type":"auth","key":"…"}` frame or on the upgrade request); in the web UI, enter it under **Settings → API key**. At least 32 characters (`openssl rand -hex 32`), or the service refuses to start. Reads stay open — status, metrics, `/api/metrics/prometheus` and the camera — but a **wrong** key is refused on any request. Unset keeps writes open and logs a warning at startup; `/api/health` reports `writeAuth: "enabled"` or `"disabled"`. The `/mcp` control tools need it too, as a Bearer header on every request — see [MCP.md](MCP.md#authentication). OctoPrint writes need it too, on `/octoprint/*` and `:7125/api/*` (ELEG-143; refused with 403) — see [Slicers](#slicers-octoprint-host). Moonraker writes need it too, on `/moonraker/*` and on `:7125` HTTP and WebSockets (ELEG-142; refused with Moonraker's 401) — see [Moonraker clients](#moonraker-clients) for what that means for KlipperScreen, Mainsail and Fluidd. Every write surface is enforced once the key is set — see [`.agents/security.md`](.agents/security.md) |
| `CONNECTION_PRESETS_API` | `false` | Allow adding, removing and switching saved printer connection presets from Settings (`/api/printers`). Off by default: with it on, anyone who can make a write can re-point the service at another address — set `SERVICE_API_KEY` too, so that takes the key. Listing presets always works. `PRINTER_IP` is always the built-in default preset, and `PRINTER_PASSWORD` is only ever sent to that printer (with `PRINTER_AUTO_LOCATE`, to the address that answers with its serial number) |
| `PRINTER_AUTO_LOCATE` | `false` | When the printer is unreachable, look for its serial number on the last known `/24` and reconnect to its new address. Off by default because discovery replies are not authenticated and following one sends the printer's access code to the host that answered. The serial number is not a secret and is no password: the printer gives it to any discovery request, and `GET /api/printers` returns it without a key. The option needs a known serial (`PRINTER_SN`, or one learned on an earlier connection); without one it never searches, and logs nothing about it. Needs the service on the printer's own `/24`: broadcasts do not leave Docker's default bridge network, so a container needs host networking. The new address is kept in memory only, so after a restart the printer is looked up again. A DHCP reservation avoids the need for it |
| `CORS_ALLOWED_ORIGINS` | — (same-origin) | Comma-separated origins allowed to make cross-origin requests to `/api/*`, `/mcp`, `/moonraker/*`, `/octoprint/*` and `:7125`. Unset means **no cross-origin access**. `*` restores the old allow-everything behaviour |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token (enables notifications) |
| `TELEGRAM_CHAT_ID` | — | Telegram chat ID — where notifications are **sent** |
| `TELEGRAM_ALLOWED_CHAT_IDS` | `TELEGRAM_CHAT_ID` | Comma-separated numeric sender ids permitted to **issue** bot commands. Anyone else is ignored silently |
| `TELEGRAM_CONNECTION_NOTIFICATIONS` | `true` | Set to `false` to stop only the "Printer connected" / "Printer disconnected" messages. Print notifications and bot commands are unaffected |
| `PROGRESS_INTERVAL` | `25` | Notify every N% progress |
| `WEBHOOK_URL` | — (off) | `http(s)` URL that gets a `POST` for print events and AI alerts — see [Webhook](#webhook). Unset means nothing is sent. Anything else, or a URL with `user:password@` in it, fails boot. Never logged or shown: treat it as a secret |
| `WEBHOOK_FORMAT` | `auto` | Payload format: `auto` (detects Discord, Slack, Google Chat, and ntfy.sh from `WEBHOOK_URL`, otherwise `json`), `json`, `discord`, `slack`, or `text` |
| `WEBHOOK_SECRET` | — (unsigned) | Signs each webhook request with HMAC-SHA256 in the `X-Elegoo-Web-Signature` header |
| `DATA_DIR` | `./data` | Data directory for state, reports, logs |
| `AI_ENABLED` | `false` | Enable AI print monitoring |
| `AI_VLM_ENABLED` | `false` | Enable VLM analysis. Opt-in: `AI_ENABLED` alone does **not** turn this on |
| `AI_VLM_PROVIDER` | `ollama` | VLM provider: `ollama` or `openai` |
| `AI_VLM_API_KEY` | — | API key for OpenAI VLM provider |
| `AI_VLM_BASE_URL` | `http://localhost:11434` | VLM API endpoint (ollama's default port) |
| `AI_VLM_MODEL` | `llava` | VLM model name |
| `AI_LOCAL_ENABLED` | `true` | Enable local SigLIP zero-shot classification |
| `AI_LOCAL_MODEL` | `Xenova/siglip-base-patch16-224` | Local classification model |
| `AI_INTERVAL` | `60` | Seconds between AI analysis |
| `AI_ALERT_THRESHOLD` | `3` | Consecutive alerts before notification |
| `AI_ALERT_COOLDOWN` | `300` | Seconds between alert notifications |
| `UPDATE_CHECK_ENABLED` | `false` | Opt-in read-only check against GitHub Releases (`GET /api/update`). Exactly `true` enables it. Off by default: zero outbound network requests. Sends only a fixed `User-Agent`, nothing identifying the install or the printer. Never downloads or installs anything |
| `UPDATE_CHECK_REPO` | `runnane/elegoo-web` | GitHub `owner/repo` queried when `UPDATE_CHECK_ENABLED=true`. Anything that is not `owner/repo` fails boot |
| `UPDATE_CHECK_INTERVAL_HOURS` | `6` | Cache duration between GitHub checks, integer `1`-`168`. `?refresh=1` is capped at one fetch per 60 s. Anything else fails boot |

### Volumes

All persistent data lives under `/app/data` inside the container:

| Path | Contents |
|------|----------|
| `/app/data/state.json` | Persisted printer state (survives restarts) |
| `/app/data/connection-presets.json` | Saved printer connection presets and which one is active, including any per-printer access codes (written `0600`) |
| `/app/data/moonraker-db.json` | Moonraker compatibility database |
| `/app/data/reports/` | Print reports with snapshots and PDFs |
| `/app/data/gcode-cache/` | Downloaded gcode files for 3D preview |
| `/app/data/gcode-cache-meta/` | Which printer file version each cached gcode file is, so a re-sliced file under the same name is fetched again |
| `/app/data/logs/` | MQTT capture logs (from debug panel) |

### Ports

| Port | Protocol | Purpose |
|------|----------|---------|
| 8088 | HTTP/WS | Web UI, REST API, WebSocket, camera proxy, MCP |
| 7125 | HTTP/WS | Moonraker compatibility API (for Mainsail/Fluidd/KlipperScreen) |

### Webhook

With `WEBHOOK_URL` set, the service sends a `POST` with a JSON body when one of these
happens:

```json
{
  "version": 1,
  "event": "print_completed",
  "timestamp": "2027-01-02T12:00:00.000Z",
  "data": { "filename": "benchy.gcode", "durationSec": 3600 }
}
```

| `event` | `data` |
|---------|--------|
| `print_started` | `filename` |
| `print_completed` | `filename`, `durationSec` |
| `print_failed` | `filename`, `reason` |
| `first_layer_complete` | `filename`, `totalLayers`, `durationSec` |
| `filament_runout` | — (empty object) |
| `error` | `codes` (numbers), `names` (texts, in the same order) |
| `ai_alert` | `status` (`warning` or `critical`), `issues` (`type` and `confidence` 0-1 each), `consecutiveWarnings` |
| `ai_degraded` | `reason` (`camera_unavailable`, `camera_disabled` or `frame_fetch_error`), `since` (time or `null`) — the AI monitor gets no frames and is not watching |
| `test` | — (empty object; triggered manually via `POST /api/config/webhook/test` or **Settings → Webhook → Send test**) |

`version` changes only if an existing field does; new fields and events can be added under
`1`. The body never holds the printer's serial number or address, a token or an image. Joining
a print that was already running when the service started is not sent as `print_started`.

#### Webhook formats (`WEBHOOK_FORMAT`)

Default is `auto`, which selects the format from `WEBHOOK_URL` and falls back to `json`:

| Format | Used for | Body |
|--------|----------|------|
| `json` | Home Assistant, n8n, Node-RED, custom HTTP receivers (fallback for `auto`) | Versioned JSON above (`application/json`) |
| `discord` | Discord incoming webhooks (`discord.com/api/webhooks/…`, auto-detected) | Rich embed JSON with `allowed_mentions: { parse: [] }` so filenames cannot ping a channel (`application/json`) |
| `slack` | Slack (`hooks.slack.com`), Google Chat (`chat.googleapis.com/v1/spaces/…`), Discord `/slack` (auto-detected), plus Mattermost and Rocket.Chat via `WEBHOOK_FORMAT=slack` | `{ "text": "…" }` (`application/json`) |
| `text` | `ntfy.sh` (auto-detected), self-hosted ntfy or plain-text receivers via `WEBHOOK_FORMAT=text` | Plain UTF-8 message (`text/plain; charset=utf-8`) with a `Title` header |

Every format is built from the same privacy-filtered event fields as `json`.

Each request has 5 seconds to answer. A network error, a `429` or a `5xx` is tried up to
three times in all; any other error status is final. A redirect is never followed: it counts
as a network error, so use the receiver's final address. Events are
sent one at a time, in order, and at most 50 wait, the oldest being dropped first. A retry
sends the identical body, so a receiver can see the same event twice. **Settings → Webhook**
shows the active format, how the last delivery went, and a **Send test** button (`POST /api/config/webhook/test`, rate-limited to once per 5 seconds and gated by `SERVICE_API_KEY` when set).

With `WEBHOOK_SECRET` set, `X-Elegoo-Web-Signature` is `sha256=` followed by the hex
HMAC-SHA256 of the raw request body sent (for any format). Compute the same over the bytes
you received, before parsing them, and compare.

### Moonraker clients

With `SERVICE_API_KEY` set, the Moonraker layer — `/moonraker/*`, the `:7125` HTTP routes
and both `:7125` WebSockets — answers reads to anyone and refuses writes (print control,
emergency stop, G-code, file/queue/history/webcam changes, restarts) with Moonraker's own
`401 Unauthorized` until the key is presented. **KlipperScreen works**: put the key in its
`moonraker_api_key` option and it sends it in `server.connection.identify`. HTTP clients
send it as `X-Api-Key` (or `Authorization: Bearer`). **Mainsail and Fluidd connect
read-only**: neither can send a static API key, so they show status, temperatures, files
and the camera, and their controls are refused. That is deliberate (ELEG-145): there is no
Moonraker login and no IP allowlist to give them one. To control the printer, use the web
UI, KlipperScreen or a slicer, which all present the key.

### Slicers (OctoPrint host)

OrcaSlicer, PrusaSlicer and other slicers with an **OctoPrint** physical-printer type can
point at `http://<host>:7125` or `http://<host>:8088/octoprint`. When `SERVICE_API_KEY` is
set, enter that key in the printer's **API Key** field: the slicer sends it as
`X-Api-Key`, and every OctoPrint write (print start/cancel/pause, temperatures, jogging
and homing) needs it. Without it, writes are refused with **403**; a **wrong** key is refused
on every request, so the slicer's "Test" button tells you whether the key is right. With
`SERVICE_API_KEY` unset, leave the field empty.

## Prerequisites

- Node.js 22.22.2+
- pnpm 12. The exact version is pinned by `packageManager` in `package.json`. A pnpm 10 or 11 global switches to it by itself; a different pnpm 12+ global does not, and `pnpm gates` fails on a major mismatch.
- An Elegoo CC2 printer on the same network, set to **LAN-only mode**

## Quick Start

```bash
pnpm install
pnpm dev
```

This starts both the backend service and Vite dev server. Open `http://localhost:5173`.

The dev server answers to `localhost` only. To reach it by another name — a machine
hostname, a LAN address, a tunnel — list them in `.env` (which is gitignored), so that
no environment-specific hostname is committed:

```bash
VITE_ALLOWED_HOSTS=my-box.example.internal,10.0.0.5
```

This is a **dev-server** setting: `vite build` ignores it, and production never runs vite.

## Build

```bash
pnpm build
```

Production output goes to `dist/`. The service serves it automatically on port 8088.

## Releasing

Releases are cut by the **Release** workflow (Actions → Release → Run workflow, or
`gh workflow run release.yml -f increment=auto`). It runs the gates, bumps the version,
writes `CHANGELOG.md` from the conventional commit subjects since the last tag, tags,
publishes the GitHub release, and then builds the `ghcr.io` image for that tag. Tick
`dry_run` to preview the version and changelog without writing anything.

Every pull request is checked for a conventional subject (`feat(ui): …`, `fix: …`,
`chore(deps): …`) so that nothing merges that the changelog would then leave out.

## Production Deployment

Install as a systemd service:

```bash
pnpm build
sudo bash contrib/install.sh
```

This creates:
- Service user `elegooweb`
- Installation at `/opt/elegooweb/`
- systemd unit `elegooweb.service` (auto-start on boot)
- Default `.env` config at `/opt/elegooweb/.env`

Edit `/opt/elegooweb/.env` to configure printer IP, Telegram, AI monitoring, etc.

```bash
sudo systemctl status elegooweb       # Check status
sudo journalctl -u elegooweb -f       # Tail logs
sudo systemctl restart elegooweb      # Restart after config changes
sudo bash contrib/uninstall.sh        # Uninstall
```

Web UI: `http://<host>:8088`

## Project Structure

```
src/
├── main.ts              # Entry point, WsClient, render loop, sidebar resize
├── ws-client.ts         # WebSocket client (connects to service, not printer)
├── types.ts             # CC2 protocol types, status codes, zone detection
├── printer-state.ts     # Browser-side state with delta merge + zones
├── log-store.ts         # Ring buffer (500 entries) for MQTT log
├── chart-store.ts       # Ring-buffer time-series store for charts
├── server/
│   ├── index.ts             # Service entry point
│   ├── mqtt-bridge.ts       # Singleton MQTT connection to printer
│   ├── state-store.ts       # Centralized state, event detection, zone tracking
│   ├── ws-transport.ts      # WebSocket server for browsers
│   ├── rest-api.ts          # REST API, MJPEG fan-out proxy, Prometheus
│   ├── config.ts            # Environment-based configuration (.env)
│   ├── logger.ts            # Winston structured logging with rotation
│   ├── telegram.ts          # Telegram bot notifications
│   ├── webhook-notifier.ts  # Opt-in webhook notifications
│   ├── webhook-format.ts    # Webhook payload formatters (json/discord/slack/text)
│   ├── allowlist.ts         # Who may talk to the Telegram bot
│   ├── ai-monitor.ts        # AI print monitoring (SigLIP + VLM + motion)
│   ├── moonraker-compat.ts  # Moonraker API compatibility
│   ├── moonraker-server.ts  # Moonraker standalone server (:7125)
│   ├── octoprint-compat.ts  # OctoPrint API compatibility
│   ├── mcp-server.ts        # Model Context Protocol server
│   ├── state-persistence.ts # Persist/restore state across restarts
│   ├── print-report-collector.ts  # Collect print data for reports
│   └── print-report-pdf.ts       # PDF report generation
├── ui/
│   ├── dashboard.ts       # Re-export barrel for all UI modules
│   ├── helpers.ts         # Shared DOM/formatting utilities
│   ├── print-status.ts    # Print status sidebar card
│   ├── service-status.ts  # Header badge + dropdown (service health + system info)
│   ├── canvas.ts          # Canvas/AMS spool visualization
│   ├── files.ts           # File browser with popovers
│   ├── controls.ts        # Control event handlers
│   ├── charts.ts          # Canvas 2D live charts with zoom/pan
│   ├── gcode-preview.ts   # 3D gcode toolpath (Three.js)
│   ├── log.ts             # MQTT log panel
│   ├── log-methods.ts     # MQTT method ID labels and filtering
│   ├── structured-log.ts  # Structured log with diff/pin/filter
│   ├── system-info.ts     # System information display component
│   ├── debug-panel.ts     # Live state tree, change tracking, export
│   ├── settings.ts        # Card layout + tab management
│   ├── event-log.ts       # Print event log
│   ├── ai-panel.ts        # AI monitor panel
│   ├── print-history.ts   # Print history
│   ├── print-reports.ts   # PDF print reports
│   ├── print-dialog.ts    # Print start confirmation dialog
│   ├── maintenance.ts     # Self-check, auto-level, vibration, PID
│   ├── timelapse.ts       # Timelapse viewer
│   ├── layer-chart.ts     # Layer time chart
│   ├── filament-editor.ts # Canvas filament editor
│   ├── spool-calc.ts      # Spool calculator
│   ├── toast.ts           # Toast notifications
│   ├── help.ts            # Help tab / API docs
│   └── ui-settings.ts    # UI preference persistence
└── styles/
    └── main.css           # Dark theme, two-panel layout, responsive
```

## Supported Printers

- Elegoo Centauri Carbon 2
- Other CC2-protocol printers (Elegoo Cura, etc.)

Resin printers (Mars, Saturn) use a different protocol (SDCP over WebSocket) and are not currently supported.

## Limitations

- **Max 2 MQTT connections**: The printer limits concurrent MQTT clients. The service uses one slot.
- **No UDP discovery in the browser**: Browsers can't send UDP — printer IP must be configured in `.env`. The service itself sends a discovery request only with `PRINTER_AUTO_LOCATE=true`, to find a printer whose address changed.
- **Camera CORS**: The MJPEG stream on port 8080 is proxied through the service to avoid CORS issues.
- **LAN-only**: Cloud mode is not supported.

## Protocol Quirks

- Method 1045 (thumbnail) requires `file_name` (with underscore), but 1046 (file detail) requires `filename` (no underscore). Using the wrong form returns error 1003.
- `total_layer` is often missing from delta status updates — fetched separately via method 1046.
- Fan speed is PWM 0-255, not percentage. Convert: `pct = Math.round(speed / 255 * 100)`.
- `gcode_move` (not `gcode_move_inf`) — code normalizes the old name at ingest for firmware compat.
- Sub-status 1066 is undocumented but observed during Canvas filament swaps (firmware 01.03.01.89).
- Canvas filament swaps: sub_status mostly stays at 2075 (Printing) with brief flickers to 1045/1066; `zones.current` is the reliable indicator (toolhead moves to cutter/purge areas).
- Sensor-based filament runout (`filament_detected` 1→0) during `machineStatus === 2` always means filament change, never actual runout. Real runouts trigger exception codes 109/1211.

## Zone Detection

Server-side toolhead zone tracking based on `gcode_move.x/y` coordinates:

| Zone | Center | Boundary | Purpose |
|------|--------|----------|---------|
| `cutter_area` | X=254, Y≈3.5 | X:245-265, Y:-5-15 | Filament cutter |
| `purge_area` | X=52.5, Y=264 | X:40-65, Y:257-275 | Purge/poop area |
| `print_area` | — | X:0-256, Y:0-256 | Normal printing |
| `outside` | — | everything else | Fallback |

Used to suppress false AI stall alerts and filament runout events during Canvas filament changes.

## AI Print Monitoring

Enable with `AI_ENABLED=true`. Three detection backends run in parallel:

**SigLIP zero-shot classification** (`AI_LOCAL_ENABLED`): Runs the `Xenova/siglip-base-patch16-224` model locally via `@huggingface/transformers`. Classifies camera frames against configurable text labels (spaghetti, bed adhesion, stringing, layer shift, warping, blob, empty bed, etc.). SigLIP uses per-label sigmoid scores (each 0–1 independently), normalized to a relative distribution for threshold comparison. Labels are customizable via Settings UI or `GET/POST/DELETE /api/config/ai-labels`.

**Motion-based stall detection**: Computes frame-to-frame pixel diff (160×120 grayscale via sharp). If motion drops below 0.5% for 3 consecutive frames while printing, injects a `print_stalled` issue.

**VLM analysis** (`AI_VLM_ENABLED`, off by default): Sends camera snapshots to an external vision-language model (Ollama or OpenAI-compatible API). Can detect issues SigLIP cannot: `under_extrusion`, `nozzle_clog`, `print_stalled`.

**Zone-aware filtering**: Analysis only runs when `sub_status === 2075` (Printing) AND `zones.current === 'print_area'`. Skipped during heating, filament changes, and when the toolhead is in the cutter/purge area.

**Alert logic**: Each cycle, critical issues add +2 and warnings add +1 to a consecutive counter (OK decays by -1). When the counter reaches `AI_ALERT_THRESHOLD` (default 3), an alert fires and is sent to Telegram (if configured) with a camera snapshot, and to the webhook (if configured) without one. Alerts are rate-limited by `AI_ALERT_COOLDOWN` (default 300s).

**Charts**: AI data is shown as 5 score groups: Print in Progress, Spaghetti/Failure, Empty Bed, Paused/Stopped, Other — plus a motion percentage line.

## Credits

- [gcode-preview](https://github.com/remcoder/gcode-preview) — Three.js gcode toolpath visualization
- [elegoo-link](https://github.com/ELEGOO-3D/elegoo-link) — Elegoo's official C++ SDK
- [elegoo-homeassistant](https://github.com/danielcherubini/elegoo-homeassistant) — CC2 protocol documentation
- [Fluidd](https://github.com/fluidd-core/fluidd) — UI design inspiration
- [mqtt.js](https://github.com/mqttjs/MQTT.js) — MQTT client library

## License

MIT
