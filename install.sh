#!/bin/sh
# pi-piper installer for macOS and Linux (container-based).
#
#   curl -fsSL https://raw.githubusercontent.com/seanmgoodell/pi-piper/main/install.sh | sh
#
# Optional environment overrides:
#   PI_PIPER_WORKSPACE  local folder to bind-mount at /workspace (prompts if unset)
#   PI_PIPER_PORT       local loopback port (default: 4747)
#   PI_PIPER_IMAGE      container image (default: ghcr.io/seanmgoodell/pi-piper:latest)
#   PI_PIPER_NO_OPEN    set to 1 to skip opening the browser
set -eu

DEFAULT_IMAGE="ghcr.io/seanmgoodell/pi-piper:latest"
DEFAULT_PORT="4747"
CONTAINER="${PI_PIPER_CONTAINER:-pi-piper}"
VOLUME="${PI_PIPER_VOLUME:-pi-piper-home}"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/pi-piper"
CONFIG_FILE="$CONFIG_DIR/config"
BIN_DIR="$HOME/.local/bin"
HELPER="$BIN_DIR/pi-piper"

say() { printf '%s\n' "$*"; }
warn() { printf 'pi-piper: %s\n' "$*" >&2; }
die() { printf 'pi-piper: %s\n' "$*" >&2; exit 1; }

OS="$(uname -s)"
case "$OS" in
  Darwin|Linux) ;;
  *) die "unsupported OS: $OS (use install.ps1 on Windows)" ;;
esac

# ---- 1. Find a working container runtime ----
detect_runtime() {
  if [ -n "${PI_PIPER_RUNTIME:-}" ]; then
    command -v "$PI_PIPER_RUNTIME" >/dev/null 2>&1 || die "PI_PIPER_RUNTIME=$PI_PIPER_RUNTIME not found in PATH"
    "$PI_PIPER_RUNTIME" info >/dev/null 2>&1 || die "$PI_PIPER_RUNTIME is not running. Start it and re-run this installer."
    printf '%s' "$PI_PIPER_RUNTIME"
    return 0
  fi
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    # Fedora's podman-docker shim wraps podman as `docker`; prefer podman directly when present
    if docker --version 2>/dev/null | grep -qi podman && command -v podman >/dev/null 2>&1; then
      printf 'podman'
    else
      printf 'docker'
    fi
    return 0
  fi
  if command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
    printf 'podman'
    return 0
  fi
  printf ''
}

RT="$(detect_runtime)"
if [ -z "$RT" ]; then
  FOUND=""
  command -v docker >/dev/null 2>&1 && FOUND="docker"
  if command -v podman >/dev/null 2>&1; then
    FOUND="${FOUND:+${FOUND} and }podman"
  fi
  if [ -n "$FOUND" ]; then
    die "$FOUND installed, but not running. Start $FOUND and re-run this installer."
  fi
  warn "Docker or Podman is required to run pi-piper in a container."
  if [ "$OS" = "Darwin" ]; then
    warn "Install OrbStack (https://orbstack.dev) or Docker Desktop (https://www.docker.com/products/docker-desktop/), then re-run this installer."
  else
    warn "Install Docker Engine (https://docs.docker.com/engine/install/) or Podman, then re-run this installer."
  fi
  exit 1
fi

# ---- 2. Load previous config (if updating / re-running) ----
SAVED_IMAGE=""
SAVED_PORT=""
SAVED_WORKSPACE=""
if [ -f "$CONFIG_FILE" ]; then
  # shellcheck disable=SC1090
  . "$CONFIG_FILE" || true
  SAVED_IMAGE="${IMAGE:-}"
  SAVED_PORT="${PORT:-}"
  SAVED_WORKSPACE="${WORKSPACE:-}"
fi

IMAGE="${PI_PIPER_IMAGE:-${SAVED_IMAGE:-$DEFAULT_IMAGE}}"
PORT="${PI_PIPER_PORT:-${SAVED_PORT:-$DEFAULT_PORT}}"

