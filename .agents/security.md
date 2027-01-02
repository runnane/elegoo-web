# Security

Start from the accurate statement, because every design decision here follows from it:

> **Every write surface needs one shared key, `SERVICE_API_KEY` — when it is set:**
> `/api/*` writes (ELEG-139), `/ws` command frames (ELEG-140), the `/mcp` control tools
> (ELEG-141), Moonraker writes on `/moonraker/*`, `:7125` HTTP and both `:7125`
> WebSockets (ELEG-142), and OctoPrint writes on `/octoprint/*` and `:7125/api/*`
> (ELEG-143). With the key unset, which is the default, every write on every surface is
> open, exactly as before. With it set, each surface refuses a write without the key —
> `Authorization: Bearer` or `X-Api-Key` over HTTP, an auth frame or the upgrade headers
> on `/ws`, `server.connection.identify {api_key}` or the upgrade headers on the Moonraker
> WebSockets. Reads stay open by design, the camera included (see below).

So **the key protects the printer only once it is set in production**: the owner's
decision (ELEG-25) is read/write separation with one key across every surface, every
surface now enforces it in code, and ELEG-144 (setting the key in production) is the step
that turns it on.

How the key works, for whoever extends it to the next surface — `src/server/write-auth.ts`:

- **Unset → open.** Failing closed would break every existing deployment on upgrade.
  Startup logs a warning; `/api/health` reports `writeAuth: "enabled" | "disabled"`, so the
  state is verifiable at the receiver.
- **No key presented → reads pass, writes 401.** "Write" on `/api/*` is default-deny: any
  method other than GET/HEAD, except the one listed open write (`POST /api/client-error`,
  a size-capped log line). A new write route is gated without anyone remembering to.
- **A wrong key → 401 on any request, reads included.** A client then gets an honest
  answer, and an operator can check the gate with a request that changes nothing.
- **Compared as SHA-256 digests with `timingSafeEqual`**; at least 32 characters, or boot
  fails — which is what keeps rate limiting out of scope. Only the `Bearer` scheme
  counts, so a proxy forwarding `Basic` auth reads as no key, not a wrong one.
- **Never logged, never echoed** — not in a refusal, not in a boot error.
- The SPA holds the key in `localStorage` (Settings → API key) and sends it only on
  writes. Any script running on the page can read it; that is accepted for one shared key
  on a framework-free SPA with no third-party scripts.

The rest of this page describes the exposure that remains. It was the original design:
the service was written for a trusted LAN. It becomes a serious problem the moment the port is reachable from
somewhere else, and **whether it is, is decided outside this repo** (a proxy or tunnel
configured in the `~/ansible` repo; the specifics for a given deployment belong in the
tracker, not in this public repository).

`BIND_ADDRESS` (default `0.0.0.0`, ELEG-93) makes the interface both HTTP servers listen
on configurable, but does not by itself narrow anything — it is the knob, not the
decision. Which value production should actually use is ELEG-94, tracked separately
because it changes who can reach a service that drives a physical machine.

## What an unauthenticated request can do

Not just read. The control surface is complete:

