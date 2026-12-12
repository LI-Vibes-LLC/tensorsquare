#!/usr/bin/env bash
# Opens the TensorBank admin GUI from this machine. Over the tailnet when TB_ADMIN_URL is set in ssh.env (install.sh
# --admin-url https://tensorbank.<tailnet>.ts.net); otherwise through an SSH tunnel to the VPS's loopback admin
# listener on 127.0.0.1:7411, kept open until you press Ctrl+C.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tb-common.sh
. "$here/tb-common.sh"

open_url() {
  if [ "$TB_OS" = macos ]; then open "$1"; elif command -v xdg-open >/dev/null; then xdg-open "$1" >/dev/null 2>&1 || true; else echo "Open $1"; fi
}

# Over the tailnet needs only the admin URL; the SSH settings are needed (and checked) only for the tunnel.
TB_ADMIN_URL=""
[ -f "$TB_SSH_ENV" ] && TB_ADMIN_URL=$(tb_env_value TB_ADMIN_URL)
if [ -n "${TB_ADMIN_URL:-}" ]; then
  case "$TB_ADMIN_URL" in
    https://*.ts.net | https://*.ts.net/) open_url "$TB_ADMIN_URL"; exit 0 ;;
    *) echo "TB_ADMIN_URL must be the https tailnet address (https://tensorbank.<tailnet>.ts.net)." >&2; exit 1 ;;
  esac
fi
tb_load_ssh
# The local side must stay 7411: the GUI accepts only its own loopback origin.
echo "Opening an SSH tunnel to the admin GUI; press Ctrl+C to close it."
ssh -p "$TB_SSH_PORT" "${TB_SSH_OPTS[@]}" -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:7411:127.0.0.1:7411 "$TB_SSH_TARGET" &
tunnel=$!
trap 'kill "$tunnel" 2>/dev/null || true' EXIT INT TERM
sleep 2
kill -0 "$tunnel" 2>/dev/null || { echo "The tunnel didn't start (is 7411 already in use here?)." >&2; exit 1; }
open_url "http://127.0.0.1:7411"
wait "$tunnel"
