# Architecture

One MQTT connection to the printer, fanned out to six consumers. Everything else
follows from that.

```
              ┌──────────────── printer (CC2) ────────────────┐
              │  MQTT/TCP :1883   ·   MQTT/WS :9001            │
              │  camera MJPEG :8080  ·  UDP discovery :52700   │
              └───────────────────────┬───────────────────────┘
                                      │
                        src/server/mqtt-bridge.ts   ← the ONLY client
                                      │
                        src/server/state-store.ts   ← merged state + events
                                      │
   ┌──────────┬──────────┬────────────┼─────────────┬──────────────┬──────────┐
   │          │          │            │             │              │          │
 /ws       /api/*      /mcp      /octoprint/*   /moonraker/*   :7125      Telegram
ws-       rest-api   mcp-       octoprint-     moonraker-    moonraker-  telegram.ts
transport   .ts      server.ts   compat.ts      compat.ts     server.ts  + telegram/
```

`src/server/index.ts` wires exactly one of each and is the only place that does. Read
it first: it is ~220 lines and is the whole composition.

## The two HTTP servers

| Port | Source | Serves |
| --- | --- | --- |
| `SERVICE_PORT` (8088) | `createServer` in `index.ts` | `/mcp`, `/octoprint/*`, `/moonraker/*`, then everything else falls through to `rest-api.ts` (`/api/*`, `/webcam/*`, and the built `dist/` with SPA fallback) — plus the `/ws` WebSocket upgrade |
| `MOONRAKER_PORT` (7125) | `moonraker-server.ts` | a **dedicated** Moonraker endpoint on its own port, for clients (Mainsail, Fluidd, KlipperScreen) that expect Moonraker at the root |

So the Moonraker compatibility layer exists **twice**, deliberately: path-prefixed on
8088 and root-level on 7125. A change to Moonraker behaviour usually belongs in
`moonraker-compat.ts` (shared logic) rather than in one of the two entry points.

Dispatch on 8088 is **ordered prefix matching in a single handler**, not a router
library. A new route is an `if (url === …)` branch in `rest-api.ts`, and order matters:
the first match wins, and the static/SPA fallback is last.

## Where a change belongs

- **Printer protocol** (a new MQTT method, a new field in the status delta) →
  `mqtt-bridge.ts` for transport, `printer-state.ts` / `types.ts` for the shape,
  `state-store.ts` for derived state and events. Nothing above this layer should parse
  raw MQTT payloads.
- **Derived state that more than one consumer needs** (zone detection, layer times,
  filament usage) → `state-store.ts`, *not* in the REST handler or the MCP tool that
  happens to need it first. The point of the store is that the WebSocket, the MCP
  server and the Telegram bot all see the same numbers.
- **A new browser-facing read or action** → `rest-api.ts` + the matching card in
  `src/ui/*.ts`. Push state changes over `/ws` (`wsTransport.broadcast`) rather than
  making the browser poll.
- **A new printer method sent from the browser over `/ws`** is gated by default
  (ELEG-140): with `SERVICE_API_KEY` set, `ws-transport.ts` forwards a `command` frame
  from a connection without the key only if `src/server/method-policy.ts` lists the
  method as a read. A new read goes on that list **with its evidence** — the service
  sending it itself, or a recorded reference finding — never from a `METHOD_NAMES`
  label; until then an anonymous viewer just goes without it. The stream itself
  (`init`, broadcasts) stays open.
- **A command that can ruin a running job**, on any surface (`/ws`, `/mcp`, the
  Moonraker and OctoPrint layers): motion, homing, heater-off, filament or calibration.
  It must ask `src/server/print-guard.ts` before it sends and before it answers. A new
  method of that kind goes into that module's table. `MqttBridge.setCommandGuard`,
  wired in `index.ts`, runs the same verdict on every `sendCommand` as a backstop
  (ELEG-176). It drops a refused command with a warning. It does not tell the caller,
  so a surface that relies on the backstop alone reports success for a command that
  never left.
- **A new agent-facing capability** → `mcp-server.ts` **and** `MCP.md` in the same
  commit (see [mcp.md](mcp.md)).