case "$PORT" in
  ''|*[!0-9]*) die "invalid port: $PORT" ;;
esac

# ---- 3. Choose the local workspace folder to bind-mount ----
expand_path() {
  case "$1" in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${1#"~/"}" ;;
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$(pwd)" "$1" ;;
  esac
}

DEFAULT_WS="${SAVED_WORKSPACE:-$HOME/projects}"
if [ -n "${PI_PIPER_WORKSPACE:-}" ]; then
  WORKSPACE="$PI_PIPER_WORKSPACE"
elif [ -r /dev/tty ] && [ -w /dev/tty ]; then
  printf 'Local folder to mount as /workspace [%s]: ' "$DEFAULT_WS" >/dev/tty
  IFS= read -r REPLY </dev/tty || REPLY=""
  WORKSPACE="${REPLY:-$DEFAULT_WS}"
else
  WORKSPACE="$DEFAULT_WS"
fi

WORKSPACE="$(expand_path "$WORKSPACE")"
mkdir -p "$WORKSPACE"
WORKSPACE="$(cd "$WORKSPACE" && pwd)"

# ---- 4. Save configuration ----
sq() { printf "%s" "$1" | sed "s/'/'\\\\''/g"; }
mkdir -p "$CONFIG_DIR"
cat > "$CONFIG_FILE" <<EOF
IMAGE='$(sq "$IMAGE")'
PORT='$(sq "$PORT")'
WORKSPACE='$(sq "$WORKSPACE")'
CONTAINER='$(sq "$CONTAINER")'
VOLUME='$(sq "$VOLUME")'
RUNTIME='$(sq "$RT")'
EOF

# ---- 5. Install the `pi-piper` CLI helper ----
mkdir -p "$BIN_DIR"
cat > "$HELPER" <<'HELPER_EOF'
#!/bin/sh
set -eu

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

CONFIG_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/pi-piper/config"
[ -f "$CONFIG_FILE" ] || { printf 'pi-piper: not configured; re-run install.sh\n' >&2; exit 1; }
# shellcheck disable=SC1090
. "$CONFIG_FILE"

OS="$(uname -s)"
if [ -n "${RUNTIME:-}" ] && command -v "$RUNTIME" >/dev/null 2>&1; then
  RT="$RUNTIME"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RT="docker"
elif command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
  RT="podman"
elif command -v docker >/dev/null 2>&1; then
  RT="docker"
elif command -v podman >/dev/null 2>&1; then
  RT="podman"
else
  printf 'pi-piper: neither docker nor podman found in PATH\n' >&2
  exit 1
fi

URL="http://127.0.0.1:${PORT}"

open_url() {
  [ "${PI_PIPER_NO_OPEN:-0}" = "1" ] && return 0
  if [ "$OS" = "Darwin" ]; then
    open "$URL" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    nohup xdg-open "$URL" >/dev/null 2>&1 </dev/null &
    sleep 0.2
  fi
}

wait_healthy() {
  i=0
  while [ "$i" -lt 30 ]; do
    if "$RT" exec "$CONTAINER" curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  return 1
}

run_container() {
  "$RT" rm -f "$CONTAINER" >/dev/null 2>&1 || true
  WS_MOUNT="${WORKSPACE}:/workspace"
  if [ "$OS" = "Linux" ] && [ "$WORKSPACE" != "$HOME" ] && [ "$WORKSPACE" != "/" ] \
     && command -v getenforce >/dev/null 2>&1 && [ "$(getenforce 2>/dev/null)" = "Enforcing" ]; then
    WS_MOUNT="${WORKSPACE}:/workspace:z"
  fi
  if [ "$RT" = "podman" ] && [ "$OS" = "Linux" ]; then
    "$RT" run -d \
      --name "$CONTAINER" \
      --restart unless-stopped \
      --userns=keep-id:uid=1000,gid=1000 \
      -p "127.0.0.1:${PORT}:${PORT}" \
      -e "PI_GUI_PORT=${PORT}" \
      -e "PI_GUI_NOTIFY=0" \
      -v "${VOLUME}:/home/pi" \
      -v "$WS_MOUNT" \
      "$IMAGE" >/dev/null
  else
    EXTRA_HOST=""
    [ "$OS" = "Linux" ] && [ "$RT" = "docker" ] && EXTRA_HOST="--add-host=host.docker.internal:host-gateway"
    # shellcheck disable=SC2086
    "$RT" run -d \
      --name "$CONTAINER" \
      --restart unless-stopped \
      $EXTRA_HOST \
      -p "127.0.0.1:${PORT}:${PORT}" \
      -e "PI_GUI_PORT=${PORT}" \
      -e "PI_GUI_NOTIFY=0" \
      -v "${VOLUME}:/home/pi" \
      -v "$WS_MOUNT" \
      "$IMAGE" >/dev/null
  fi
}

ensure_running() {
  if ! "$RT" info >/dev/null 2>&1; then
    printf 'pi-piper: %s is not running. Start %s first.\n' "$RT" "$RT" >&2
    exit 1
  fi
  if "$RT" inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx 'true'; then
    return 0
  fi
  if "$RT" inspect "$CONTAINER" >/dev/null 2>&1; then
    "$RT" start "$CONTAINER" >/dev/null
  else
    run_container
  fi
  wait_healthy || printf 'pi-piper: container started, still warming up at %s\n' "$URL" >&2
}

expand_path() {
  case "$1" in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${1#"~/"}" ;;
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$(pwd)" "$1" ;;
  esac
}

cmd="${1:-start}"
case "$cmd" in
  start)
    ensure_running
    printf 'pi-piper is running at %s (workspace: %s)\n' "$URL" "$WORKSPACE"
    open_url
    ;;
  open)
    ensure_running
    open_url
    ;;
  stop)
    "$RT" stop "$CONTAINER" >/dev/null 2>&1 || true
    printf 'pi-piper stopped.\n'
    ;;
  restart)
    "$RT" restart "$CONTAINER" >/dev/null 2>&1 || run_container
    wait_healthy || true
    printf 'pi-piper restarted at %s\n' "$URL"
    ;;
  update)
    printf 'Pulling %s...\n' "$IMAGE"
    "$RT" pull "$IMAGE"
    run_container
    wait_healthy || true
    printf 'Updating installed pi extensions and model catalogs...\n'
    "$RT" exec "$CONTAINER" pi update --extensions >/dev/null 2>&1 || true
    "$RT" exec "$CONTAINER" pi update --models >/dev/null 2>&1 || true
    "$RT" restart "$CONTAINER" >/dev/null 2>&1 || true
    wait_healthy || true
    printf 'pi-piper updated and running at %s\n' "$URL"
    ;;
  login)
    ensure_running
    printf 'Starting pi inside the container — type /login to authenticate, then /quit.\n'
    exec "$RT" exec -it "$CONTAINER" pi
    ;;
  workspace)
    if [ $# -lt 2 ]; then
      printf '%s\n' "$WORKSPACE"
      exit 0
    fi
    NEW_WS="$(expand_path "$2")"
    mkdir -p "$NEW_WS"
    NEW_WS="$(cd "$NEW_WS" && pwd)"
    WORKSPACE="$NEW_WS"
    sq() { printf "%s" "$1" | sed "s/'/'\\\\''/g"; }
    cat > "$CONFIG_FILE" <<EOF
IMAGE='$(sq "$IMAGE")'
PORT='$(sq "$PORT")'
WORKSPACE='$(sq "$WORKSPACE")'
CONTAINER='$(sq "$CONTAINER")'
VOLUME='$(sq "$VOLUME")'
RUNTIME='$(sq "$RT")'
EOF
    run_container
    wait_healthy || true
    printf 'Workspace updated to %s — pi-piper running at %s\n' "$WORKSPACE" "$URL"
    ;;
  logs)
    exec "$RT" logs -f "$CONTAINER"
    ;;
  status)
    "$RT" ps -a --filter "name=^${CONTAINER}$"
    printf 'URL:       %s\nWorkspace: %s\nImage:     %s\n' "$URL" "$WORKSPACE" "$IMAGE"
    ;;
  uninstall)
    "$RT" rm -f "$CONTAINER" >/dev/null 2>&1 || true
    rm -rf "$HOME/Applications/pi-piper.app" \
           "$HOME/.local/share/applications/pi-piper.desktop" \
           "$HOME/.local/share/icons/hicolor/scalable/apps/pi-piper.svg" \
           "$CONFIG_FILE" \
           "$0"
    printf 'pi-piper uninstalled.\n'
    printf 'Your local workspace (%s) and login volume (%s) were kept.\n' "$WORKSPACE" "$VOLUME"
    printf 'To delete the login volume too, run: %s volume rm %s\n' "$RT" "$VOLUME"
    ;;
  *)
    cat <<USAGE
