#!/usr/bin/env bash
# Builds the TensorBank collector packages for Linux and macOS: the Go collector cross-compiled (pure Go, no cgo) for
# linux/amd64, linux/arm64, darwin/arm64 (Apple silicon) and darwin/amd64 (Intel), each packed with the scripts in this
# folder into tensorbank-collector-<version>-<os>-<arch>.tar.gz, plus SHA256SUMS. macOS builds are ad-hoc signed by
# Go's linker (not notarised): install.sh clears the quarantine flag.
#   packaging/unix/build.sh [OUT_DIR]      (default: dist/collector under the repository)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:-$repo/dist/collector}"
src="$repo/collectors/claudecode"
version=$(sed -n 's/^[[:space:]]*version[[:space:]]*=[[:space:]]*"\([0-9.]*\)".*/\1/p' "$src/main.go" | head -1)
[ -n "$version" ] || { echo "No version in $src/main.go" >&2; exit 1; }

export GOTOOLCHAIN=local CGO_ENABLED=0
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
rm -f "$out"/tensorbank-collector-"$version"-*.tar.gz "$out/SHA256SUMS"

for target in linux/amd64 linux/arm64 darwin/arm64 darwin/amd64; do
  os=${target%/*}
  arch=${target#*/}
  name="tensorbank-collector-$version-$os-$arch"
  dir="$work/$name/tensorbank-collector"
  mkdir -p "$dir"
  (cd "$src" && GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" -o "$dir/tb-collector-claudecode" .)
  for f in install.sh tb-common.sh tb-pull-backups.sh tb-worker.sh tb-admin.sh README.md; do cp "$here/$f" "$dir/"; done
  # The licence and its notice travel with every archive (Apache-2.0 4(a), 4(d)): the repository root's, two or
  # three folders up (standalone TensorBank, or TensorBank inside TensorSquare). TensorSquare fork (docs/fork-ledger.md)
  lic=; for d in "$here/../.." "$here/../../.."; do [ -f "$d/LICENSE" ] && [ -f "$d/NOTICE" ] && { lic=$d; break; }; done
  [ -n "$lic" ] || { echo "no LICENSE and NOTICE found above $here" >&2; exit 1; }
  cp "$lic/LICENSE" "$lic/NOTICE" "$dir/"
  chmod 755 "$dir"/*.sh "$dir/tb-collector-claudecode"
  chmod 644 "$dir/README.md" "$dir/tb-common.sh" "$dir/LICENSE" "$dir/NOTICE"
  # Reproducible archives: fixed owner, order and times.
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-01-01 00:00:00Z' -C "$work/$name" -czf "$out/$name.tar.gz" tensorbank-collector
  echo "Built $name.tar.gz"
done
(cd "$out" && sha256sum tensorbank-collector-"$version"-*.tar.gz >SHA256SUMS)
echo "Packages and SHA256SUMS in $out"