- **A new notification** → `src/server/telegram.ts` and, if it suits a machine reader,
  `src/server/webhook-notifier.ts` (plus the README's payload table), both driven off the
  same `state-store` event, never off a poll of the printer.

## State flow, and the two things that surprise people

1. **The printer sends deltas, and the store merges them.** A field absent from a
   status message means *unchanged*, not *cleared* — `printer-state.ts` merges rather
   than replaces. Code that treats a snapshot as complete will read stale-looking
   nulls right after a reconnect.
2. **State outlives the process.** `state-persistence.ts` writes to
   `${DATA_DIR}/state.json` and `persistence.load()` runs **before** the MQTT
   connection opens, so the first thing a browser sees may be restored history rather
   than live data. Layer charts, print history and filament usage all depend on this;
   don't "fix" an empty-looking store by clearing the file.

   The flip side is that restored history can be large: up to 300,000 chart and
   300,000 AI chart points. The WebSocket `init` frame therefore carries a **bounded
   slice** of each (`src/server/init-history.ts`, ELEG-194): the last hour of chart
   points at full resolution, older ones decimated into a 20,000-point budget, the last
   3,600 AI points, and both together held under 8 MiB. Sent whole, the history once
   overran `MAX_BACKLOG` (32 MiB), so every fresh browser was dropped and reconnected for
   ever. The store itself, `state.json` and the REST, MCP and compat readers keep the
   full history. The same goes for the other two persisted-growing fields (ELEG-199):
   `eventLog` is the newest 100 entries (the browser's `MAX_ENTRIES` in
   `src/ui/event-log.ts`; the store keeps 50,000) and `layerTimes` the newest 2,000 (the
   browser's own cap in `src/printer-state.ts`; the layer chart plots only the last 200).
   Both are plain tails, not decimated, because the UI never shows anything older. Worst
   case for the whole frame is the 8 MiB history budget plus well under 1 MiB of the rest,
   which `init-history.test.ts` pins with 50,000 events and 50,000 layer times in the
   store. Anything new added to `init` should be bounded the same way.

## Frontend

`index.html` + `src/main.ts` compose hand-written DOM modules from `src/ui/*.ts` — no
framework, no JSX, no component library. Each card is a module that owns its own DOM
subtree and subscribes to `ws-client.ts` updates. Layout state (which cards are
collapsed / reordered) is persisted client-side by `ui-settings.ts`.

There used to be a `persistence.ts` here too, saving chart and layer data to
localStorage. It was superseded when chart history moved server-side and then sat
unreachable for the life of the repo; knip found it and ELEG-65 deleted it, along with
`mqtt-client.ts` — a browser-side MQTT client from before the service existed, replaced
by `ws-client.ts`. Both are worth knowing about only because their names still read as
plausible in older notes.

`gcode-preview.ts` and `canvas.ts` are the heavy ones (Three.js). Gcode is fetched
through the service's gcode cache. The printer does not serve `/download` at all while
printing (ELEG-136), so `src/server/gcode-precache.ts` fills the cache while it is idle
(ELEG-201): whenever the printer enters idle the service lists the local root, the USB
drive's root (when one is in) and up to eight subfolders of those roots, one level deep
(ELEG-206), and queues the newest uncached `.gcode` files across all of them, downloaded
one at a time and only while `machine_status` is 1. A print-start precache remains as a
fallback but is skipped while printing. That cache is why the preview loads at all mid-print.

The cache key is the printer, the storage and the path on it (`gcode-location.ts`,
`gcodeCacheKey`); the local root's key is unchanged from before ELEG-206. The printer's
status names the active file but **not its storage**, so the preview asks
`/api/files/download?source=auto` and the service resolves it (`resolveGcodeLocation`): the
1020 it sent for that file, else the location whose listing holds that path (local first),
else — for a bare name — the one listed entry anywhere with that file name, else a USB-only
cached copy, else local. Whether the status names a subfolder print with its folder is
unmeasured; both forms resolve. Only the precache's own listings are hidden from `/ws`
(`owns`, by the id the bridge returned) — a browser listing with the same params is the
browser's.

## Optional subsystems

`config.ts` gates each of these; they are off unless configured, and every code path
above must tolerate them being `null`:

- **Telegram** (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`)
- **Webhook** (`WEBHOOK_URL`, optionally `WEBHOOK_SECRET`) — `webhook-notifier.ts`, an
  outbound JSON `POST` per event (ELEG-252). `ai-notifications.ts` feeds the AI alerts to it
  and to Telegram behind one shared cooldown.
- **AI print monitoring** (`ai-monitor.ts`) — motion detection, a local SigLIP
  zero-shot classifier via `@huggingface/transformers`, and optionally a remote VLM
  (OpenAI-compatible or Ollama). Emits `analysis`, `alert` and `ai_chart_data`, which
  `index.ts` forwards to the WebSocket, the store and Telegram.
- **Camera** (`CAMERA_ENABLED`) — a single upstream MJPEG connection fanned out to all
  viewers by `rest-api.ts`. Same principle as the MQTT bridge: one connection to the
  device, N consumers. Don't add a second reader.