Usage: pi-piper <command>

Commands:
  start              Start pi-piper (if stopped) and open in browser
  stop               Stop pi-piper (sessions resume on next start)
  restart            Restart the pi-piper container
  update             Pull the latest image and restart
  login              Sign in to a model provider inside the container (/login)
  workspace [path]   Show or change the mounted local folder
  logs               Follow container logs
  status             Show container status and configuration
  open               Open $URL in the default browser
  uninstall          Remove container, shortcuts, and CLI helper
USAGE
    exit 1
    ;;
esac
HELPER_EOF
chmod +x "$HELPER"

# ---- 6. Create desktop launcher ----
if [ "$OS" = "Darwin" ]; then
  APP_DIR="$HOME/Applications/pi-piper.app"
  mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
  cat > "$APP_DIR/Contents/Info.plist" <<'PLIST_EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>pi-piper</string>
  <key>CFBundleDisplayName</key><string>pi-piper</string>
  <key>CFBundleIdentifier</key><string>io.github.seanmgoodell.pi-piper</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleExecutable</key><string>pi-piper</string>
  <key>CFBundleIconFile</key><string>pi-piper</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST_EOF
  curl -fsSL "https://raw.githubusercontent.com/seanmgoodell/pi-piper/main/assets/pi-piper.icns" \
    -o "$APP_DIR/Contents/Resources/pi-piper.icns" >/dev/null 2>&1 || true
  cat > "$APP_DIR/Contents/MacOS/pi-piper" <<APP_EOF
