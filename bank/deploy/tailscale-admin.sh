#!/usr/bin/env bash
# Serves the admin GUI on this machine's tailnet name over HTTPS (tailscale serve -> the admin listener, 127.0.0.1:7411
# unless TB_ADMIN_HOST / TB_ADMIN_PORT say otherwise).
# Run as root once the machine is signed in to the tailnet. Idempotent; touches only:
#  - tailscale serve's config (https:443 on the tailnet name);
#  - one UFW rule: tcp 443 in on tailscale0 (no other interface; DNS, Docker and other rules untouched);
#  - TB_ADMIN_TAILNET_HOST in /srv/tensorbank/config/tensorbank.env, then a restart of tensorbank.service.
# --off undoes all three.
set -euo pipefail
ENV=/srv/tensorbank/config/tensorbank.env
RULE=(allow in on tailscale0 to any port 443 proto tcp comment 'TensorBank admin over Tailscale')

if [ "${1:-}" = "--off" ]; then
  tailscale serve --https=443 off 2>/dev/null || true
  ufw delete "${RULE[@]}" >/dev/null 2>&1 || true
  sed -i '/^TB_ADMIN_TAILNET_HOST=/d' "$ENV"
  systemctl restart tensorbank.service
  echo "Admin over Tailscale is off."
  exit 0
fi

# The admin listener the service uses (TB_ADMIN_HOST / TB_ADMIN_PORT in the env file, else 127.0.0.1:7411). Only an
# IPv4 loopback address is served: localhost could resolve to ::1 while serve dials 127.0.0.1.
# A value as systemd's EnvironmentFile reads it: the last assignment, surrounding whitespace trimmed, one pair of
# matching outer quotes removed.
env_value() {
  sed -n "s/^[[:space:]]*$1[[:space:]]*=//p" "$ENV" | tail -1 | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e "s/^\"\(.*\)\"\$/\1/" -e "s/^'\(.*\)'\$/\1/"
}
admin_host=$(env_value TB_ADMIN_HOST)
admin_port=$(env_value TB_ADMIN_PORT)
admin_host=${admin_host:-127.0.0.1}
admin_port=${admin_port:-7411}
if ! [[ "$admin_host" =~ ^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || ! [[ "$admin_port" =~ ^[0-9]{1,5}$ ]] || [ "$admin_port" -lt 1 ] || [ "$admin_port" -gt 65535 ]; then
  # Names the settings, never their values (QC-a1-rc-16).
  echo "TB_ADMIN_HOST and TB_ADMIN_PORT in $ENV must be an IPv4 loopback address and a port 1-65535 to serve the admin GUI on the tailnet." >&2
  exit 1
fi
if ! ss -Hltn "sport = :$admin_port" | grep -q "$admin_host:$admin_port"; then
  echo "Nothing is listening on $admin_host:$admin_port; is tensorbank.service running with this configuration?" >&2
  exit 1
fi

state=$(tailscale status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("BackendState",""))')
if [ "$state" != "Running" ]; then
  echo "Tailscale isn't signed in (state: ${state:-unknown}). Approve the machine first." >&2
  exit 1
fi
host=$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
case "$host" in
  *.ts.net) ;;
  *) echo "Unexpected tailnet name: $host" >&2; exit 1 ;;
esac

# HTTPS on the tailnet name needs MagicDNS and HTTPS certificates enabled for the tailnet (admin console, DNS page);
# tailscale serve says so and exits non-zero if they aren't.
tailscale serve --bg --https=443 "http://$admin_host:$admin_port"
ufw "${RULE[@]}" >/dev/null

if grep -q '^TB_ADMIN_TAILNET_HOST=' "$ENV"; then
  sed -i "s/^TB_ADMIN_TAILNET_HOST=.*/TB_ADMIN_TAILNET_HOST=$host/" "$ENV"
else
  echo "TB_ADMIN_TAILNET_HOST=$host" >> "$ENV"
fi
systemctl restart tensorbank.service
echo "Admin GUI: https://$host (tailnet devices only)."
