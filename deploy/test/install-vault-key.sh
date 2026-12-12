#!/usr/bin/env bash
# deploy/install.sh's key-loss check (end-to-end QC round 2: M2-9): a vault key is never made anew over a database that
# holds secrets sealed under the old one, a feed's website-update token included (it is sealed under the vault key and
# stored in settings). Runs install.sh's own sealed_count and the exact check line from it, on a scratch database.
# Needs the Square's node and better-sqlite3 (TS=/srv/tensorsquare, SRC=a built checkout).
#   SRC=/srv/tensorsquare/work/<name> bash deploy/test/install-vault-key.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${SRC:-$(cd "$HERE/../.." && pwd)}"
TS="${TS:-/srv/tensorsquare}"
INSTALL="${INSTALL_SH:-$SRC/deploy/install.sh}"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
state=$tmp
(cd "$SRC/apps/square-server" && "$TS/toolchain/node/bin/node" -e '
const D = require("better-sqlite3");
const d = new D(process.argv[1]);
d.exec("CREATE TABLE vault_secrets (id TEXT); CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL)");
d.prepare("INSERT INTO settings VALUES (?, ?, ?)").run("feed_dispatch_token:fed_x", "{\"sealed\":\"x\"}", "x");
d.close();' "$state/square.db") || { echo "could not make the scratch database"; exit 2; }
eval "$(sed -n '/^sealed_count() {/,/|| echo unknown$/p' "$INSTALL"; echo '}')"
line=$(grep -m1 'held=$(sealed_count "$state/square.db"' "$INSTALL") || { echo "the vault-key check line wasn't found"; exit 2; }
eval "$line"
if [ "$held" != 0 ]; then echo "PASS M2-9: a feed token alone counts as a sealed secret ($held)"; else echo "FAIL M2-9: a database holding only a feed token counts as holding no secret: a new vault key would be made"; exit 1; fi
