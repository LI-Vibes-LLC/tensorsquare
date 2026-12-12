#!/usr/bin/env bash
# Install Node 24 LTS, pnpm and Go into /srv/tensorbank/toolchain.
# Official downloads only, checksum-verified. No apt packages, nothing outside the toolchain dir.
# Run as the tensorbank user. Re-running upgrades to the latest patch releases.
set -euo pipefail
T=/srv/tensorbank/toolchain
mkdir -p "$T/dl"
cd "$T"

# Node.js 24 LTS
NODE_BASE=https://nodejs.org/dist/latest-v24.x
NODE_SUMS=$(curl -fsSL "$NODE_BASE/SHASUMS256.txt")
NODE_FILE=$(awk '/linux-x64\.tar\.xz$/ {print $2}' <<<"$NODE_SUMS")
curl -fsSLo "dl/$NODE_FILE" "$NODE_BASE/$NODE_FILE"
(cd dl && grep " $NODE_FILE\$" <<<"$NODE_SUMS" | sha256sum -c -)
rm -rf node.new && mkdir node.new && tar -xJf "dl/$NODE_FILE" -C node.new --strip-components=1
rm -rf node && mv node.new node

# Go (latest stable)
read -r GO_FILE GO_SHA < <(curl -fsSL 'https://go.dev/dl/?mode=json' | python3 -I -c '
import json, sys
rel = [r for r in json.load(sys.stdin) if r["stable"]][0]
f = [a for a in rel["files"] if a["os"] == "linux" and a["arch"] == "amd64" and a["kind"] == "archive"][0]
print(f["filename"], f["sha256"])')
curl -fsSLo "dl/$GO_FILE" "https://go.dev/dl/$GO_FILE"
echo "$GO_SHA  dl/$GO_FILE" | sha256sum -c -
rm -rf go.new && mkdir go.new && tar -xzf "dl/$GO_FILE" -C go.new --strip-components=1
rm -rf go && mv go.new go

# pnpm
export PATH="$T/node/bin:$PATH"
npm install --global --prefix "$T/pnpm" --cache "$T/npm-cache" --no-fund --no-audit pnpm@latest

cat > "$T/env.sh" <<'EOF'
# Source this to use the TensorBank toolchain.
export PATH=/srv/tensorbank/toolchain/node/bin:/srv/tensorbank/toolchain/pnpm/bin:/srv/tensorbank/toolchain/go/bin:$PATH
export GOPATH=/srv/tensorbank/toolchain/gopath
export GOCACHE=/srv/tensorbank/toolchain/gocache
export npm_config_cache=/srv/tensorbank/toolchain/npm-cache
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
EOF
rm -rf dl
. "$T/env.sh"
echo "node $(node --version) | pnpm $(pnpm --version) | $(go version)"
