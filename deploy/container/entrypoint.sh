#!/bin/sh
# The image's entrypoint (A2). Before Node starts as PID 1:
# 1. The image's own executables only (QC-a2-rc-20): a fixed PATH and absolute paths.
# 2. No NODE_* setting from the host reaches it (QC-a2-13): each is dropped, and if any is left the start stops.
# 3. One instance per volume (QC-a2-32, rc-6): an exclusive lock on the volume's own folder (/data, never a link),
#    held for the container's life by the descriptor the supervisor inherits. No lock file: nothing on the volume.
#    The CLI (`cli`), the settings check (`settings`: no volume, nothing read or written on one) and the volume's
#    state for the deploy script (`volume-state`: the volume read only, nothing written) take no lock.
# 4. /data is a volume (A4, H4): a mount of its own (/proc/self/mountinfo's fifth field), never the container's own
#    disk, where keys and data would be lost at the next deploy (a Railway or Fly service with no volume attached has
#    no /data at all, or a folder on that disk).
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
set -eu
for v in $(/usr/bin/env | /bin/sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
if /usr/bin/env | /bin/grep -q '^NODE_'; then
  echo '{"level":"error","msg":"the host NODE_* settings could not be cleared: stopping","component":"supervisor"}'
  exit 1
fi
if [ "${1:-}" != cli ] && [ "${1:-}" != settings ] && [ "${1:-}" != volume-state ]; then
  if [ -L /data ]; then
    echo '{"level":"error","msg":"/data must be the volume: a folder, not a link","component":"supervisor"}'
    exit 1
  fi
  # A mount held in memory (tmpfs, ramfs) is lost at every stop (a4-rc-2): no volume either.
  if [ ! -d /data ] || ! /bin/grep -q '^[^ ]* [^ ]* [^ ]* [^ ]* /data ' /proc/self/mountinfo || /bin/grep -qE '^[^ ]* [^ ]* [^ ]* [^ ]* /data .* - (tmpfs|ramfs) ' /proc/self/mountinfo; then
    echo '{"level":"error","msg":"/data is not a volume: attach one at /data (Railway: a volume on this service; Fly: the [mounts] in fly.toml). Nothing was started or written.","component":"supervisor"}'
    exit 1
  fi
  exec 9</data
  # QC-j1-r13-18: only flock's "held" (75) is another container; any other failure is said as such.
  rc=0; /usr/bin/flock -n -E 75 9 || rc=$?
  if [ "$rc" = 75 ]; then
    echo '{"level":"error","msg":"another container is already running on this volume (/data): stopping","component":"supervisor"}'
    exit 1
  elif [ "$rc" != 0 ]; then
    echo "{\"level\":\"error\",\"msg\":\"couldn't take the volume's lock (/data, flock exit $rc): stopping\",\"component\":\"supervisor\"}"
    exit 1
  fi
fi
exec /usr/local/bin/node /app/deploy/container/supervisor.mjs "$@"
