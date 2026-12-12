#!/usr/bin/env bash
# Install or update TensorBank's config, CLI wrapper and systemd units.
# Run as root after building. Touches only tensorbank-* units and /srv/tensorbank.
set -euo pipefail
TB=/srv/tensorbank
SRC=$TB/src/deploy

install -d -o root -g tensorbank -m 0750 "$TB/config"
if [ ! -f "$TB/config/tensorbank.env" ]; then
  install -o root -g tensorbank -m 0640 "$SRC/tensorbank.env.example" "$TB/config/tensorbank.env"
fi
# The example's address is no one's (QC-b1-15): nothing is installed until the configuration names this server.
if grep -q '^TB_PUBLIC_URL=https://bank\.example\.com$' "$TB/config/tensorbank.env"; then
  echo "Set TB_PUBLIC_URL in $TB/config/tensorbank.env to this server's public https address, then run this again." >&2
  exit 1
fi
install -d -o root -g root -m 0755 "$TB/bin"
install -o root -g root -m 0755 "$SRC/bin/tensorbank" "$TB/bin/tensorbank"
install -o root -g root -m 0644 "$SRC/systemd/tensorbank.service" /etc/systemd/system/tensorbank.service
install -o root -g root -m 0644 "$SRC/systemd/tensorbank-backup.service" /etc/systemd/system/tensorbank-backup.service
install -o root -g root -m 0644 "$SRC/systemd/tensorbank-backup.timer" /etc/systemd/system/tensorbank-backup.timer
# Local embedding model and encrypted backups live beside the data (owned by the service user).
install -d -o tensorbank -g tensorbank -m 0750 "$TB/models" "$TB/backups"
install -d -o tensorbank -g tensorbank -m 0700 "$TB/secrets"
# The backup key belongs to root; only the backup job receives it (systemd LoadCredential).
# Created once; never printed.
if [ ! -s "$TB/secrets/backup.key" ]; then
  (umask 077; head -c 32 /dev/urandom | base64 > "$TB/secrets/backup.key")
fi
chown root:root "$TB/secrets/backup.key"
chmod 0400 "$TB/secrets/backup.key"
# The key that seals connector credentials (Google) in the database: readable by the service,
# not writable by it, kept out of the data folder and its backups. Created once; never printed.
if [ ! -s "$TB/config/connectors.key" ]; then
  (umask 077; head -c 32 /dev/urandom | base64 > "$TB/config/connectors.key")
fi
chown root:tensorbank "$TB/config/connectors.key"
chmod 0440 "$TB/config/connectors.key"
# No tunnel ships with TensorBank (QC-a1-20): put the public address behind your own HTTPS proxy or tunnel.
systemctl daemon-reload

systemctl enable --quiet tensorbank.service
systemctl restart tensorbank.service
systemctl enable --quiet --now tensorbank-backup.timer

systemctl --no-pager --lines=0 status tensorbank.service | head -n 5
