# MCP Server — Elegoo CC2

Model Context Protocol server for AI agent integration with Elegoo Centauri Carbon 2 printers.

**Endpoint**: `POST /mcp` (StreamableHTTP transport with session management)

## Connection

The MCP server uses [StreamableHTTP](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#streamable-http) transport:

1. Send a JSON-RPC `initialize` request to `POST /mcp`
2. The response includes `Mcp-Session-Id` header — include it in all subsequent requests
3. Use `GET /mcp` with the session header for SSE streaming
4. Use `DELETE /mcp` with the session header to close the session

Each session gets its own MCP server instance with access to the shared printer state and MQTT bridge.

## Authentication

When the service runs with `SERVICE_API_KEY` set, **every tool that changes the machine or
the print queue needs the key**: all 30 tools under Control, Print Management, Maintenance,
File & Filament, Print Queue and Camera & Advanced below, `send_command` included. The 18
Read-Only tools, all `printer://*` resources, `initialize` and `tools/list` stay open.

Send the key as a Bearer token on **every** request (`X-Api-Key: <key>` is accepted too):

```
Authorization: Bearer <SERVICE_API_KEY>
```

- **Checked per HTTP request, not per session.** A session opened with the key grants
  nothing to a later request on the same `Mcp-Session-Id` that does not carry it, so set the
  header in the client config rather than only on `initialize`.
- **No key presented** → reads work; a gated tool returns an MCP tool error (HTTP 200, the
  JSON-RPC call succeeds) and nothing is sent to the printer:

  ```json
  { "content": [{ "type": "text", "text": "\"emergency_stop\" needs SERVICE_API_KEY. This action needs the service API key. Send it as \"Authorization: Bearer <key>\" or \"X-Api-Key: <key>\"." }], "isError": true }
  ```

- **A wrong key presented** → **HTTP 401** on any request, reads and `initialize` included.
- **`SERVICE_API_KEY` unset** → every tool is open, as before the key existed.

Client config, e.g. for Claude Code (the key comes from your environment, never a file in a
repo):

```bash
claude mcp add --transport http elegoo http://localhost:8088/mcp \
  --header "Authorization: Bearer ${SERVICE_API_KEY}"
```

or in a JSON MCP config:

```json
{
  "mcpServers": {
    "elegoo": {
      "type": "http",
      "url": "http://localhost:8088/mcp",
      "headers": { "Authorization": "Bearer ${SERVICE_API_KEY}" }
    }
  }
}
```

## Resources

Read-only data exposed as MCP resources for context retrieval.

| URI | Description |
|-----|-------------|
| `printer://status` | Human-readable status summary (temps, fans, progress, errors, zones) |
| `printer://files` | JSON array of files on printer storage (name, size, type) |
| `printer://metrics` | Structured JSON metrics snapshot (temps, print progress, filament, layers, zone) |
| `printer://events` | Last 50 event log entries (print starts, errors, layer changes) |
| `printer://system` | System info — firmware version, model, serial number, IP (from method 1001) |
| `printer://zones` | Toolhead zone detection state and history (current, previous, enteredAt, history) |

## Tools

### Read-Only

Tools that report the printer's state from the service's memory (such as `status`, `temperatures`, `canvas_info` and `files`) keep
returning the last known values when the printer is unreachable. They then add a second text item starting with
`WARNING: STALE DATA` that says how long ago the service last heard from the printer. `GET /api/status` has the same in
`connection` (`live`, `lastMessageAt`, `ageSec`). `events`, `queue_status`, `report_get`,
`camera_snapshot` and the `printer://` resources carry no warning;
`connected` in `printer://metrics` is `false` while the printer is away.

- The age is the time since last contact, not the age of the values. A printer that refuses the service's
  registration (too many clients) still answers each attempt, so hours-old values can show an age of a few seconds.
- A printer that vanishes without closing the connection still counts as connected until two heartbeats are missed,
  up to about a minute. `ageSec` keeps growing meanwhile.
- `files` is only as fresh as the last listing. The service does not list files when it connects, so the list can be
  old, with no warning, while connected.

Open — no key needed.

| Tool | Parameters | Description |
|------|-----------|-------------|
| `status` | — | Printer status summary (text) |
| `printer_overview` | — | Single comprehensive snapshot (state, pause/job flags, temps, toolhead, print, CANVAS, exceptions, camera/AI health, queue, recent events) |
| `temperatures` | — | Nozzle, bed, and chamber temperatures |
| `print_progress` | — | Active print details (status, sub-status, `is_paused`, `is_job_active`, filename, progress, layer, elapsed, remaining, speed) |
| `files` | — | List gcode files with sizes |
| `get_file_detail` | `filename`, `source?` (local\|u-disk, default local) | Query gcode file metadata (`1046`: layers, estimated time, filament usage, `color_map`) |
| `storage_info` | — | Query printer storage capacity (`1048`: total/used/free bytes) |
| `print_history` | `offset?` (int >= 0, default 0), `limit?` (1-100, default 20) | Query historical print records stored on the printer (`1036` takes no parameters; `history_task_list` is sliced server-side) |
| `events` | `count?` (int 1-1000, default 20) | Recent event log entries |
| `system_info` | — | Firmware, hardware, and network info, from method 1001 (`GET_ATTRIBUTES`) |
| `zones` | — | Toolhead zone state (current zone, history) |
| `layers` | `last?` (int 1-10000, default all) | Layer time history |
| `filament_usage` | — | Per-spool filament usage tracking |
| `canvas_info` | — | Canvas/AMS spool status (colors, types, loaded state) |
| `camera_snapshot` | — | Capture a live JPEG camera frame (native MCP image content) plus camera health |
| `queue_status` | — | Current print queue items, active job, hold state, and last finished job |
| `reports_list` | `limit?` (int 1-100, default 20) | List saved print reports (newest first) plus active print summary |
| `report_get` | `id` | Get full JSON for one saved print report |

### Control

**Needs the key** when `SERVICE_API_KEY` is set (see [Authentication](#authentication)) — as does every tool below this point.

| Tool | Parameters | Description |
|------|-----------|-------------|
| `set_temperature` | `nozzle?` (0-300°C), `bed?` (0-120°C) | Set nozzle and/or bed temperature |
| `fan` | `name` (part\|aux\|case), `speed` (0-100%) | Set fan speed |
| `speed_mode` | `mode` (silent\|balanced\|sport\|ludicrous) | Set print speed mode |
| `led` | `on` (boolean) | Toggle LED light on/off |
| `home` | `axes?` (xy\|z\|xyz, default xyz) | Home printer axes |
| `move` | `axis` (x\|y\|z), `distance` (-300 to 300 mm) | Jog a single axis (negative = reverse) |

**Refused while a job is active** (status Printing or Power Loss Recovery; see the print guard under [Error Handling](#error-handling)): `home` and `move` always. `set_temperature` is refused when it would turn a heater off (`bed: 0`, `nozzle: 0`) or set the nozzle below 170 °C. Any other target change still goes through mid-print. A call with both targets is all or nothing: if either target is refused, nothing is sent. `fan`, `speed_mode` and `led` stay available.

### Print Management

**Needs the key.**

| Tool | Parameters | Description |
|------|-----------|-------------|
| `start_print` | `filename`, `source?` (local\|u-disk, default local), `slot?` (1-4), `expect_material?`, `skip_slot_check?`, `config?` (`slot_map`, `print_layout`, `delay_video`, `printer_check`, `bedlevel_force`) | Start printing a file and report whether the printer accepted it. With a CANVAS connected, the slots and the material the file was sliced for are read from the printer first. Without a `slot`, the only slot holding that material is used, going by its type and its name: one named as a fibre-filled variant (`PETG-CF` for a `PETG` file), without the material in its name, or with a name that contradicts its type (`ABS` on type `PLA`), has to be named to be used. The start is refused if several or none hold it, if the named slot is empty or holds another type, or if the slots or the file cannot be read. If no slot is usable (no CANVAS connected, or every slot empty), a start that names no slot and no `expect_material` prints from what is loaded in the printer, and the answer says that no slot was usable. One that names either is refused, except that a `slot_map` is sent unchecked if the printer reports no CANVAS at all. A slot named for its variant is accepted, and the answer says so. If the file names no material, name a `slot`: it is used unchecked and the answer says so. `expect_material` replaces the material from the file, and then a slot of the same type named for a variant is refused too; use `config.slot_map` for several filaments. Every tool the file uses must be mapped. `skip_slot_check` starts without comparing materials and lets the printer choose any tray not named, which can be the wrong material; a slot that is named must still be readable and not empty. Refused if a job is already active. Only this tool checks slots: `send_command` 1020, the queue and the Moonraker and OctoPrint APIs do not |
| `pause_print` | — | Pause current print |
| `resume_print` | — | Resume paused print |
| `stop_print` | — | Stop/cancel current print |
| `emergency_stop` | — | Emergency stop — immediately halts printer |

### Maintenance

**Needs the key.**

| Tool | Parameters | Description |
|------|-----------|-------------|
| `auto_level` | — | Start auto bed leveling |
| `pid_calibrate` | — | Start PID auto-tune |
| `vibration_calibrate` | — | Start resonance/vibration optimization |
| `self_check` | `ringing?` (bool, default true), `pid?` (bool, default true), `leveling?` (bool, default true) | Run combined self-test |

**All four are refused while a job is active.** They home and probe the bed.

### File & Filament

**Needs the key.**

| Tool | Parameters | Description |
|------|-----------|-------------|
| `delete_file` | `path`, `source?` (local\|u-disk, default local) | Delete a file from printer storage |
| `load_filament` | — | Feed/load filament into extruder |
| `unload_filament` | — | Retract/unload filament from extruder |
| `load_tray` | `canvas_id` (0-3), `tray_id` (0-3) | Load filament from a specific Canvas tray (`2001`) |
| `unload_tray` | `canvas_id` (0-3), `tray_id` (0-3) | Unload filament from a specific Canvas tray (`2002`) |
| `set_tray_filament` | `canvas_id`, `tray_id`, `brand`, `filament_type`, `filament_name`, `filament_code?`, `filament_color` (`#RRGGBB`), `filament_min_temp`, `filament_max_temp` | Configure filament metadata on a Canvas tray (`2003`) |
| `set_auto_refill` | `enabled` (boolean) | Enable/disable Canvas auto-refill |

**`load_filament`, `unload_filament`, `load_tray` and `unload_tray` are refused while a job is active**, because they would start a filament change under a print.

### Print Queue

**Needs the key.**

| Tool | Parameters | Description |
|------|-----------|-------------|
| `queue_add` | `filename`, `source?` (local\|u-disk, default local) | Append a file to the print queue |
| `queue_remove` | `id` | Remove one queued job by ID |
| `queue_move` | `id`, `index` (int >= 0) | Reorder a queued job |
| `queue_clear` | — | Empty the waiting list |
| `queue_resume` | — | Release a queue hold (never starts a print on its own) |
| `queue_start_next` | `bed_cleared` (literal `true`), `id?`, `config?` | Start the head queued job (requires explicit `bed_cleared: true`) |

### Camera & Advanced

**Needs the key** — `send_command` always, because it sends any raw method number.

| Tool | Parameters | Description |
|------|-----------|-------------|
| `enable_video_stream` | `method?` (sdcp\|mqtt, default sdcp) | Enable camera MJPEG stream |
| `send_command` | `method` (int > 0), `params?` (JSON object string, default "{}"), `wait_ms?` (0-15000) | Send raw MQTT command (advanced; optionally awaits `api_response`) |

**`send_command` follows the same print guard**, by method number, so it is no way around it.

## Error Handling

- A gated tool called without the key returns `isError: true` naming `SERVICE_API_KEY` (see [Authentication](#authentication)); a wrong key is an HTTP 401.
- **The print guard.** While a job is active, a refused tool returns `isError: true` with `"<tool>" refused: Printer is busy printing — …`, and nothing is sent. Pause, resume, stop and emergency stop stay available. Retry once the printer is idle. The guard covers:
  - `home`, `move`;
  - heater-off and a nozzle below 170 °C via `set_temperature`;
  - the four calibrations;
  - `load_filament`, `unload_filament`, `load_tray`, `unload_tray`;
  - the matching raw methods through `send_command`: 1024–1028, 1032–1035, 2001 and 2002.

  The policy is `src/server/print-guard.ts` (ELEG-176). `/ws`, Moonraker and OctoPrint apply the same rule.

- Tools that require a printer connection return `isError: true` with "Printer not connected" if the MQTT bridge is disconnected.
- Parameter validation is enforced via Zod schemas — invalid values return descriptive errors.
- `send_command` parses the `params` string as a JSON object and returns an error if invalid.

## Examples

### Get full printer overview
```json
{ "method": "tools/call", "params": { "name": "printer_overview" } }
```

### Set nozzle to 210°C
```json
{ "method": "tools/call", "params": { "name": "set_temperature", "arguments": { "nozzle": 210 } } }
```

### Start a single-filament print from a Canvas slot
```json
{ "method": "tools/call", "params": { "name": "start_print", "arguments": { "filename": "model.gcode", "slot": 2, "expect_material": "PLA" } } }
```

### Start a multi-filament print with Canvas slot mapping
`t` is the tool in the file. `canvas_id` and `tray_id` count from 0, so slot 2 is `tray_id` 1.
```json
{ "method": "tools/call", "params": { "name": "start_print", "arguments": { "filename": "model.gcode", "config": { "slot_map": [{ "t": 0, "canvas_id": 0, "tray_id": 1 }, { "t": 1, "canvas_id": 0, "tray_id": 2 }] } } } }
```

### Get last 10 events
```json
{ "method": "tools/call", "params": { "name": "events", "arguments": { "count": 10 } } }
```

### Send raw MQTT command and await reply
```json
{ "method": "tools/call", "params": { "name": "send_command", "arguments": { "method": 1048, "wait_ms": 3000 } } }
```
