#!/usr/bin/env bash
# Installs (or updates) the host's Commons, tensor-commons (B13), on 127.0.0.1:7402: a socket systemd holds
# (tensor-commons.socket, QC35-1) and the process that serves it. Run as root. Squares list themselves in it once
# install.sh gives them TS_COMMONS_URL (and their owners choose Discoverable). Touches only its own units; never
# TensorBank's, the firewall, SSH, Docker or cloudflared.
set -euo pipefail
SRC=/srv/tensorsquare/src
[ -f "$SRC/apps/commons/dist/main.js" ] || { echo "build first (pnpm build)" >&2; exit 1; }
if ss -ltnH 'sport = :7402' | grep -q . && ! systemctl is-active --quiet tensor-commons.service tensor-commons.socket; then
  echo "127.0.0.1:7402 is taken by something else" >&2
  exit 1
fi
install -m 0644 -o root -g root "$SRC/deploy/systemd/tensor-commons.service" /etc/systemd/system/tensor-commons.service
install -m 0644 -o root -g root "$SRC/deploy/systemd/tensor-commons.socket" /etc/systemd/system/tensor-commons.socket
systemctl daemon-reload
systemctl enable tensor-commons.socket tensor-commons.service >/dev/null
# A commons still binding its port itself (installed before the socket) lets go of it first.
if systemctl is-active --quiet tensor-commons.service && ! systemctl is-active --quiet tensor-commons.socket; then systemctl stop tensor-commons.service; fi
systemctl start tensor-commons.socket
systemctl restart tensor-commons.service
sleep 2
systemctl is-active tensor-commons.socket tensor-commons.service
curl -fsS http://127.0.0.1:7402/healthz; echo