#!/bin/sh
export PATH="/opt/homebrew/bin:/usr/local/bin:\$HOME/.orbstack/bin:\$HOME/.local/bin:/usr/bin:/bin"
exec "$HELPER" start
APP_EOF
  chmod +x "$APP_DIR/Contents/MacOS/pi-piper"
  touch "$APP_DIR"
  LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  [ -x "$LSREG" ] && "$LSREG" -f "$APP_DIR" >/dev/null 2>&1 || true
else
  ICON_DIR="$HOME/.local/share/icons/hicolor/scalable/apps"
  APP_DIR="$HOME/.local/share/applications"
  mkdir -p "$ICON_DIR" "$APP_DIR"
  cat > "$ICON_DIR/pi-piper.svg" <<'SVG_EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0c0e14"/>
  <rect x="10" y="15" width="44" height="9" rx="2" fill="#38d9c0"/>
  <rect x="14" y="15" width="10" height="42" fill="#38d9c0"/>
  <rect x="42" y="15" width="10" height="42" fill="#38d9c0"/>
</svg>
SVG_EOF
  cat > "$APP_DIR/pi-piper.desktop" <<DESKTOP_EOF
[Desktop Entry]
Type=Application
Name=pi-piper
Comment=Local web GUI for the pi coding agent
Exec=$HELPER start
Icon=$ICON_DIR/pi-piper.svg
Terminal=false
StartupNotify=false
Categories=Development;Utility;
DESKTOP_EOF
  chmod +x "$APP_DIR/pi-piper.desktop"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
  command -v kbuildsycoca6 >/dev/null 2>&1 && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
  command -v kbuildsycoca5 >/dev/null 2>&1 && kbuildsycoca5 --noincremental >/dev/null 2>&1 || true
