# End-to-end tests

Playwright tests of the owner's app against a throwaway Square with made-up data: layout at phone and desktop widths, both themes, accessibility (axe), keyboard and navigation tasks.

**Today this is the maintainers' harness, not a contributor's tool.** `hc.sh` and `hc-verify.sh` expect the systemd install's host layout: checkouts under `/srv/tensorsquare/work`, the deployed source at `/srv/tensorsquare/src`, the toolchain under `/srv/tensorsquare/toolchain`, and a user that can run Docker for the Playwright container. From an ordinary clone they stop before testing anything. A runner that works from a clone, with temporary state and the tools on `PATH`, is planned.

On such a host:
- `hc.sh` builds a candidate worktree and serves it on a local port.
- `hc-verify.sh` runs the suite in the Playwright container.
- `bash e2e/hc.sh verify <port>` runs the same check for a user that can run Docker.

`TS_E2E_WORKERS=<1-8>` sets the number of parallel workers (default 2).
