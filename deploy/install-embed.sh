#!/usr/bin/env bash
# Installs (or updates) the host's shared embedder, tensor-embed, on 127.0.0.1:7401. Run as root. The first
# time it fetches the model (nomic-embed-text v1.5, q8, from the Hugging Face hub) into its own state directory, as its
# own user. Then each Square's Bank uses it when its config says TB_EMBED_URL (install.sh sets that once this exists).
# Touches only its own unit; never TensorBank's, the firewall, SSH, Docker or cloudflared.
set -euo pipefail
# QC-j1-r12-o10: no NODE_* setting from the caller reaches node here (NODE_OPTIONS would load other code).
for v in $(env | sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
SRC=/srv/tensorsquare/src
[ -f "$SRC/apps/embed/dist/main.js" ] || { echo "build first (pnpm build)" >&2; exit 1; }
if ss -ltnH 'sport = :7401' | grep -q . && ! systemctl is-active --quiet tensor-embed.service tensor-embed.socket; then
  echo "127.0.0.1:7401 is taken by something else" >&2
  exit 1
fi
install -m 0644 -o root -g root "$SRC/deploy/systemd/tensor-embed.service" /etc/systemd/system/tensor-embed.service
install -m 0644 -o root -g root "$SRC/deploy/systemd/tensor-embed.socket" /etc/systemd/system/tensor-embed.socket
systemctl daemon-reload
# The model, once: fetched as the service's own user into its state directory (the service itself never downloads).
# Until a fetch completed (QC36-5: --fetch writes the marker only once the model has loaded whole).
if [ ! -e /var/lib/private/tensor-embed/models/.ready-nomic-ai_nomic-embed-text-v1.5 ]; then
  systemd-run --quiet --collect --wait --pipe --unit="tensor-embed-fetch-$$" \
    --property=DynamicUser=yes --property=User=tensor-embed --property=SupplementaryGroups=tensorsquare \
    --property=StateDirectory=tensor-embed --property=StateDirectoryMode=0700 \
    --setenv=TE_MODELS_DIR=/var/lib/tensor-embed/models --setenv=HOME=/var/lib/tensor-embed \
    /srv/tensorsquare/toolchain/node/bin/node "$SRC/apps/embed/dist/main.js" --fetch
fi
systemctl enable tensor-embed.socket tensor-embed.service >/dev/null
systemctl start tensor-embed.socket
systemctl restart tensor-embed.service
for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:7401/info >/dev/null 2>&1 && break; sleep 1; done
systemctl is-active tensor-embed.socket tensor-embed.service
curl -fsS http://127.0.0.1:7401/info; echo