fi

# ---- 7. Pull image and start container ----
say "Setting up pi-piper (workspace: $WORKSPACE -> /workspace)..."
PI_PIPER_NO_OPEN=1 "$HELPER" update

# ---- 8. First-run login check ----
if ! "$RT" exec "$CONTAINER" test -f /home/pi/.pi/agent/auth.json >/dev/null 2>&1; then
  say ""
  say "First-time setup: pi needs a model provider login (stored in volume '$VOLUME')."
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    printf "Sign in now with 'pi' (/login)? [Y/n]: " >/dev/tty
    IFS= read -r REPLY </dev/tty || REPLY="n"
    case "${REPLY:-Y}" in
      [Yy]|[Yy][Ee][Ss]|'')
        say "Type /login to configure your provider, then /quit when done."
        "$RT" exec -it "$CONTAINER" pi </dev/tty >/dev/tty 2>&1 || true
        ;;
      *)
        say "You can sign in later with: $HELPER login"
        ;;
    esac
  else
    say "Run '$HELPER login' (or '$RT exec -it $CONTAINER pi') and type /login."
  fi
fi

# ---- 9. Ensure ~/.local/bin is on PATH in shell rc files ----
UPDATED_RC=""
ensure_path_in_rc() {
  rc="$1"
  [ -n "$rc" ] || return 0
  # ignore commented-out lines (e.g. Oh My Zsh's default `# export PATH=.../.local/bin...`)
  if [ -f "$rc" ] && grep -Eq '^[[:space:]]*[^#]*\.local/bin' "$rc" 2>/dev/null; then
    return 0
  fi
  printf '\n# Added by pi-piper installer\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc"
  UPDATED_RC="${UPDATED_RC:+${UPDATED_RC}, }${rc}"
}
ensure_path_in_fish() {
  fish_cfg="$HOME/.config/fish/config.fish"
  if command -v fish >/dev/null 2>&1; then
    fish -c 'fish_add_path -U "$HOME/.local/bin"' >/dev/null 2>&1 || true
  fi
  mkdir -p "$HOME/.config/fish"
  if [ -f "$fish_cfg" ] && grep -Eq '^[[:space:]]*[^#]*\.local/bin' "$fish_cfg" 2>/dev/null; then
    return 0
  fi
  printf '\n# Added by pi-piper installer\nfish_add_path "$HOME/.local/bin"\n' >> "$fish_cfg"
  UPDATED_RC="${UPDATED_RC:+${UPDATED_RC}, }${fish_cfg}"
}
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    case "${SHELL:-}" in
      */fish) ensure_path_in_fish ;;
      */zsh)  ensure_path_in_rc "$HOME/.zshrc" ;;
      */bash) ensure_path_in_rc "$HOME/.bashrc" ;;
      *)      ensure_path_in_rc "$HOME/.profile" ;;
    esac
    [ -f "$HOME/.zshrc" ] && ensure_path_in_rc "$HOME/.zshrc"
    [ -f "$HOME/.bashrc" ] && ensure_path_in_rc "$HOME/.bashrc"
    if [ -d "$HOME/.config/fish" ] || command -v fish >/dev/null 2>&1; then
      ensure_path_in_fish
    fi
    ;;
esac

# ---- 10. Open browser and print summary ----
if [ "${PI_PIPER_NO_OPEN:-0}" != "1" ]; then
  "$HELPER" open
fi

say ""
say "pi-piper is ready at http://127.0.0.1:${PORT}"
say "  Workspace: $WORKSPACE"
if [ "$OS" = "Darwin" ]; then
  say "  App:       ~/Applications/pi-piper.app"
else
  say "  Launcher:  ~/.local/share/applications/pi-piper.desktop"
fi
say "  CLI:       $HELPER (start | stop | update | login | workspace | logs)"
if [ -n "$UPDATED_RC" ]; then
  say "  PATH:      added ~/.local/bin to $UPDATED_RC (open a new shell or run 'source ${UPDATED_RC%%,*}' to use 'pi-piper')"
fi