| Surface | Reachable without credentials | Includes |
| --- | --- | --- |
| `/mcp` control tools | **no, when `SERVICE_API_KEY` is set** (ELEG-141, Bearer or `X-Api-Key`, checked per HTTP request, not per session); yes when unset | all 21: `set_temperature`, `fan`, `speed_mode`, `led`, `home`, `move`, `start_print`, `pause_print`, `resume_print`, `stop_print`, **`emergency_stop`**, the calibrations and self-check, `delete_file`, filament load/unload, `set_auto_refill`, `enable_video_stream` and raw **`send_command`** (always gated) |
| `/mcp` reads | yes, by design | the 10 read tools, every `printer://*` resource, `initialize`, `tools/list` — a **wrong** key is still a 401 |
| `/api/*` writes | **no, when `SERVICE_API_KEY` is set** (ELEG-139); yes when unset | file upload and precache, the print queue (incl. `start-next`, ELEG-35), video-stream enable (printer commands), debug capture, layer-data and report deletes, Telegram/AI-label config, connection presets |
| `/api/*` reads | yes, by design | status, metrics, `/api/metrics/prometheus` (a stock Prometheus scrapes it with no credentials, or with the key as Bearer), camera snapshot/stream/overlay and `/webcam/*`, file and report downloads, `GET /api/queue` |
| OctoPrint writes: `/octoprint/*` on the main port **and `:7125/api/*`** (one router, two mounts) | **no, when `SERVICE_API_KEY` is set** (ELEG-143, `X-Api-Key` or Bearer — what a slicer's OctoPrint host sends); yes when unset | `POST /api/printer/{tool,bed,printhead}`, `POST /api/job` (start, cancel, pause, resume, restart), and — default-deny by method inside `createOctoPrintRouter` — any non-GET/HEAD request except the `POST /api/login` stub (open, as OctoPrint exempts Login; a keyless caller is answered as an inactive guest), so a future upload route (`POST /api/files/local`) is gated before it exists. Refusals are **403**, OctoPrint's convention, not 401 |
| OctoPrint reads | yes, by design | version, server, connection, printer/tool/bed/chamber, job, files, settings, printer profiles, current user — a **wrong** key is still a 403, so a slicer's "Test connection" is honest. `/api/settings` reports `api.enabled: true` with the key set and never the key; `/api/currentuser` answers a guest unless the key was presented |
| Moonraker writes: `/moonraker/*` on 8088, `:7125` HTTP, and **both** `:7125` WebSockets (`/websocket` and the catch-all `/`, `/klippy`, …) | **no, when `SERVICE_API_KEY` is set** (ELEG-142); yes when unset | print start/pause/resume/cancel, **emergency stop**, `gcode.script`, file upload/move/copy/delete and directories, history deletes, job-queue changes, webcam items, `machine.*` and `*restart`, announcements and log rollover. One table, `src/server/moonraker-auth.ts`: HTTP is default-deny on any non-GET; JSON-RPC is default-deny by name (an unclassified method runs nothing). The key arrives as `X-Api-Key` / Bearer, or over the WebSocket as `server.connection.identify {api_key}` (KlipperScreen's `moonraker_api_key`) or on the upgrade; refusals are Moonraker's `{code: 401, message: "Unauthorized"}`. A wrong key is a 401 on any HTTP route, reads included, and over the WebSocket a 401 on identify that leaves the connection read-only. Mainsail and Fluidd cannot send a static key, so they are read-only clients. That is deliberate (ELEG-145, owner decision 2026-11-30): no Moonraker `access.login` and no `trusted_clients`-style IP allowlist, and the write clients are the web UI, KlipperScreen and the slicers |
| Moonraker reads and the open groups | yes, by design | state, objects query/subscribe, file lists, history/queue status; `server.connection.identify`; `access.*` (which still hand out no key and no token — `access.info` keeps `login_required: false`); `server.database.*` (the clients' UI preferences), **except writes to the `webcams` namespace**, which gated `server.webcams.post_item` also writes |
| `/ws` command frames | **no, when `SERVICE_API_KEY` is set** (ELEG-140), except proven reads; yes when unset | every `{type:'command'}` method not on the default-deny read allowlist in `src/server/method-policy.ts` (`1002, 1036, 1044, 1045, 1046, 1048, 2005`, each with its evidence) — temperature, motion, print control, emergency stop, deletes, calibration, filament, and every method nobody has proven to be a read (2006 included). The key arrives as an `{type:'auth', key}` frame (browsers cannot set WebSocket headers; a `?key=` would land in proxy logs) or as `Authorization: Bearer` / `X-Api-Key` on the upgrade; a refused frame is answered `command_refused` (`code: 'auth'`) and never forwarded. A wrong key leaves the connection unauthorised but still able to read. **And, while a job is active, the print guard** (ELEG-176, below): an authorised frame can still be refused, as `command_refused` with `code: 'busy'` |
| `/ws` stream | yes, by design | connecting, the `init` snapshot and every broadcast: the same state `/api/status` serves |

**The print guard (ELEG-176) is a second check, independent of the key.** While
`machine_status.status` is 2 (printing, paused included) or 15 (power-loss recovery), the
following are refused, **with the key too**:

- home and move;
- feed/retract and the Canvas tray load/unload;
- the four calibrations;
- a 1028 that would turn a heater off, set the nozzle below 170 °C, or that carries no
  recognised target at all.

A safe target change still goes through. So do pause, resume, stop, emergency stop, fans,
light and speed. The rule protects a job from a mis-click or a misbehaving client; it does
not stand in for the key.

**`src/server/print-guard.ts` is the single policy.** Every surface asks it before sending
and answers in its own convention:

| Surface | Refusal |
| --- | --- |
| `/ws` | `command_refused`, `code: 'busy'` |
| `/mcp` | `isError` |
| Moonraker HTTP | 409 |
| Moonraker JSON-RPC | an rpc 409 plus a `!!` console line |
| OctoPrint | 409 |

`MqttBridge.setCommandGuard`, wired in `index.ts`, drops anything a surface forgot to ask
about. It logs a warning when it does. The UI lock (ELEG-163) is stricter on purpose: it
also locks Set and the presets. "Printing" comes from one predicate, `isJobActive` in
`src/types.ts`, which the UI lock and the server share. A new surface that sends one of
these methods must call `printBusyRefusal` (or `printBusyRefusalAll` for a compound
request) before it answers success. Without that call the bridge still refuses, but the
caller is told it worked.

**Connection presets (ELEG-95) are the one write that is off by default.** `POST
/api/printers`, `DELETE /api/printers/:id` and `POST /api/printers/:id/activate` refuse
with 403 unless `CONNECTION_PRESETS_API=true` — and, with `SERVICE_API_KEY` set, also
need the key; the right key does not lift the flag. Switching is different in kind from the
rows above: it re-points *every* consumer at once, and it makes the service dial — and
proxy file downloads, uploads and the camera from — an address the request chose. So it
is exposed on REST only (for the settings page), never on `/mcp`, the compat layers,
Telegram or `/ws`; `PRINTER_PASSWORD` is never sent to a saved preset's address (a preset
carries its own access code, or the vendor default); and a switch is refused while the
connected printer is printing.

**`PRINTER_AUTO_LOCATE` is off by default because it trusts the network.** Discovery replies
are not authenticated, so a host on the same `/24` that answers with the printer's serial
number while the printer is unreachable is sent its access code. **The serial is not a secret
and does not act as a password:** the printer gives it to any discovery request, and the open
`GET /api/printers` returns it. The option needs a known serial (`PRINTER_SN`, or one learned on
an earlier connection); without one it skips the search silently.

Three things make this sharper than a typical "no auth" note:

1. **The consequences are physical.** A request can heat a nozzle, drive the toolhead,
   start a job or abort a 14-hour print. There is no undo.
2. **`Access-Control-Allow-Origin: *` — fixed in ELEG-24, and worth understanding anyway.**
   It used to be set on **five** surfaces: `/mcp`, `/octoprint/*`, `/moonraker/*`, and the
   two the original note missed — **`/api/*`** (the snapshot, stream and control routes)
   and **the dedicated `:7125` server**. With no credentials to withhold, that meant **any
   web page a browser visits could issue those requests** from inside the network the
   browser is on. A `SameSite` cookie does not help, because there is no cookie.

   This is the one that survived a LAN-only deployment intact, and it is easy to
   under-rate: the attacker does not need to reach the network, only to get someone who is
   already on it to load a page. "It is not exposed" is an answer about inbound routing,
   not about this.

   The default is now **same-origin** — no `Access-Control-Allow-Origin` at all unless
   `CORS_ALLOWED_ORIGINS` names one. The SPA is served by the origin it calls, so it needs
   none. A browser-based compat client on another origin (Mainsail, Fluidd) now needs that
   variable set; `*` still works as an explicit opt-in, which is the point — the dangerous
   setting should be something a person chose.

   All five surfaces go through `src/server/cors.ts`. **Add a new surface and you get the
   policy for free only if you route through it** — the `:7125` server is the cautionary
   example: it sets the headers once in `handleHttp` precisely because ~100
   `jsonResult`/`jsonError` call sites could each have forgotten.
3. **The compat layers used to advertise auth they did not have.** `octoprint-compat.ts`
   returned a fixed `apikey: 'elegoo-cc2-compat'` and the Moonraker layer answered
   `access.get_api_key` — so a client showed "connected, authenticated" while nothing was
   ever checked. ELEG-26 withdrew both; ELEG-143 makes the OctoPrint answers follow the
   real key (`src/server/compat-auth.ts`). Keep them truthful: an auth answer must
   describe what the router actually checks, and must never carry the key.

**Rule:** never add an endpoint on the assumption that only the LAN can reach it, and
never add one that widens the write surface without saying so on the issue. A new `/api/*`
write is gated automatically by the default-deny classifier in `rest-api.ts`, and a new
OctoPrint route by the method check at the top of `createOctoPrintRouter`, and a new
Moonraker HTTP write by the one in `moonraker-auth.ts` (a new JSON-RPC `case` runs nothing
until it is added to that file's open or gated table, and a test fails until it is). A new
*surface* is not gated by anything until someone gates it — say so on the issue, and don't
design it as though the key already covered it.

**And before claiming this service is or is not exposed, measure it properly.** A `curl`
from the host resolves and routes from inside the network, so a `200` proves the service is
up and nothing else — that mistake was made while writing these docs (2026-08-07) and
produced two URGENT issues on a false premise. The honest check is: what does a *public*
resolver return for the name (a routable address, or an RFC1918 one?), and does a client
genuinely off the network reach it? See [deployment.md](deployment.md).

## The camera and the print data are not neutral either

`/api/snapshot`, `/api/stream` and the Telegram `/photo` command return a **live image
of a room**. The report PDFs under `${DATA_DIR}/reports`, the gcode cache and the debug
captures are all served over the same unauthenticated API. Treat all of it as personal
data under the org policy: it is a camera in someone's home or workshop, so an endpoint
that exposes it more widely, or a fixture that commits one of those images, is not a
detail.

**The camera stays open under `SERVICE_API_KEY`, deliberately (ELEG-25 plan, decision
3d).** Viewing changes nothing on the machine, and the owner listed the camera views among
the reads. More concretely, every consumer embeds it as `<img>` or MJPEG — the SPA, and
Mainsail/Fluidd webcam tiles — and those cannot send a header. Gating it would need a key
in the query string (it ends up in proxy logs and browser history) or a cookie (which
brings back the cross-site request risk a header-only design avoids). So the key keeps
today's exposure of the image rather than widening it; it does not narrow it. The camera
*writes* are gated: `POST /api/debug/videostream/*` commands the printer.

**The Telegram bot's inbound commands are gated on the sender — keep it that way.**
`/start`, `/help`, `/status` and `/photo` once registered with no filter on who sent
them, so **any** Telegram user who found the bot got printer status and a camera photo;
outbound went only to `TELEGRAM_CHAT_ID`, but inbound was open. ELEG-3 closed it:
`src/server/allowlist.ts` holds the decision (pure, and the one part of the bot a test
reaches — `src/server/__tests__/telegram-allowlist.test.ts`), and
`src/server/telegram.ts` gates on it *before* the handler does any work. Two properties
are load-bearing: ids are compared as **numeric ids, never handles** (handles are
re-assignable), and an **empty allowlist denies everyone** rather than allowing all — a
missing env var must not reopen the hole. Any new command goes behind the same gate.

That fix had to be written twice, because an unreachable second copy of the bot lived
under `src/telegram/`. It is deleted (ELEG-23), so there is now exactly one place to
get this right.

## Secrets

- `PRINTER_PASSWORD`, `TELEGRAM_BOT_TOKEN`, `AI_VLM_API_KEY`, `SERVICE_API_KEY` come from the environment
  (`.env`, gitignored) via `src/server/config.ts`. Read them at runtime through that
  config object — never hardcode one, never send one to the browser, never log one.
  `logger.ts` writes to `${DATA_DIR}/logs`; an `AI_VLM_API_KEY` in a debug line is a
  credential on disk and, given the above, a credential behind an unauthenticated
  endpoint.
- **The printer's own auth token is redacted from the raw MQTT stream** (ELEG-186). Every
  raw request and reply is broadcast to every `/ws` client and written to
  `/api/debug/capture` files, and both are open. The firmware enum names three methods
  about the token: 1049 `UPDATE_TOKEN`, 1050 `GET_TOKEN`, 1053 `SET_TOKEN_SWITCH`.
  `StateStore` passes every forwarded payload through `redactSecretPayload`
  (`src/server/secret-payload.ts`): for those methods only `id`, `method` and
  `error_code` survive. Nothing in the repo sends them, but another broker client, a `/ws`
  command frame or MCP `send_command` can. A new consumer of raw payloads reads them from
  `StateStore`'s events, never from the bridge directly, or it bypasses the redaction.
  Until ELEG-186 the store also copied a 1050 reply's `url` into a field sent to every
  browser (`videoUrl`, now `timelapseUrl` and fed by 1051 only).
- **The webhook is an outbound call to an address the operator chose** (ELEG-252,
  `src/server/webhook-notifier.ts`), off unless `WEBHOOK_URL` is set. Four rules hold it:
  - **The URL is a secret**, like `WEBHOOK_SECRET`: Discord- and Slack-style URLs carry
    their token. It is not logged, quoted in a boot error or returned by
    `GET /api/config/webhook`. A failed `fetch` can carry the URL or its host in the error's
    message or cause, so only a system error code or a fixed word is logged.
  - **Env only.** A URL writable over the API would let anyone who can reach the service
    aim its requests at internal addresses. Private addresses are allowed in the env value
    on purpose: a receiver on the same LAN is the normal case. Redirects are refused.
  - **The payload is picked field by field, never spread**, so a field added to an event
    later is not leaked. No serial, address, token or image. Free text from the AI backends
    and the camera fetch is left out, because their error text can quote an address. Every
    output format (`json`, `discord`, `slack`, `text`) is derived solely from that filtered
    payload; Discord payloads also set `allowed_mentions: { parse: [] }` so filenames cannot
    ping a channel. `POST /api/config/webhook/test` only sends to the env-configured URL,
    is rate-limited, and is gated by `SERVICE_API_KEY` like every other `/api/*` write.
  - **It never delays the state stream**: a bounded queue, one request in flight.
- **Committed files carry placeholders only** — `.env.example`,
  `docker-compose.example.yml`, `contrib/install.sh`'s generated default `.env`, any
  fixture. This repo is **public**: a committed secret is published, and rotating it is
  the only remedy.
- **There are two `.env` files** on a host that runs the service locally: the
  checkout's and production's. Neither is in git; see
  [deployment.md](deployment.md).
- **Environment-specific hostnames are the same category, and are easier to miss than a
  secret.** `vite.config.ts`'s `server.allowedHosts` hardcoded a deployment hostname and
  a private RFC1918 address for the life of the repo (ELEG-82). Neither is a credential,
  which is exactly why nobody looked twice — but a hostname naming the production
  deployment plus an internal addressing scheme is *"infrastructure detail that could aid
  an attacker"*, and it sat in a **public** repo. They now come from
  `VITE_ALLOWED_HOSTS` in the gitignored `.env`, defaulting to `localhost`.

  Two things worth carrying forward. First, **dev-only config still gets committed** —
  `server.*` never reaches production, so it reads as harmless and escapes the review
  that a runtime setting would get. Second, **the values remain in git history and that
  is a deliberate accepted decision, not an oversight**: rewriting published history is
  disruptive and out of proportion for a public DNS name and an unreachable LAN address.
  Do not re-file it. If a genuine *secret* ever lands here, the calculus is different and
  rotation — not a rewrite — is the remedy, as above.
- Org data-protection policy applies to everything an agent writes, not just code: no
  real credentials, no personal data, no internal network detail in issue comments, PR
  bodies, commit messages or committed docs. Use placeholders, and redact before pasting
  any command output into the tracker.

## Input validation, such as it is

`config.ts` validates `PRINTER_IP` and the ports at boot and throws — that is the only
systematic validation in the service. Route handlers in `rest-api.ts` parse their own
input ad hoc.

So when you add a handler: validate its input in the handler (`zod` is already a
dependency and is the right tool), reject rather than coerce, and **never interpolate
request input into a path** — `/api/files/*`, `/api/reports/*` and
`/api/debug/captures/*` all map a request string onto the filesystem, which is the place
a traversal bug will appear. Decode once, then check the resolved path is inside the
directory you meant.

## What to do when you find something here

Findings about *this deployment* — what is exposed, from where, and what answered —
belong in the **ELEG tracker** (the portal is private), labelled `bug` + the relevant
area, with a priority that reflects that the device is physical. What belongs in this
public repo is the *shape* of the problem and the rule that prevents the next one, which
is what this page is.
