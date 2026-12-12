#!/usr/bin/env bash
# Install Node 24 LTS and pnpm 12 into /srv/tensorsquare/toolchain. Run as the tensorsquare user.
# Official downloads only, checksum-verified. No apt packages, nothing outside the toolchain dir.
# Kept separate from TensorBank's toolchain so the two products never share a writable path.
set -euo pipefail
T=/srv/tensorsquare/toolchain
mkdir -p "$T/dl"
cd "$T"

NODE_BASE=https://nodejs.org/dist/latest-v24.x
NODE_SUMS=$(curl -fsSL "$NODE_BASE/SHASUMS256.txt")
NODE_FILE=$(awk '/linux-x64\.tar\.xz$/ {print $2}' <<<"$NODE_SUMS")
curl -fsSLo "dl/$NODE_FILE" "$NODE_BASE/$NODE_FILE"
(cd dl && grep " $NODE_FILE\$" <<<"$NODE_SUMS" | sha256sum -c -)
rm -rf node.new && mkdir node.new && tar -xJf "dl/$NODE_FILE" -C node.new --strip-components=1
rm -rf node && mv node.new node

export PATH="$T/node/bin:$PATH"
npm install --global --prefix "$T/pnpm" --cache "$T/npm-cache" --no-fund --no-audit pnpm@12

cat > "$T/env.sh" <<'EOT'
# Source this to use the TensorSquare toolchain.
export PATH=/srv/tensorsquare/toolchain/node/bin:/srv/tensorsquare/toolchain/pnpm/bin:$PATH
export npm_config_cache=/srv/tensorsquare/toolchain/npm-cache
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
EOT
rm -rf dl
. "$T/env.sh"
echo "node $(node --version) | pnpm $(pnpm --version)"
