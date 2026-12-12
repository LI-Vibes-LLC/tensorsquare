#!/usr/bin/env bash
# A Square's public address (spec F-30 step 4). Run as root:
#   public-url.sh set <handle> https://<host>   TS_PUBLIC_URL (its OAuth issuer, cookies and links) and its Bank's
#                                               TB_SQUARE_UI_URL become that origin; the earlier files are kept beside
#                                               them; the Square, worker and Bank restart; tensor-gateway reloads its
#                                               host map (SIGHUP)
#   public-url.sh revert <handle>               the files as they were before the last set, restarted the same way
#   public-url.sh show <handle>
# Changes nothing in Cloudflare or DNS. TS_UNIT_PREFIX (trials only).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
cmd="${1:-}"; handle="${2:-}"
[[ "$handle" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "usage: public-url.sh set <handle> https://<host> | revert <handle> | show <handle>" >&2; exit 64; }
prefix="${TS_UNIT_PREFIX:-tensorsquare}"
env_file=/srv/tensorsquare/config/$handle.env
bank_env=/srv/tensorsquare/config/bank/$handle.env
[ -f "$env_file" ] && [ -f "$bank_env" ] || { echo "no Square called $handle" >&2; exit 66; }
restart() {
  systemctl restart "$prefix@$handle.service" "$prefix-bank@$handle.service"
  # The worker only if it is meant to run (a closed cutover keeps it masked).
  [ "$(systemctl is-enabled "$prefix-worker@$handle.service" 2>/dev/null)" = masked ] || systemctl restart "$prefix-worker@$handle.service"
  systemctl kill -s HUP tensor-gateway.service 2>/dev/null || true
}
ORIGIN='https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+'
# The value in effect (the file's last line for it), shown only when it is a valid origin (with its suffix); anything
# else is named, never printed (QC-a1-rc-16).
shown() {
  local v; v=$( { grep "^$2=" "$1" || true; } | tail -n 1 | cut -d= -f2-)
  if [[ "$v" =~ ^$ORIGIN$3$ ]]; then printf '"%s"' "$v"; elif [ -z "$v" ]; then printf null; else printf '"(not a valid https origin)"'; fi
}
show() { echo "{\"handle\":\"$handle\",\"TS_PUBLIC_URL\":$(shown "$env_file" TS_PUBLIC_URL ''),\"TB_SQUARE_UI_URL\":$(shown "$bank_env" TB_SQUARE_UI_URL /bank)}"; }
case "$cmd" in
  set)
    url="${3:-}"
    [[ "$url" =~ ^$ORIGIN$ ]] || { echo "the address must be an https origin (no path, port or trailing slash)" >&2; exit 64; }
    for f in "$env_file" "$bank_env"; do cp -p "$f" "$f.before-public-url"; done
    sed -i "s#^TS_PUBLIC_URL=.*#TS_PUBLIC_URL=$url#" "$env_file"
    if grep -q '^TB_SQUARE_UI_URL=' "$bank_env"; then sed -i "s#^TB_SQUARE_UI_URL=.*#TB_SQUARE_UI_URL=$url/bank#" "$bank_env"; else echo "TB_SQUARE_UI_URL=$url/bank" >> "$bank_env"; fi
    restart
    show
    ;;
  revert)
    [ -f "$env_file.before-public-url" ] && [ -f "$bank_env.before-public-url" ] || { echo "nothing to revert" >&2; exit 1; }
    cp -p "$env_file.before-public-url" "$env_file"; cp -p "$bank_env.before-public-url" "$bank_env"
    restart
    show
    ;;
  show) show ;;
  *) echo "usage: public-url.sh set <handle> https://<host> | revert <handle> | show <handle>" >&2; exit 64 ;;
esac
