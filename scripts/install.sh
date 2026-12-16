#!/usr/bin/env bash
# open-coach installer (Docker). Safe to run again: it keeps your .env and data.
#
#   ./scripts/install.sh                 # interactive; uses Tailscale if it's set up
#   ./scripts/install.sh --yes           # no questions, defaults only
#   ./scripts/install.sh --domain coach.example.com   # public HTTPS on your own domain
#   ./scripts/install.sh --no-tailscale  # local only (http://127.0.0.1:<port>), for testing
#   ./scripts/install.sh --with-ollama   # also run a local AI model on this server, outside Docker (no API key)
#
# Other options: --http-port N  --https-port N (Tailscale port, default 8443)
#                --ollama-model NAME (default qwen3:8b, about 5 GB download; uses an NVIDIA GPU if present)
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)

YES=0 DOMAIN="" USE_TS=auto HTTP_PORT="" TS_PORT=8443 OLLAMA=0 OLLAMA_MODEL_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) YES=1 ;;
    --domain) DOMAIN=${2:?--domain needs a value}; shift ;;
    --no-tailscale) USE_TS=no ;;
    --http-port) HTTP_PORT=${2:?}; shift ;;
    --https-port) TS_PORT=${2:?}; shift ;;
    --with-ollama) OLLAMA=1 ;;
    --ollama-model) OLLAMA=1; OLLAMA_MODEL_ARG=${2:?}; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
die() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
ask() { # ask "question" default -> answer
  local a
  if [ "$YES" = 1 ] || [ ! -t 0 ]; then echo "$2"; return; fi
  read -r -p "  $1 [$2] " a </dev/tty
  echo "${a:-$2}"
}

# ---------- 1. Requirements ----------
bold "1/5 Checking requirements"
OS_ID=unknown
case "$(uname -s)" in
  Darwin) OS_ID=macos; PRETTY_NAME=macOS ;;
  Linux)
    if [ -r /etc/os-release ]; then . /etc/os-release; fi
    OS_ID=${ID:-linux}
    ;;
esac
hint() {
  case "$OS_ID" in
    macos)
      case "$1" in
        docker|docker-compose) echo "install and open Docker Desktop for Mac (https://docs.docker.com/desktop/setup/install/mac-install/)" ;;
        netstat) echo "add /usr/sbin to PATH (macOS includes netstat)" ;;
        *) echo "brew install $1" ;;
      esac
      ;;
    ubuntu|debian|raspbian|pop|linuxmint) echo "sudo apt install $1" ;;
    fedora|rhel|centos|rocky|almalinux) echo "sudo dnf install $1" ;;
    arch|manjaro|endeavouros|omarchy) echo "sudo pacman -S $1" ;;
    *) echo "install $1 with your package manager" ;;
  esac
}
missing=0
need() { # need command package
  if ! command -v "$1" >/dev/null 2>&1; then
    info "missing: $1  ->  $(hint "$2")"; missing=1
  fi
}
need git git
need openssl openssl
need curl curl
need docker docker
if [ "$OS_ID" = macos ]; then
  need netstat netstat
elif ! command -v ss >/dev/null 2>&1; then
  need lsof lsof
fi
[ "$missing" = 0 ] || die "install the missing tools above, then run this again."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing -> $(hint docker-compose)"
if ! docker info >/dev/null 2>&1; then
  if [ "$OS_ID" = macos ]; then
    die "can't talk to Docker. Open Docker Desktop, wait until the engine is running, then run this again."
  fi
  die "can't talk to Docker. Is it running, and is your user in the docker group? (sudo usermod -aG docker \$USER, then log in again)"
fi
info "OK on ${PRETTY_NAME:-$OS_ID}"

