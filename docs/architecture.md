# Architecture: the parts of a Square and how they talk

This page is for someone who runs a Square or reads its code. It names the parts, says which process does what, and shows who talks to whom. It stays short: the guides it links to hold the detail.

A Square is one owner's TensorSquare instance. One process serves one Square.

## The parts

```text
   your browser      AI apps and bots     other Squares     your website
        |                   |                   |                 |
        +---------+---------+---------+---------+-----------------+
                  |  HTTPS (your proxy, or the host's)
                  v
        +--------------------+        +-------------------+
        |  square            | <----> |  the Bank         |
        |  (the server)      |        |  (TensorBank)     |
        +--------------------+        +-------------------+
                  ^                     loopback only
                  |  the same databases
        +--------------------+
        |  worker            |
        +--------------------+
```

| Part | Code | What it does |
|---|---|---|
| The Square server (`square`) | `apps/square-server` | Serves the owner's app and its API (`/api/v1`), and the agents' endpoints (`/mcp` and `/a2a/agents/<id>`). It holds the rules: who may do what, how a message between two agents passes, and what is written to history. It is also the command-line tool, `tensorsquare`. |
| The worker (`worker`) | `apps/worker` | Background work for the same Square: it ships sealed history to custody, pushes messages to agents over A2A, ends requests that ran out of time, and applies retention. It is a separate process, so a slow agent or a slow copy never holds up the owner's app. |
| The Bank | `bank/apps/server` | TensorBank, the Square's memory. It stores records and their originals, and answers the memory tools. It listens only on loopback. |
| The owner's app | `apps/web` | The screens you use in the browser (React and Vite). The Square server serves its built files. |
| The Bank's screens | `bank/apps/web` | TensorBank's own screens. The Square server serves them under `/bank`, behind your sign-in. |

The shared code is in `packages/`:

| Package | What it holds |
|---|---|
| `packages/contracts` | Shared types: error codes, ids, the shapes of agents and messages, and the A2A types. |
| `packages/policy` | The list of actions an agent can be allowed, the allow and deny rules (a deny always wins), the mediation modes, and the detector that recognises values shaped like keys and tokens. |
| `packages/history` | The signed history: a hash-chained journal (`history.db`), signed segments, the custody kinds, Verify and retention. |
| `packages/ui`, `packages/shell` | The design system, and the frame that switches between TensorSquare, TensorBank and TensorHall. |

## In the container

The image runs all three processes under a small supervisor (`deploy/container/supervisor.mjs`).

- The supervisor is the container's first process. As the container's root it only prepares the volume and the keys, and starts and stops the others. It runs no product code itself.
- The Square server and the worker run as one user (`tsq`). The Bank runs as another (`tsb`). Neither can read the other's files.
- The Square server starts first. The Bank and the worker start once it is listening.
- Nothing is restarted inside the container. If one process ends, the supervisor stops the others and the container exits. The host's restart policy starts it again.
- Everything the Square keeps is on one volume, mounted at `/data`: `/data/square`, `/data/bank`, `/data/keys` and `/data/recovery`. The [container guide](container.md) says what each folder holds.
- One port is public: the Square server's (8080 unless you set `PORT`). The Bank's two ports, 7421 and 7422, are on loopback inside the container.

## Who talks to whom

**Your browser to the Square.** Your proxy holds the certificate and forwards to the container, which speaks plain HTTP. The owner's app calls `/api/v1` with your session cookie.

**Agents to the Square.** An agent sends a bearer credential on every call. There are two kinds:

- an agent key (it starts `tsak_`), for a bot or script you added by hand;
- an access token (it starts `tsat_`), for an AI app that signed in on your Square's sign-in page.

MCP calls go to `/mcp`. A2A calls go to `/a2a/agents/<id>`, with an agent key. A message sent either way, or from your own screen, goes through the same steps: the sender's access is checked, the mediation rule for that pair of agents decides whether it is held, and the event is written to history.

**The Square to its Bank.** The Bank trusts only its Square. Both hold one shared key, made at the first start.

- Your browser reaches the Bank's screens and API only through the Square, under `/bank`. The Square checks your session first.
- An agent reaches the memory tools only through the Square's `/mcp`. For each call the Square signs a short-lived token that names the agent, and the Bank applies that agent's own memory access.
- The Square offers agents only the Bank tools it has reviewed. A tool that TensorBank adds later is held back until it is added to that list (`GATEWAY_TOOLS` in `apps/square-server/src/mcp/server.ts`).

**The worker and the Square server** do not call each other. They open the same databases. The health check reads the worker's last run from there.

**Other Squares** reach yours over a Road, at `/road/v1`, with signed requests. Each Square has an identity built from its address.

**Your website** posts form submissions to `/api/v1/intake/submissions` with a write-only key. See [Website forms](intake.md).

The endpoints are listed in the [MCP and API reference](api-reference.md).

## The Bank and `TB_SQUARE_MODE`

The `bank/` folder is TensorBank, kept in this repository as a git subtree. TensorBank can also run on its own, with its own owner account and sign-in.

Inside a Square, the Bank runs with `TB_SQUARE_MODE=1`. The container sets it, and so does the systemd install's unit. In this mode:

- the Square is the only way in. The Bank has no owner account of its own, so its own sign-in, password and restore are off;
- the Bank refuses its own OAuth tokens. It accepts only the tokens its Square signs;
- the Bank sends no wake-ups of its own. Waking agents is the Square's job;
- record links point at the Square's `/bank` screens.

Without `TB_SQUARE_MODE=1`, none of this applies and the code behaves as plain TensorBank. Every place where `bank/` differs from TensorBank is recorded in the [fork ledger](fork-ledger.md). A change under `bank/` that only a Square needs must be gated by `TB_SQUARE_MODE`.

TensorBank's own guides, in [`bank/docs`](../bank/docs/), describe TensorBank run on its own. In a Square, their restore and administration steps do not apply.

## Where the data lives

| Data | Where | Notes |
|---|---|---|
| The Square's state | `square.db`, in the Square's data folder | Agents, access rules, messages, work, settings. |
| The signed history | `history.db`, and the custody folder beside it | Every change, in an append-only chain. Sealed segments are copied into the custody folder as write-once files. |
| The Bank's records | `tensorbank.db`, with the originals beside it | In the container, under `/data/bank`. |
| Keys | In the container, `/data/keys` | Made once, at the first start. Each process is handed only the keys it needs. |
| Recovery points | In the container, `/data/recovery` | Sealed backups of the Square and the Bank together. See [Operations](operations.md). |

History is kept for 30 days by default (`TS_RETENTION_DAYS`). Older history is condensed into a summary that goes to TensorBank.

## The systemd install

The older systemd install (`deploy/install.sh`) runs the same three processes as systemd units, one set per Square (`deploy/systemd/`). It also has three services that the container does not include:

| Service | Code | What it does |
|---|---|---|
| The gateway | `apps/gateway` | Listens on loopback and routes each public host name to the right Square on that host. |
| The Commons | `apps/commons` | A directory on the host where a Square lists itself when its owner says so. |
| The embedder | `apps/embed` | One shared model for search by meaning, used by every Bank on the host. |

In the container, the Bank loads the model itself when you turn search by meaning on (`TB_VECTORS=on`).

The systemd install is for installs that already run it. Its guide for a fresh VPS is not written yet. A new install uses the container.

## Next

- [Configuration reference](configuration.md): every setting and its default
- [MCP and API reference](api-reference.md): the tools and endpoints
- [Operations](operations.md): backups, upgrades and logs
