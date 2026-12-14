# Troubleshooting

Find the problem you see, then read what it means and what to do. The problems are grouped: the deploy, starting, signing in, AI apps, messages and memory, Roads, website forms, backups, and a local run.

Two rules first:

- **Read the whole message.** The deploy script stops at the first step that fails. A refusal says "nothing changed" when that is so, and names the way on.
- **Never remove a volume on a message alone.** No refusal tells you to remove one. If you are not sure what a volume holds, keep it and ask for help.

The short list of the most common problems is in the [Quick reference](guides/quick-reference.md#top-problems-and-fixes).

## The deploy

| What you see | What it means | What to do |
|---|---|---|
| `preflight: this clone is shallow` | The clone was made with `--depth`. The upgrade check reads the clone's history. | `git fetch --unshallow`, then run the deploy again. |
| `preflight: this checkout holds changed, untracked or ignored files` | Something is in the clone that the release does not hold. | Keep `release.env`, `square.env` and the `points` folder beside the clone, not inside it. Or use a fresh clone. |
| `preflight: this checkout (...) is not the release ...` | The clone is on a different commit from the one `release.env` names. | Write `release.env` again from the clone: `printf 'RELEASE_COMMIT=%s\n' "$(git rev-parse HEAD)" > ../release.env`. |
| The deploy says the port is in use | Something else on the host holds the port. | Add a line such as `PORT=8090` to `../square.env`, point your proxy at it, and run again. |
| `the volume ... doesn't exist: a first deploy takes --first` | No volume has the name in `TS_VOLUME`. | For a first deploy, add `--first`. Otherwise correct `TS_VOLUME`. |
| `--first, but the volume ... exists` | A first deploy never reuses a volume. | Deploy without `--first` to run the Square on it. For a new Square, use new names: [Starting over](container.md#build-and-run). |
| `a deploy never goes back on a volume` | You ran an older release on a volume a newer one used. | Restore the pinned point onto a new volume with the release that made it: [Rolling back an upgrade](container.md#backups-and-restore). |
| `no Square is running on it to take the pinned point` | An upgrade needs the old release's Square running, to take the point. | Bring the old release up first with its own `release.env` and the same command, then upgrade. |
| `another deploy of this Square is running` | Two deploys or restores of one Square never run together. | Wait for the first one. |
| `a deploy of this Square ended without removing its lock` | A run stopped by a power cut or a kill left its lock folder. | Once you are sure no deploy or restore is running, delete the folder the message names, and run again. |
| `deploy.sh runs on the engine's own machine` | `CONTAINER_HOST`, `DOCKER_HOST`, `CONTAINER_CONNECTION` or `DOCKER_CONTEXT` points the engine at another machine. | Run `deploy.sh` on the machine the engine runs on, without that variable. |
| `the container ... runs on the volume ..., and the settings file names ...` | `TS_VOLUME` changed, and the container is still on the old volume. | To move the Square, run the same command with `--move`. Otherwise put `TS_VOLUME` back. |
| A setting is refused before anything stops | The release's own image checks the new settings first. | The message names the setting. Correct it in `../square.env`. The running Square was not touched. |

A first deploy that fails takes back the volume it made, so the same command, with `--first`, can run again.

## Starting and health

| What you see | What it means | What to do |
|---|---|---|
| The Square is down after the VPS rebooted | With Podman, a Square does not start by itself after a reboot. | Run the deploy command again, with no flag. To start it at boot, see [After the host reboots](container.md#build-and-run). |
| `/healthz` answers 503 | The Square server, its worker or the Bank is not answering. | Read the container's log: `podman logs --tail 200 tensorsquare`. A line `health: not answering` names the part. |
| `/healthz` answers 503 for a short while after the clock changed | The worker's last run is read by the clock. | Wait. It clears when the worker next runs, or when the clock has caught up. Keep the host's clock synchronised. |
| `/data is not a volume` | The container started with no volume at `/data`. | Attach a named volume. `deploy.sh` does this for you on a VPS. |
| `another container is already running on this volume` | Two containers were started on one volume. The second stops at once. | Run one Square on one volume. |
| `TS_PUBLIC_URL must be set` | The settings file has no `TS_PUBLIC_URL`. | Add your Square's https address. |
| `TS_CLIENT_IP_HEADER and TS_TRUST_PROXY both say where the visitor's address comes from` | Both are set. | Set one, not both. On a VPS behind your own proxy, use `TS_TRUST_PROXY`. |
| `Keys, data or folders are missing or wrong: nothing was changed and nothing started` | Something the first start made is missing from the volume. | Keep the volume. Restore a recovery point onto a new one: [Backups and restore](container.md#backups-and-restore). |
| The page loads at one address and is refused at another | The Square answers only at `TS_PUBLIC_URL`, at loopback, and at the addresses in `TS_EXTRA_ORIGINS`. | Add the other address to `TS_EXTRA_ORIGINS`. See [Your address](hosting.md#your-address). |
| Settings and Activity show "Witnessed" on a Square with no witness | Outside the container, a Square with no `TS_CUSTODY` set reports its history as witnessed. | Set `TS_CUSTODY` explicitly (`dev` for a local run). The container sets `host` itself. |

## Signing in

| What you see | What it means | What to do |
|---|---|---|
| The setup link does not work | It works once, for 72 hours, and only while the Square has no owner. | Run `owner:invite` again. The new link replaces the old one. |
| A passkey is not offered | Passkeys belong to an address. One made at another address is not offered here. | Sign in with your password and authenticator code. Then make a passkey at this address. |
| You lost your authenticator | A recovery code signs you in once in place of an authenticator code. | Use a recovery code. With none left, the operator makes a reset link: `owner:reset --confirm <username>`. |
| After a restore, the old password does not work | That is intended. A restored Square starts signed out. | Make a reset link with `owner:reset --confirm <username>`, and set a new password and authenticator. |
| You want every browser signed out | | `podman exec tensorsquare tensorsquare sessions:end` |

## AI apps

| What you see | What it means | What to do |
|---|---|---|
| An AI app cannot reach your Square | The address must be public https, followed by `/mcp`. | Check the address, for example `https://square.example.org/mcp`. Check that your proxy forwards to the container's port. |
| The sign-in page does not open | **Sign-in for apps** is off. While it is off, the sign-in addresses do not exist. | Turn it on: **Agents > Sign-in for apps**. |
| The sign-in page names a different app or address | Something else is asking to sign in. | Stop. Press **Deny**. |
| A connector added in the ChatGPT desktop app does nothing in ChatGPT | The desktop app's MCP list belongs to Codex. | Add the connector on chatgpt.com. |
| A tool the guide names is missing from the app's list | The tool list depends on what the agent is and what you allowed. | See [Which tools an agent sees](api-reference.md#which-tools-an-agent-sees). |
| The agent gets `UNAUTHENTICATED` | Its connection is no longer active: the agent was disabled, its key was revoked, or the app was signed out. | Enable the agent, give it a new key, or sign the app in again. |
| The agent gets `PAUSED` | You paused the Square. | Resume in **Settings**. |
| The agent gets `FORBIDDEN` | The agent may not do that. | Check its **Access** tab on the Agents screen. |
| After a restore, no app or agent can connect | A restore revokes agents' keys and apps' sign-ins. | Give each agent a new key, and sign each app in again. |

## Messages and memory

| What you see | What it means | What to do |
|---|---|---|
| A hand-off was not held | The pair is set to deliver directly, or both agents are from one vendor. | Open the sending agent on the Agents screen and look at its **Mediation** tab. |
| The receiving app does not react after you approve | An agent that cannot be woken sees the message the next time it checks its inbox. | Ask it to check its TensorSquare inbox. |
| An agent's save was refused with `INVALID_REQUEST` | The call held a value shaped like a key or token. Nothing was saved. | Remove the credential and save again. |
| One agent cannot find what another saved | Each agent reads under its own access. A bot never reads what another agent saved. | Check the reading agent's **Memory access** tab. |
| A record shows as unreviewed | A save stays unreviewed until you confirm it. | Press **Confirm** in **TensorBank > Review**. |
| Search finds nothing by meaning | Search is by keyword unless you turn search by meaning on. | Download the model and set `TB_VECTORS=on`: [Search by meaning](container.md#settings). |
| An agent changed something you did not want | | Open **Activity > Changes by agents**. It has **Undo** where it can still be done. |
| TensorHall says it has nothing to show | Before any hand-off, the Hall has no traffic to show. | Make a first hand-off: [A first job](first-job.md). |
| The ChatGPT plan card does no work | The card shows the one reason the plan cannot work now: signed out, a wait after a usage limit, a model not offered, or the hourly cap. | Read the reason on the card. See [Use your ChatGPT plan](chatgpt-plan.md). |

## Roads

| What you see | What it means | What to do |
|---|---|---|
| A new Road shows no agents | Each owner must pick agents and save. | Tick yours under "Your agents they may see and ask", and save. Then press **Refresh their agents** once they have saved theirs. |
| Their messages do not arrive | A new Road holds their messages for you. | Look at Today. To change it, set "Their messages" on the Road. |
| A Road stopped working after you changed your address | A Road is tied to your Square's address. | Pair the Road again: [Moving to your own domain](hosting.md#moving-to-your-own-domain), step 6. |
| After a restore, a Road cannot be resumed | A restore holds every Road. | Close it, then pair with that Square again. |

## Website forms

| The post is answered | What it means | What to do |
|---|---|---|
| `400` | No `Idempotency-Key`, or it is not a UUIDv7 in its time window. Or the body is not JSON or a form post. | Make one UUIDv7 per submission and send the same one on each retry. |
| `401` | No key, a wrong key or a revoked key. | Check the `Authorization: Bearer` header on your site's server side. After a restore, make each form a new key. |
| `413` | The submission is too large. | The default limit is 16 KiB (`TS_INTAKE_MAX_BYTES`). |
| `429` | Too many this minute or today. | The defaults are 10 a minute and 500 a day for each form. |
| `503` | There is no room for more submissions, the room cannot be checked, or the Square is closed for a cutover. | Delete old submissions, shorten the form's retention, or free space on the volume. The room for stored submissions is `TS_INTAKE_MAX_STORED_BYTES`. |

The full table is in [Website forms](intake.md#the-api).

## Backups and restore

| What you see | What it means | What to do |
|---|---|---|
| The list of recovery points is empty | The first point is made a few minutes after the Square starts. | Wait, or run `recovery:now`. |
| You downloaded the recovery key and lost it | The Square hands the key out once. | The host keeps its own copy for its operator, at `/data/keys/recovery.key` inside the container. |
| The restore is refused for having no `/dev/shm` | The restore keeps the key in memory there. | Run the restore on a host with a writable tmpfs at `/dev/shm`. |
| The restore stopped part way | | If the script said it removed the volume it made, run the same command again. Otherwise name another new volume in `TS_VOLUME` and run it again. |
| A restore brought back website form submissions you had deleted | A recovery point holds submissions as they were when it was made. | They come back held. Release the ones to keep and delete the rest: [After a restore](intake.md#after-a-restore). |

## A local run from source

| What you see | What it means | What to do |
|---|---|---|
| `EPERM` when a test or the server opens the history | On native Windows, the history's flush of its new key file and folder to disk fails. | Run on Linux, or on WSL2 on Windows. |
| The tests fail to run on Node 25 | Node 25 is not supported by the locked test runner. | Use Node 24 LTS, the version CI and the image use. |
| The server starts but shows no owner screens | `TS_WEB_DIR` is not set. | Set it to the owner app that `pnpm build` made: `apps/web/dist`. |
| `TS_DATA_DIR must be set, to a directory outside the source tree` | The data folder has no default. | Export `TS_DATA_DIR`, as the README's Develop section shows. |
| The fixture agents are refused | Agents on loopback addresses are refused by default. | Add `TS_ALLOW_PRIVATE_AGENT_URLS=1` before you start the server and the worker. |

## Still stuck

- Search the [issues](https://github.com/LI-Vibes-LLC/tensorsquare/issues), or open one with the bug or question form. Use made-up data only: never paste a real key, token, password, name or address.
- For a security problem, do not open an issue. Use the repository's **Security** tab and choose **Report a vulnerability**. See [SECURITY.md](../SECURITY.md).
