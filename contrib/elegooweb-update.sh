#!/usr/bin/env bash
#
# Elegoo Web — Print-Safe Host Auto-Updater (Opt-In)
#
# Checks whether the printer is idle before pulling/rebuilding/restarting elegoo-web.
# Designed to run from contrib/elegooweb-update.timer (systemd) or cron on a host,
# never from inside the web service itself.
#
# Safety contract (fail-closed):
#   - Queries GET <SERVICE_URL>/api/health (and /api/status fallback).
#   - Skips with exit 0 if a print is active or paused (jobActive=true, or
#     machine_status.status is 2 [printing/paused] or 15 [power-loss recovery]).
#   - Skips with exit 0 if the service is active/running but HTTP cannot be reached.
#   - Checks idle BOTH before pulling and again right before restarting/recreating.
#
# Supported modes:
#   --mode systemd  (default) Fetches SOURCE_DIR git checkout and runs contrib/install.sh
#                   only when origin/<BRANCH> has new commits.
#   --mode docker   Runs `docker compose pull` in COMPOSE_DIR and `docker compose up -d`
#                   only when the container image digest changed.

set -euo pipefail

UPDATE_MODE="${UPDATE_MODE:-systemd}"
SERVICE_URL="${SERVICE_URL:-http://127.0.0.1:8088}"
SERVICE_NAME="${SERVICE_NAME:-elegooweb}"
SOURCE_DIR="${SOURCE_DIR:-}"
BRANCH="${BRANCH:-main}"
COMPOSE_DIR="${COMPOSE_DIR:-}"
COMPOSE_SERVICE="${COMPOSE_SERVICE:-elegoo-web}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: elegooweb-update.sh [options]

Options:
  --mode systemd|docker   Deployment type (default: systemd, or $UPDATE_MODE)
  --url URL               Base URL for health/status checks (default: http://127.0.0.1:8088)
  --service NAME          Systemd unit or compose service name (default: elegooweb / elegoo-web)
  --source-dir DIR        Git checkout path for systemd mode (default: repo root or $SOURCE_DIR)
  --branch NAME           Git branch to track in systemd mode (default: main)
  --compose-dir DIR       Directory containing compose.yml for docker mode ($COMPOSE_DIR)
  --dry-run               Check idle state and available updates without applying
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) UPDATE_MODE="$2"; shift 2 ;;
    --url) SERVICE_URL="${2%/}"; shift 2 ;;
    --service) SERVICE_NAME="$2"; COMPOSE_SERVICE="$2"; shift 2 ;;
    --source-dir) SOURCE_DIR="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    --compose-dir) COMPOSE_DIR="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[elegooweb-update] Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { echo "[elegooweb-update] $*"; }

# Parse health + status JSON using node (always present on systemd installs),
# falling back to python3 or jq on minimal Docker hosts.
evaluate_idle_json() {
  local health_json="$1"
  local status_json="$2"

  if command -v node &>/dev/null; then
    node -e '
      const hRaw = process.argv[1];
      const sRaw = process.argv[2];
      try {
        const h = hRaw ? JSON.parse(hRaw) : null;
        if (h && typeof h.jobActive === "boolean") {
          console.log(h.jobActive ? "BUSY:health.jobActive" : "IDLE:health");
          process.exit(0);
        }
        const s = sRaw ? JSON.parse(sRaw) : null;
        const ms = s && s.status && s.status.machine_status;
        if (ms && typeof ms.status === "number") {
          if (ms.status === 2 || ms.status === 15) {
            console.log(`BUSY:status=${ms.status}`);
          } else {
            console.log(`IDLE:status=${ms.status}`);
          }
          process.exit(0);
        }
        if (h && (h.mqtt === "disconnected" || h.mqtt === "broker_only")) {
          console.log("IDLE:mqtt-" + h.mqtt);
          process.exit(0);
        }
        if (s && s.status === null) {
          console.log("IDLE:no-status");
          process.exit(0);
        }
        console.log("UNKNOWN");
      } catch {
        console.log("PARSE_ERROR");
      }
    ' "$health_json" "$status_json"
    return
  fi

  if command -v python3 &>/dev/null; then
    python3 - "$health_json" "$status_json" <<'PY'
import json, sys
h_raw, s_raw = sys.argv[1], sys.argv[2]
try:
    h = json.loads(h_raw) if h_raw else None
    if isinstance(h, dict) and isinstance(h.get("jobActive"), bool):
        print("BUSY:health.jobActive" if h["jobActive"] else "IDLE:health")
        sys.exit(0)
    s = json.loads(s_raw) if s_raw else None
    ms = (s or {}).get("status", {})
    ms = ms.get("machine_status") if isinstance(ms, dict) else None
    if isinstance(ms, dict) and isinstance(ms.get("status"), int):
        st = ms["status"]
        print(f"BUSY:status={st}" if st in (2, 15) else f"IDLE:status={st}")
        sys.exit(0)
    if isinstance(h, dict) and h.get("mqtt") in ("disconnected", "broker_only"):
        print("IDLE:mqtt-" + h["mqtt"])
        sys.exit(0)
    if isinstance(s, dict) and s.get("status") is None:
        print("IDLE:no-status")
        sys.exit(0)
    print("UNKNOWN")
except Exception:
    print("PARSE_ERROR")
PY
    return
  fi

  echo "NO_JSON_PARSER"
}

