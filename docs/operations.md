# Operations: keep a Square running

This page is for the person who runs the server. It covers the routine jobs: checking health, reading logs, keeping backups, upgrading, and the commands you run on the host. It links to the full procedure for each job and does not repeat it.

The commands are for a Square on your own VPS, in the container. They run on the VPS, in your clone, with `release.env` and `square.env` beside the clone. The container is named `tensorsquare` unless `TS_CONTAINER` says otherwise. With Docker, type `docker` in place of `podman`.

## A routine

| When | What to do | Where it is described |
|---|---|---|
| After setup, once | Download the recovery key and store it in your password manager | [Quickstart](guides/quickstart.md), step 15 |
| Now and then | Download a recovery point and keep it off the host, apart from the key | [Keep a recovery point off the host](guides/user-guide.md#keep-a-recovery-point-off-the-host) |
| Now and then | Make an export of your history and keep it off the host | [Your history](hosting.md#your-history-stored-on-this-host) |
| When a release comes out | Upgrade | [Upgrades](guides/user-guide.md#10-upgrades) |
| After the VPS reboots | With Podman, run the deploy command again | [After the host reboots](container.md#build-and-run) |

## Check health

```sh
curl -fsS http://127.0.0.1:8080/healthz
```

You should see: `{"ok":true}`. If you set `PORT`, use that port in place of `8080`.

The answer is `{"ok":true}` only while the Square server answers, the worker has run within the last minute, and the Bank answers. Otherwise it is 503 with `{"ok":false}`, and the container's log says which part stopped answering.

To see which release runs:

```sh
podman exec tensorsquare tensorsquare version
```

It prints the commit the image was built from, and the image's name.

In the owner's app, **Settings > This Square** shows its version and how it is running: requests, the worker's loops, what is waiting, and the size of the databases. These are counts and times only. The same figures come from the command line:

```sh
podman exec tensorsquare tensorsquare metrics
```

## Read the logs

The Square server, the worker, the Bank and the supervisor all write to the container's log, one JSON object per line.

```sh
podman logs --tail 200 tensorsquare
```

What you will find there:

| Line | Meaning |
|---|---|
| `"msg":"http"` | One request: its method, the first part of its path, the status and the time taken. Ids and tokens are never logged. Health checks are left out. |
| `"component":"supervisor"` | The supervisor: a start, a stop, a setting it refused, or a recovery point that could not be made. |
| `"msg":"health: not answering"` | The worker or the Bank stopped answering the health check. The line's `part` says which. `"health: back"` follows when it returns. |
| `"msg":"worker started"` | The worker began, with the Square's handle and its custody kind. |

A message names the setting that is wrong, never its value. The command-line tool never prints a secret: see [Commands](#commands).

## Backups

A recovery point is a sealed backup of the Square and its TensorBank, with their keys, in one file. The container takes one a few minutes after it starts, then every 30 minutes (`TS_RECOVERY_MINUTES`), and keeps the newest 48 under `/data/recovery`.

Three things to remember:

- **Recovery points live on the same volume as the Square.** They protect against mistakes, not against losing the volume. Keep a downloaded point somewhere else.
- **A point cannot be opened without the recovery key.** Keep the key in a password manager, apart from the points.
- **Never copy `/data` itself.** A raw copy holds the keys beside what they open, and putting one back skips what a restore does.

To take a point now:

```sh
podman exec tensorsquare tensorsquare recovery:now
```

With `--pin`, the point is kept out of the rotation until the next pinned one. On a VPS, with Compose and on Fly, an upgrade takes a pinned point by itself.

The procedures:

- [Keep a recovery point off the host](guides/user-guide.md#keep-a-recovery-point-off-the-host)
- [Restore a recovery point onto a new volume](guides/user-guide.md#restore-a-recovery-point-onto-a-new-volume)
- [Backups and restore](container.md#backups-and-restore) in the container guide: what a restore does, and its limits

A restored Square comes back paused and signed out. Agents' keys, apps' sign-ins and website form keys are void, and every Road is held.

## Upgrades and going back

An upgrade is the same deploy command, run on the new release. Before it replaces anything, the script takes a pinned recovery point with the old release and copies it into `../points/<container>/`, beside your clone.

- [Move your Square on a VPS to a new release](guides/user-guide.md#move-your-square-on-a-vps-to-a-new-release)
- [Rolling back an upgrade](container.md#backups-and-restore): the container guide's four-step table

A deploy never goes back on a volume. To go back, restore the pinned point onto a new volume with the release that made it.

Each release's image is tagged `localhost/tensorsquare:<commit>`, so an older release's image is still on the host for a rollback.

## Change a setting, restart, stop

| To do this | Run |
|---|---|
| Apply a changed setting | Edit `../square.env`, then `sh deploy/container/deploy.sh vps ../release.env ../square.env` |
| Start after a reboot (Podman) | The same command, with no flag |
| Stop the Square | `podman stop -t 30 tensorsquare` |
| Move to another volume | Set `TS_VOLUME`, then the deploy command with `--move` |

The settings are listed in the [Configuration reference](configuration.md). Run one deploy or restore at a time, from one account on one machine.

To have Podman start the Square at boot, the container guide has an optional one-time step, under [After the host reboots](container.md#build-and-run).

## History

Every change in your Square is written to a signed, append-only history.

- **Activity > Verify** checks the history on the host as it is now.
- **Settings > Export** makes an export to keep off the host. Comparing two exports is described in [Your history](hosting.md#your-history-stored-on-this-host).

From the command line:

```sh
podman exec tensorsquare tensorsquare history:verify
podman exec tensorsquare tensorsquare history:status
```

`history:verify` recomputes the chain and compares it with custody. It exits 0 when the history verifies. `history:status` says how far the history is behind its custodian.

## Commands

Run each as `podman exec tensorsquare tensorsquare <command>`.

| Command | What it does |
|---|---|
| `version` | The commit this image was built from, and its name. |
| `owner:invite` | A one-time setup link for the first owner. It works once, for 72 hours, and only while the Square has no owner. |
| `owner:reset --confirm <username>` | A one-time reset link for the owner. Using it sets a new password and authenticator, makes new recovery codes, and removes every passkey and signed-in session. Check who is asking first. |
| `sessions:end` | Signs out every browser. |
| `recovery:now` | Takes a recovery point now. `--pin` keeps it until the next pinned one. |
| `metrics` | How the Square is doing, as JSON. Counts and times only. |
| `history:verify` | Checks the history chain against custody. |
| `history:status` | How far history is behind its custodian. |
| `bank models:fetch` | Downloads the model for search by meaning (about 0.5 GB) into the volume. |
| `agents:adopt <id> <name> <vendor>` | After a standalone TensorBank was moved in: gives one of this Square's agents the id of an agent the Bank already knew. |

**Commands whose output is a secret** (`owner:invite`, `owner:reset`, `agents:adopt`) write it to a new file under `/data/keys`, readable by the container's root only. They print the file's full path, with the commands that read it and delete it. Read the file once, then delete it.

**Not available in the container:** `owner:create` (use `owner:invite`), `worker:once`, `fixtures:serve` and `restore`. The running service does that work, and a restore is `deploy.sh restore`.

## The systemd install

The systemd install is for installs that already run it. Its guide for a fresh VPS is not written yet. Its tools are in `deploy/`, and each script's header says how to run it:

| Script | What it is for |
|---|---|
| `deploy/bin/tensorsquare` | The command-line tool for one Square: `sudo tensorsquare <handle> <command>`. |
| `deploy/promote.sh` | Upgrades and the way back. `promote.sh table` prints the table every switch and rollback is decided by. |
| `deploy/recovery.sh` | Recovery points and their off-host copy for one Square. |

Under systemd, each service's log lines go to the journal (`journalctl -u <unit>`).

## Next

- [Troubleshooting](troubleshooting.md): what to do when something fails
- [The container guide](container.md): the full reference for deploys, backups and restore
