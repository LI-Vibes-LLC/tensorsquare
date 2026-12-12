#!/usr/bin/env bash
# Installs (or updates) the host's gateway, tensor-gateway, on 127.0.0.1:7400: a socket systemd holds
# (tensor-gateway.socket, QC35-1) and the process that serves it. Run as root. It serves no one until a tunnel points at
# it and a Square has a public https address (TS_PUBLIC_URL in its config). Touches only its own units; never
# TensorBank's, the firewall, SSH, Docker or cloudflared.
set -euo pipefail
SRC=/srv/tensorsquare/src
[ -f "$SRC/apps/gateway/dist/main.js" ] || { echo "build first (pnpm build)" >&2; exit 1; }
if ss -ltnH 'sport = :7400' | grep -q . && ! systemctl is-active --quiet tensor-gateway.service tensor-gateway.socket; then
  echo "127.0.0.1:7400 is taken by something else" >&2
  exit 1
fi
install -m 0644 -o root -g root "$SRC/deploy/systemd/tensor-gateway.service" /etc/systemd/system/tensor-gateway.service
install -m 0644 -o root -g root "$SRC/deploy/systemd/tensor-gateway.socket" /etc/systemd/system/tensor-gateway.socket
systemctl daemon-reload
systemctl enable tensor-gateway.socket tensor-gateway.service >/dev/null
# A gateway still binding its port itself (installed before the socket) lets go of it first.
if systemctl is-active --quiet tensor-gateway.service && ! systemctl is-active --quiet tensor-gateway.socket; then systemctl stop tensor-gateway.service; fi
systemctl start tensor-gateway.socket
systemctl restart tensor-gateway.service
sleep 2
systemctl is-active tensor-gateway.socket tensor-gateway.service
curl -fsS http://127.0.0.1:7400/__gateway/healthz; echo
