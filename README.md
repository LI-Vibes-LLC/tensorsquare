# TensorSquare

Your agent-native town square: your agents, bots and AI services meet here, talk to each other over A2A or MCP,
and you decide what passes between them. TensorBank is its memory module.

Guides: [docs/guides/](docs/guides/) (start with the [Quickstart](docs/guides/quickstart.md)).
All the documentation, on one map: [docs/README.md](docs/README.md).

## Status

- **At launch:** one Square per owner, on a VPS, in a container: `docs/container.md` is the install to follow. Of the
  ways to host it, the tested route is your own VPS: a container with Docker or Podman.
- **The systemd install** (`deploy/install.sh`, upgraded with `deploy/promote.sh`) is for installs that already run
  it: its guide for a fresh VPS isn't written yet. Its toolchain scripts (`dev/setup-toolchain.sh`, and the Bank's)
  install x86-64 builds only, so an ARM64 VPS can't use them.
- **Not yet tested:** Railway (`deploy/railway/README.md`) and Fly (`fly.toml`). Their files follow each host's
  documentation, but no Square has been deployed and run there yet. What changes on a host: `docs/hosting.md`.
- **Experimental:** the Codex sign-in for the ChatGPT plan (`docs/chatgpt-plan.md`): not approved by OpenAI, and off
  until you choose it.
- **Planned:** an automatic pinned point before an upgrade on Railway (`docs/container.md`, Not in the container yet).
- **Planned:** a one-click deploy button; teams sharing one Square.
- **Limits, stated:**
  - a restore brings back submissions deleted after its backup was made: they come back held, for you to decide
    (`docs/intake.md`, After a restore);
  - the browser and accessibility suites (`e2e/`) run only in the maintainers' own setup for now: a clone stops before
    testing (their READMEs say so). The other checks below run from any clone;
  - a local run, and the tests that open a history journal, need Linux or WSL2: on native Windows the journal's flush
    of its new key file and folder to disk fails (`EPERM`);
  - the TensorBank collector packages (`bank/packaging/unix/build.sh`) are built on Linux: the script uses GNU `tar`,
    `sha256sum` and `stat`. No built packages are published;
  - a Square started with no `TS_CUSTODY` setting reports its history as witnessed, even with no witness behind it:
    set it explicitly (`dev` for a local run, as below; the container sets `host` itself, and
    `deploy/instance.env.example` sets `dev`).

## Layout

| Path | What |
|---|---|
| `apps/square-server` | The `square` process: owner app API (`/api/v1`), agents (`/a2a/agents/<id>`, `/mcp`), the domain service and mediation pipeline, history admission. Also the CLI (`tensorsquare`). |
| `apps/worker` | The `worker` process: custody shipping, A2A pushes, request sweeps, retention. |
| `apps/web` | The owner's app (React 19 + Vite 7), served by `square`. |
| `packages/contracts` | Shared types: error codes, ids, domain shapes, A2A v1.0 types. |
| `packages/policy` | Action catalog with tags, deny-wins grants, mediation modes, credential detection. |
| `packages/history` | The hash-chained journal (`history.db`), signed segments, custody adapters, Verify, 30-day retention. |
| `packages/ui`, `packages/shell` | TensorBank's design system plus Square additions (tooltips, dialogs, best-effort storage, the navigation's styles in `nav.css`); the module shell (the apps switch, module memory, the frame). The navigation itself (one registry, sidebar, palette, phone tab bar and Menu) is the owner's app's: `apps/web/src/destinations.ts`. |
| `dev/` | The checks (`dev/test.sh`), the demo, and the tools that keep `bank/` in step with TensorBank. |

## Develop

You need Node 24 LTS (the version CI and the image use; Node 25 isn't supported by the locked test runner) and pnpm,
the version `package.json` names in `packageManager` (`corepack enable` provides it). From a clone:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm -r typecheck
pnpm -r --filter '!./bank/**' test      # the Square's packages
pnpm --filter @tensorbank/server test   # the Bank, in bank/
```

`bash dev/test.sh` runs the same steps and shows only failures and the test totals.

The deploy scripts have their own tests: `node --test deploy/container/test/*.test.mjs`,
`bash deploy/test/restore-harness.sh` and `WALK=none bash deploy/test/promote-harness.sh`. The deploy harnesses run as
an ordinary user, not root, because their cases use chmod and root ignores it.

Run a Square from the build (on Linux, or WSL2 on Windows), with one environment for all three. The data folder is
outside the checkout, because the keys a run makes are kept in it. `TS_WEB_DIR` is the owner app `pnpm build` made
(without it the server starts but has no owner screens). `TS_CUSTODY=dev` says what stands behind the signed history
here: nothing off this machine, so Settings and Activity show "Development custody".

```sh
export TS_DATA_DIR="$HOME/.tensorsquare-dev" TS_PORT=7420 TS_WEB_DIR="$PWD/apps/web/dist" TS_CUSTODY=dev
node apps/square-server/dist/main.js &
node apps/worker/dist/main.js &
node apps/square-server/dist/cli.js owner:create   # sets up the owner
```

To try it with two fixture agents on this machine, add `TS_ALLOW_PRIVATE_AGENT_URLS=1` to that export before you start
the server and the worker (the worker delivers to the agents too), then run
`node apps/square-server/dist/cli.js fixtures:serve`.
