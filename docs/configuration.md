# Configuration reference

Every setting is an environment variable. This page lists each one the code reads, its default, and what it does. It was taken from the code: `apps/square-server/src/config.ts`, `deploy/container/supervisor.mjs`, `deploy/container/deploy.sh` and `bank/apps/server/src/config.ts`.

Most owners need only the first section. The [Quick reference](guides/quick-reference.md#settings) has the short table.

## How settings reach a Square

- **In the container**, you write settings as lines in a settings file (`../square.env`, beside your clone), one `NAME=value` per line. After a change, run the deploy command again. The container passes on only the settings listed in the next section. Any other name is ignored, and an empty value counts as unset.
- **On Railway and Fly**, the same names are service variables or secrets. See [Changing a setting](hosting.md#changing-a-setting).
- **In a local run**, you export them in your shell. The README's Develop section shows the four a local run needs.
- **In the systemd install**, each Square has an environment file. `deploy/instance.env.example` and `deploy/bank.env.example` are the patterns.

No secret belongs in a settings file. Keys live on the volume, under `/data/keys`.

## The container's settings file

### Names and address

| Setting | Default | What it does |
|---|---|---|
| `TS_PUBLIC_URL` | required | The address people and apps reach your Square at. It must be an origin only: `https://host`, with no path. `http` is accepted only for a loopback address. On Fly it may be left unset: the Square then uses `https://<app>.fly.dev`. |
| `TS_VOLUME` | required | The volume the Square's data lives on. Read by `deploy.sh`. |
| `TS_CONTAINER` | `tensorsquare` | The container's name. Read by `deploy.sh`. |
| `PORT`, else `TS_PORT` | `8080` | The Square's one public port, published on `127.0.0.1`. It must be from 1024 to 65535, and not 7421 or 7422 (the Bank's) or a port that browsers refuse. With Compose, set `PORT`. |
| `TS_HANDLE` | `square` | The Square's handle: 2 to 31 lowercase letters, digits or `-`, starting with a letter. |

### Proxies and sign-in

| Setting | Default | What it does |
|---|---|---|
| `TS_TRUST_PROXY` | unset | The number of proxies in front of the Square: `1`, `2` or `3`. Rate limits then see each visitor's own address. Unset, only a proxy on the container's own loopback is trusted. |
| `TS_CLIENT_IP_HEADER` | unset | Used in place of `TS_TRUST_PROXY` behind a host's own proxy: `fly-client-ip` on Fly, `x-real-ip` on Railway. Setting both is refused. |
| `TS_PASSKEY_RP_ID` | unset | The domain passkeys belong to, such as `example.org`. Unset, each address is its own domain. See [Your address](hosting.md#your-address). |
| `TS_EXTRA_ORIGINS` | unset | Extra addresses you sign in from, comma-separated, each an `http` or `https` origin. The Square refuses requests under any other name. |

### Features

| Setting | Default | What it does |
|---|---|---|
| `TS_HALL` | on | TensorHall is included and on. Any other value, such as `off`, removes its screens and tools. You can also switch it off in Settings. |
| `TS_GOOGLE` | off | `on` offers the Google connection (Gmail, Drive and Calendar). |
| `TS_TIMESTAMPS` | off | `on` sends a salted hash of the history head to public OpenTimestamps calendars every hour. This sends a hash to outside servers. See [Your history](hosting.md#your-history-stored-on-this-host). |
| `TB_VECTORS` | off | `on` turns on search by meaning in TensorBank. Download the model first: see [Search by meaning](container.md#settings). |

### History and recovery points

| Setting | Default | What it does |
|---|---|---|
| `TS_RETENTION_DAYS` | `30` | Days of history kept before it is condensed into TensorBank. From 1 to 3650. |
| `TS_RECOVERY_MINUTES` | `30` | Minutes between recovery points. From 5 to 1440. |

### Website forms

Out of range, the Square refuses to start. See [Website forms](intake.md).

| Setting | Default | Range | What it does |
|---|---|---|---|
| `TS_INTAKE_MAX_BYTES` | `16384` (16 KiB) | 1024 to 65536 | The largest submission. |
| `TS_INTAKE_PER_MINUTE` | `10` | 1 to 600 | Submissions one form takes in a minute. |
| `TS_INTAKE_PER_DAY` | `500` | 1 to 100000 | Submissions one form takes in a day. |
| `TS_INTAKE_MAX_STORED_BYTES` | `67108864` (64 MiB) | 1 MiB to 1 GiB | Room for stored submissions, across all forms. |

## What the deploy script reads from your shell

| Variable | Default | What it does |
|---|---|---|
| `ENGINE` | `podman` | `ENGINE=docker` runs the deploy with Docker. |
| `CONTAINER_HOST`, `DOCKER_HOST`, `CONTAINER_CONNECTION`, `DOCKER_CONTEXT` | unset | `deploy.sh` runs on the engine's own machine. If one of these points the engine at another machine, the deploy is refused before anything is read. |

## What the container sets itself

The supervisor builds each process's environment from scratch. These values are fixed in the container. You cannot change them from the settings file.

| Setting | Value in the container | What it means |
|---|---|---|
| `TS_CUSTODY` | `host` | The signed history is stored on this host. |
| `TS_HEALTH` | `full` | `/healthz` is healthy only while the server, the worker and the Bank are each alive. |
| `TS_KEYS` | `prepared` | Every key was made before any database. A missing key is refused, never made again. |
| `TS_DATABASES` | `existing` | After the first start, the databases must already exist. They are never created again. |
| `TS_LISTEN_HOST` | `0.0.0.0` | The server listens on every interface inside the container. `deploy.sh` publishes the port on `127.0.0.1` only. |
| `TS_DATA_DIR`, `TS_SECRETS_DIR`, `TS_CUSTODY_DIR`, `TS_RECOVERY_DIR` | folders under `/data` | Where the Square's data, keys, sealed history and recovery points are. |
| `TS_WEB_DIR`, `TS_BANK_WEB_DIR` | folders in the image | The built owner's app and the Bank's screens. |
| `TS_BANK_ADMIN_URL`, `TS_BANK_MCP_URL` | `http://127.0.0.1:7422/` and `http://127.0.0.1:7421/mcp` | Where the Square reaches its Bank. |
| `TS_RECOVERY_EVERY` | from `TS_RECOVERY_MINUTES` | The interval the Recovery points card shows. |
| `TB_SQUARE_MODE` | `1` | The Bank runs as this Square's memory. See [Architecture](architecture.md#the-bank-and-tb_square_mode). |

The image's entrypoint also drops every `NODE_*` variable from the host before anything starts.

## Every setting the Square server and worker read

Outside the container (a local run, or the systemd install) you set these yourself.

### Core

| Setting | Default | What it does |
|---|---|---|
| `TS_DATA_DIR` | required | Where `square.db`, `history.db` and the Square's files live. It must be outside the source tree. |
| `TS_HANDLE` | `dev` | The Square's handle. |
| `TS_LISTEN_HOST` | `127.0.0.1` | The address the server listens on. |
| `TS_PORT` | `7420` | The port the server listens on. |
| `TS_PUBLIC_URL` | `http://<listen host>:<port>` | The Square's address. |
| `TS_WEB_DIR` | unset | The built owner's app (`apps/web/dist`). Without it the server starts but has no owner screens. |
| `TS_SECRETS_DIR` | `<data dir>/secrets` | The Square's own keys. |
| `TS_CUSTODY_DIR` | `<data dir>/custody` | Write-once copies of sealed history. |
| `TS_CUSTODY` | `witnessed` | What stands behind the signed history: `dev` (nothing off this machine), `host` (nothing outside the host), or `witnessed` (an off-host witness and public timestamps). Set it explicitly: a Square with none set reports "Witnessed" even with no witness behind it. |
| `TS_EXTRA_ORIGINS`, `TS_PASSKEY_RP_ID`, `TS_TRUST_PROXY`, `TS_CLIENT_IP_HEADER`, `TS_GOOGLE`, `TS_TIMESTAMPS`, `TS_RETENTION_DAYS`, the four `TS_INTAKE_*` | as above | The same as in the container. |
| `TS_HALL` | off | `on` lets the owner use TensorHall. Outside the container it is off unless set. |

### The Bank and the host's services

| Setting | Default | What it does |
|---|---|---|
| `TS_BANK_ADMIN_URL` | unset | The Bank's admin API. It must be `http://127.0.0.1:<port>/`. With neither Bank address set, the Square has no Bank. |
| `TS_BANK_MCP_URL` | unset | The Bank's MCP endpoint. It must be `http://127.0.0.1:<port>/mcp`. |
| `TS_BANK_WEB_DIR` | unset | The Bank's built screens (`bank/apps/web/dist`), served under `/bank`. |
| `TS_COMMONS_URL` | unset | The host's Commons, on loopback: `http://127.0.0.1:<port>`. Used by the systemd install. |

### Set by the installs, not by you

| Setting | Values | What it does |
|---|---|---|
| `TS_HEALTH` | `full` or unset | `full` makes `/healthz` check the worker and the Bank too. It needs the Bank's addresses. |
| `TS_DATABASES` | `existing` or unset | `existing` means the databases are never created. |
| `TS_KEYS` | `prepared` or unset | `prepared` means a missing key is refused. It needs `CREDENTIALS_DIRECTORY`. |
| `CREDENTIALS_DIRECTORY` | a folder | Where the vault key and the Bank key are handed to the process. systemd sets it, and so does the container's supervisor. |
| `TS_RECOVERY_DIR` | unset | Where the container keeps recovery points. Unset under systemd. |
| `TS_RECOVERY_EVERY` | `30` | Minutes between points, for the card. From 5 to 1440. |
| `TS_CUTOVER_CLOSED` | `1` or unset | `1` closes the Square while a moved-in TensorBank waits for the owner's acceptance: agents may only read. |
| `TS_WORKER_CUSTODY_ONLY` | `1` or unset | `1` makes the worker only seal and ship history, while a cutover is closed. |
| `LISTEN_FDS`, `LISTEN_PID`, `LISTEN_FDNAMES` | set by systemd | A socket that systemd holds for the process. |

### Outside services

Only tests change the Google and plan addresses.

| Setting | Default | What it does |
|---|---|---|
| `TS_OTS_CALENDARS` | the built-in public calendars | The OpenTimestamps calendars to use: `https` origins, comma-separated. |
| `TS_BITCOIN_EXPLORER` | mempool.space's API | An `https` address of a Bitcoin block explorer. Verify uses it to check anchored timestamps. |
| `TS_OAUTH_REDIRECT_URIS` | ChatGPT's, Grok's, Cursor's and Claude's callbacks | The exact callback addresses that sign-in for apps accepts, comma-separated. |
| `TS_OAUTH_REDIRECT_PREFIXES` | `https://chatgpt.com/connector/oauth/` | Callback address prefixes that sign-in for apps accepts. |
| `TS_OAUTH_CIMD_HOSTS` | `chatgpt.com`, `claude.ai` | Hosts whose client metadata documents sign-in for apps reads. |
| `TS_GOOGLE_AUTH_URL`, `TS_GOOGLE_TOKEN_URL`, `TS_GOOGLE_REVOKE_URL`, `TS_GOOGLE_GMAIL_BASE`, `TS_GOOGLE_DRIVE_BASE` | Google's own addresses | Google's endpoints for a connected account. |
| `TS_PLAN_AUTH_URL`, `TS_PLAN_API_URL`, `TS_PLAN_CODEX_URL` | OpenAI's own addresses | Where the ChatGPT plan card signs in and sends work. |
| `TS_PLAN_CODEX_CLIENT_ID` | the Codex tool's public client id | The client id the Codex sign-in uses. |

### Development and tests

| Setting | Default | What it does |
|---|---|---|
| `TS_ALLOW_PRIVATE_AGENT_URLS` | unset | `1` lets agents' A2A endpoints be on loopback or private addresses. For tests, fixtures and local runs only. |
| `TS_FIXTURE_PORT` | `7429` | The port `tensorsquare fixtures:serve` uses for its fixture agent. |
| `ROAD_AGENT_KEY` | none | The agent key that `apps/square-server/scripts/road-agent.mjs` (the Road trial's agent) signs in with. |

## The systemd install's host services

The container does not include these. See [Architecture](architecture.md#the-systemd-install).

| Setting | Default | What it does |
|---|---|---|
| `TG_CONFIG_DIR` | `/srv/tensorsquare/config` | The gateway reads the Squares' settings here to build its routes. |
| `TG_LISTEN_HOST`, `TG_PORT` | `127.0.0.1`, `7400` | Where the gateway listens. |
| `TG_PER_CLIENT_PER_MINUTE` | `600` | The gateway's limit on requests from one client in a minute. |
| `TG_WEB_DIR`, `TG_BANK_WEB_DIR` | folders under `/srv/tensorsquare/src` | The built web apps the gateway serves for hosts that are no Square. |
| `TG_COMMONS_HOST`, `TG_COMMONS_PORT` | unset, `7402` | A public host name the gateway routes to the Commons. |
| `TC_STATE_DIR` | `/var/lib/tensor-commons` | The Commons' own folder. |
| `TC_LISTEN_HOST`, `TC_PORT` | `127.0.0.1`, `7402` | Where the Commons listens. |
| `TE_MODEL` | `nomic-ai/nomic-embed-text-v1.5` | The embedding model. |
| `TE_MODELS_DIR` | `/var/lib/tensor-embed/models` | Where the model is kept. |
| `TE_LISTEN_HOST`, `TE_PORT` | `127.0.0.1`, `7401` | Where the embedder listens. |
| `TE_THREADS` | `2` | Threads the embedder uses. |

## The Bank's settings

In a Square, the installs set the Bank's settings. In the container, the only one you can set is `TB_VECTORS`.

| Setting | In a Square | What it does |
|---|---|---|
| `TB_SQUARE_MODE` | `1` | Runs the Bank as a Square's memory. |
| `TB_SQUARE_KEY_FILE` | a key file | The key the Bank shares with its Square. |
| `TB_SQUARE_UI_URL` | `<the Square's address>/bank` | Where record links sent to agents point. If you move your Square to a new address, check that it names the new one. |
| `TB_SQUARE_URL` | the Square, on loopback | Where the Bank reaches its Square. |
| `TB_PUBLIC_URL`, `TB_LISTEN_HOST`, `TB_PUBLIC_PORT` | loopback, port 7421 | The Bank's MCP endpoint. |
| `TB_ADMIN_HOST`, `TB_ADMIN_PORT` | loopback, port 7422 | The Bank's admin API. |
| `TB_DATA_DIR`, `TB_ARTIFACTS_DIR`, `TB_BACKUPS_DIR`, `TB_SECRETS_DIR`, `TB_MODELS_DIR` | folders of the Bank's own | The Bank's database, originals, backups, secrets and models. |
| `TB_WEB_DIR`, `TB_PLAYBOOKS_DIR` | folders in the code | The Bank's built screens and its playbooks. |
| `TB_VECTORS` | `off` | Search by meaning. In the container, `on` uses a model on the volume. In the systemd install, `deploy/install.sh` sets it with `TB_EMBED_URL`, the host's shared embedder. |
| `TB_KEYS`, `TB_DATABASES` | `prepared`, `existing` | In the container: keys and databases are made only at the first start. |
| `TB_CONNECTORS_KEY_FILE`, `TB_BACKUP_KEY_FILE` | key files | The Bank's connector key and the key its backups are sealed under. |

The Bank reads more settings when it runs on its own, outside a Square. They are in `bank/apps/server/src/config.ts`: `TB_ACCESS_TOKEN_TTL_SEC`, `TB_REFRESH_TOKEN_TTL_SEC`, `TB_REDIRECT_URIS`, `TB_REDIRECT_URI_PREFIXES`, `TB_CIMD_HOSTS`, `TB_ADMIN_EXTRA_ORIGINS`, `TB_ADMIN_TAILNET_HOST`, `TB_DEVICE_HOST`, `TB_DEVICE_PORT`, `TB_GOOGLE_REDIRECT_URI`, `TB_EMBED_MODEL`, `TB_VECTOR_MIN_SIM`, `TB_SEARCH_MEANING_ONLY_MIN`, `TB_SEARCH_REL_DROP`, `TB_SEARCH_MEANING_WEIGHT` and `TB_BACKUP_KEEP`. Two more are read elsewhere in the Bank: `TB_BRIEFING_HOUR_UTC` and `TB_PREWARM`.

Never set `TB_TAILNET_WEBHOOK_HOSTS` in a Square (`deploy/bank.env.example` says why).

## Next

- [The container guide](container.md): what a deploy does with these settings
- [Hosting](hosting.md): addresses, proxies and moving to your own domain