check_idle() {
  if [[ "$UPDATE_MODE" == "systemd" ]] && command -v systemctl &>/dev/null; then
    if ! systemctl is-active --quiet "$SERVICE_NAME"; then
      log "Service ${SERVICE_NAME} is not active; proceeding."
      return 0
    fi
  fi

  local health_json status_json verdict
  health_json="$(curl -fsS --max-time 5 "${SERVICE_URL}/api/health" 2>/dev/null || true)"
  status_json="$(curl -fsS --max-time 5 "${SERVICE_URL}/api/status" 2>/dev/null || true)"

  if [[ -z "$health_json" && -z "$status_json" ]]; then
    log "Skipping update: ${SERVICE_URL} is unreachable (fail-closed)."
    return 1
  fi

  verdict="$(evaluate_idle_json "$health_json" "$status_json")"
  case "$verdict" in
    IDLE*)
      log "Print safety check passed (${verdict})."
      return 0
      ;;
    *)
      log "Skipping update: printer not idle (${verdict})."
      return 1
      ;;
  esac
}

update_systemd() {
  if [[ $EUID -ne 0 && $DRY_RUN -eq 0 ]]; then
    log "systemd mode requires root (run via sudo or elegooweb-update.service)." >&2
    exit 1
  fi

  if [[ -z "$SOURCE_DIR" ]]; then
    SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  fi

  if [[ ! -d "$SOURCE_DIR/.git" ]]; then
    log "SOURCE_DIR ($SOURCE_DIR) is not a git checkout." >&2
    exit 1
  fi

  local owner git_cmd
  owner="$(stat -c '%U' "$SOURCE_DIR" 2>/dev/null || echo root)"
  run_as_owner() {
    if [[ "$owner" != "root" && $EUID -eq 0 ]]; then
      su -s /bin/bash "$owner" -c "$1"
    else
      bash -c "$1"
    fi
  }

  local q_dir q_branch
  q_dir="$(printf '%q' "$SOURCE_DIR")"
  q_branch="$(printf '%q' "$BRANCH")"

  run_as_owner "cd $q_dir && git fetch origin $q_branch --quiet"
  local local_sha remote_sha
  local_sha="$(run_as_owner "cd $q_dir && git rev-parse HEAD")"
  remote_sha="$(run_as_owner "cd $q_dir && git rev-parse origin/$q_branch")"

  if [[ "$local_sha" == "$remote_sha" ]]; then
    log "Already up to date (${local_sha:0:7})."
    return 0
  fi

  log "Update available: ${local_sha:0:7} -> ${remote_sha:0:7}"
  if [[ $DRY_RUN -eq 1 ]]; then
    log "Dry run: would update $SOURCE_DIR and run contrib/install.sh."
    return 0
  fi

  if ! check_idle; then
    return 0
  fi

  # Refuse to clobber uncommitted local edits in the source checkout.
  if [[ -n "$(run_as_owner "cd $q_dir && git status --porcelain")" ]]; then
    log "Skipping update: $SOURCE_DIR has uncommitted local changes."
    return 0
  fi

  run_as_owner "set -euo pipefail; cd $q_dir && git pull --ff-only origin $q_branch && CI=true pnpm install --frozen-lockfile && pnpm run build"

  if ! check_idle; then
    log "Print started during build; deferring service restart until next idle window."
    return 0
  fi

  log "Deploying via contrib/install.sh..."
  bash "$SOURCE_DIR/contrib/install.sh"
  log "Updated cleanly to ${remote_sha:0:7}."
}

update_docker() {
  if [[ -z "$COMPOSE_DIR" ]]; then
    log "docker mode requires --compose-dir or COMPOSE_DIR." >&2
    exit 1
  fi

  cd "$COMPOSE_DIR"
  local before_id after_id
  before_id="$(docker compose images -q "$COMPOSE_SERVICE" 2>/dev/null | head -n1 || true)"

  log "Pulling latest image in ${COMPOSE_DIR}..."
  if [[ $DRY_RUN -eq 1 ]]; then
    log "Dry run: would run 'docker compose pull' and recreate if image changed."
    return 0
  fi

  # Pull while the container keeps serving (no downtime if unchanged or if a print starts).
  docker compose pull --quiet "$COMPOSE_SERVICE"
  after_id="$(docker compose images -q "$COMPOSE_SERVICE" 2>/dev/null | head -n1 || true)"

  if [[ -n "$before_id" && "$before_id" == "$after_id" ]]; then
    log "Container image is already up to date (${before_id:0:12})."
    return 0
  fi

  if ! check_idle; then
    log "Print started during pull; deferring container recreate until next idle window."
    return 0
  fi

  log "Recreating container (${before_id:0:12} -> ${after_id:0:12})..."
  docker compose up -d "$COMPOSE_SERVICE"
  log "Container updated cleanly."
}

if ! check_idle; then
  exit 0
fi

case "$UPDATE_MODE" in
  systemd) update_systemd ;;
  docker)  update_docker ;;
  *)
    log "Invalid --mode '$UPDATE_MODE' (expected 'systemd' or 'docker')." >&2
    exit 2
    ;;
esac