# ---------- helpers for .env ----------
ENV=.env
get_env() { grep -E "^$1=" "$ENV" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
set_env() { # set_env KEY VALUE (adds or replaces)
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v v="$2" 'BEGIN{d=0} index($0, k"=")==1 {print k"="v; d=1; next} {print} END{if(!d) print k"="v}' "$ENV" >"$tmp"
  cat "$tmp" >"$ENV"; rm -f "$tmp"
}
port_free() { # check host listeners and published Docker ports (Docker may not show in host tools)
  if [ "$OS_ID" = macos ]; then
    # lsof can miss listeners belonging to other users, such as a local Postgres service.
    netstat -an -p tcp 2>/dev/null | awk '$NF == "LISTEN" {print $4}' | grep -Eq "[:.]$1\$" && return 1
  elif command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1\$" && return 1
  else
    lsof -nP -iTCP:"$1" -sTCP:LISTEN -t >/dev/null 2>&1 && return 1
  fi
  ! docker ps --format '{{.Ports}}' 2>/dev/null | tr ',' '\n' | grep -Eq "[:.]$1->"
}
free_port() { # free_port start
  local p=$1
  while ! port_free "$p"; do p=$((p + 1)); done
  echo "$p"
}

# ---------- 2. Settings (.env) ----------
bold "2/5 Settings"
if [ ! -f "$ENV" ]; then
  cp .env.example "$ENV"
  chmod 600 "$ENV"
  pw=$(openssl rand -hex 24)
  set_env POSTGRES_PASSWORD "$pw"
  set_env DATABASE_URL "postgres://$(get_env POSTGRES_USER):$pw@db:5432/$(get_env POSTGRES_DB)"
  set_env APP_ENCRYPTION_KEY "$(openssl rand -base64 32)"
  info "created .env with new secrets"
else
  info "keeping existing .env (secrets unchanged)"
  [ -n "$(get_env APP_ENCRYPTION_KEY)" ] || set_env APP_ENCRYPTION_KEY "$(openssl rand -base64 32)"
fi
# Shared secret for the internal Garmin bridge.
[ -n "$(get_env GARMIN_BRIDGE_SECRET)" ] || set_env GARMIN_BRIDGE_SECRET "$(openssl rand -hex 32)"

# Ports: keep what .env has if still ours, otherwise find free ones.
pick() { # pick KEY default service container-port
  local cur; cur=$(get_env "$1")
  if [ -n "$cur" ] && {
    docker compose port "$3" "$4" 2>/dev/null | grep -Eq ":$cur\$" || port_free "$cur"
  }; then echo "$cur"; else free_port "$2"; fi
}
HTTP_PORT=${HTTP_PORT:-$(pick HTTP_PORT 8090 web 80)}
set_env HTTP_PORT "$HTTP_PORT"
set_env HTTPS_PORT "$(pick HTTPS_PORT 8453 web 443)"
set_env DB_HOST_PORT "$(pick DB_HOST_PORT 5432 db 5432)"

# How the phone reaches the server.
TAILSCALE_BIN=$(command -v tailscale || true)
if [ -z "$TAILSCALE_BIN" ] && [ "$OS_ID" = macos ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
  TAILSCALE_BIN=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
TS_NAME=""
if [ -z "$DOMAIN" ] && [ "$USE_TS" != no ] && [ -n "$TAILSCALE_BIN" ]; then
  TS_NAME=$("$TAILSCALE_BIN" status --json 2>/dev/null | grep -m1 -o '"DNSName": *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/; s/\.$//' || true)
fi

if [ -n "$DOMAIN" ]; then
  MODE=domain
  set_env APP_DOMAIN "$DOMAIN"
  set_env BIND_ADDRESS 0.0.0.0
  set_env HTTP_PORT 80; set_env HTTPS_PORT 443; HTTP_PORT=80
  set_env APP_URL "https://$DOMAIN"
  set_env COOKIE_SECURE true
  info "public domain: https://$DOMAIN (point its DNS here and open ports 80 and 443)"
elif [ -n "$TS_NAME" ] && [ "$(ask "Use Tailscale ($TS_NAME) so your phone can reach it privately? (y/n)" y)" = y ]; then
  MODE=tailscale
  set_env APP_DOMAIN :80
  set_env BIND_ADDRESS 127.0.0.1
  set_env APP_URL "https://$TS_NAME:$TS_PORT"
  set_env COOKIE_SECURE true
  info "private over Tailscale: https://$TS_NAME:$TS_PORT"
else
  MODE=local
  set_env APP_DOMAIN :80
  set_env BIND_ADDRESS 127.0.0.1
  set_env APP_URL "http://127.0.0.1:$HTTP_PORT"
  set_env COOKIE_SECURE false
  info "local only: http://127.0.0.1:$HTTP_PORT (phones can't reach this; use Tailscale or --domain)"
fi

# Optional local AI with Ollama, running on this machine (not in Docker) so it can use the GPU.
# It listens only on Docker's bridge address, so the app can reach it but the LAN can't.
OLLAMA_BIND=172.17.0.1:11434
if [ "$OLLAMA" = 1 ] || [ -n "$(get_env OLLAMA_URL)" ]; then
  [ "$OS_ID" != macos ] || die "automatic Ollama setup requires Linux. Run the standard install without --with-ollama or OLLAMA_URL in .env, then configure Ollama for macOS separately."
  OLLAMA=1
  OLLAMA_BIN=$(mise which ollama 2>/dev/null || command -v ollama || true)
  [ -n "$OLLAMA_BIN" ] || die "Ollama isn't installed. Install it (mise use -g ollama, or https://ollama.com/download), then run this again."
  set_env OLLAMA_URL http://host.docker.internal:11434/v1
  OLLAMA_MODEL=${OLLAMA_MODEL_ARG:-$(get_env OLLAMA_MODEL)}
  OLLAMA_MODEL=${OLLAMA_MODEL:-qwen3:8b}
  set_env OLLAMA_MODEL "$OLLAMA_MODEL"
  if systemctl is-active --quiet ollama 2>/dev/null; then
    info "a system-wide Ollama service is running. Make it listen on $OLLAMA_BIND:"
    info "  sudo systemctl edit ollama   ->  [Service] Environment=OLLAMA_HOST=$OLLAMA_BIND"
  else
    unit="$HOME/.config/systemd/user/ollama.service"
    mkdir -p "$(dirname "$unit")"
    cat >"$unit" <<UNIT
[Unit]
Description=Ollama (local AI for open-coach)
After=network-online.target

[Service]
ExecStart=$OLLAMA_BIN serve
# Only reachable from Docker containers on this machine (docker0), not the LAN.
Environment=OLLAMA_HOST=$OLLAMA_BIND
Environment=OLLAMA_KEEP_ALIVE=30m
# The coach prompt (rules, your data, tools) is 4-8k tokens; Ollama's default context cuts it in half.
Environment=OLLAMA_CONTEXT_LENGTH=12288
Environment=OLLAMA_FLASH_ATTENTION=1
Environment=OLLAMA_KV_CACHE_TYPE=q8_0
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable --now ollama.service >/dev/null 2>&1 || die "couldn't start the Ollama service (systemctl --user status ollama)."
    loginctl enable-linger "$USER" >/dev/null 2>&1 || info "run 'sudo loginctl enable-linger $USER' so Ollama keeps running after you log out"
    info "Ollama runs as your user service (systemctl --user status ollama), on $OLLAMA_BIND"
  fi
fi

# ---------- 3. Start ----------
bold "3/5 Building and starting (first time takes a few minutes)"
# Download images first, with progress, so a long download doesn't look like a hang.
docker compose pull --ignore-buildable || die "couldn't download images; check the internet connection and run this again."
info "building the app..."
BUILD_LOG=$(mktemp)
if ! docker compose up -d --build >"$BUILD_LOG" 2>&1; then
  tail -40 "$BUILD_LOG" >&2
  die "build or start failed; full log: $BUILD_LOG"
fi
rm -f "$BUILD_LOG"
info "containers running"

# ---------- 4. Wait until healthy ----------
bold "4/5 Waiting for the app"
ok=0
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:$HTTP_PORT/api/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
if [ "$ok" != 1 ] && [ "$MODE" = domain ]; then
  curl -fsS "https://$DOMAIN/api/health" >/dev/null 2>&1 && ok=1
fi
[ "$ok" = 1 ] || { docker compose logs --tail 30 api >&2; die "the app did not become healthy; see the log above."; }
info "app is up"

if [ "$MODE" = tailscale ]; then
  if "$TAILSCALE_BIN" serve --bg --https="$TS_PORT" "http://127.0.0.1:$HTTP_PORT" >/dev/null 2>&1; then
    info "tailscale serve: https://$TS_NAME:$TS_PORT -> 127.0.0.1:$HTTP_PORT"
  else
    info "couldn't run tailscale serve as $USER. Run this once, then you're set:"
    info "  sudo \"$TAILSCALE_BIN\" serve --bg --https=$TS_PORT http://127.0.0.1:$HTTP_PORT"
    info "(Also check HTTPS certificates are on: Tailscale admin console -> DNS.)"
  fi
fi

if [ "$OLLAMA" = 1 ]; then
  for _ in $(seq 1 15); do curl -fsS "http://$OLLAMA_BIND/api/version" >/dev/null 2>&1 && break; sleep 1; done
  info "downloading the $OLLAMA_MODEL model if needed (several GB the first time)..."
  if OLLAMA_HOST=$OLLAMA_BIND "$OLLAMA_BIN" pull "$OLLAMA_MODEL"; then
    info "model ready"
  else
    info "couldn't download $OLLAMA_MODEL now. Try later: OLLAMA_HOST=$OLLAMA_BIND ollama pull $OLLAMA_MODEL"
  fi
  # The firewall must let Docker containers reach Ollama.
  if docker compose exec -T api node -e "fetch('http://host.docker.internal:11434/api/version').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then
    info "the app can reach Ollama"
  else
    info "the app can't reach Ollama yet; the firewall is probably blocking Docker. Run once:"
    info "  sudo ufw allow from 172.16.0.0/12 to $OLLAMA_BIND port 11434 proto tcp"
  fi
fi

# ---------- 5. Pair your phone ----------
bold "5/5 Pair your phone"
needs=$(curl -fsS "http://127.0.0.1:$HTTP_PORT/api/setup/status" 2>/dev/null || true)
if echo "$needs" | grep -q '"needsSetup":true'; then
  docker compose exec -T api node dist/cli.js pair
  [ "$MODE" = tailscale ] && info "Your phone needs the Tailscale app, signed in to the same tailnet."
  info "On iPhone: open the address, Add to Home Screen, open the app, then scan or paste the code."
else
  info "Already paired. New phone? Run: docker compose exec api node dist/cli.js pair"
fi
bold "Done. open-coach: $(get_env APP_URL)"
