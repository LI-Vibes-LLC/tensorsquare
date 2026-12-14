# TensorSquare in a container

Every deploy below is one command, `sh deploy/container/deploy.sh`, run in a clone of the release that `release.env`
names. It runs the preflight (this clone is that release, with nothing else in it), takes the Square's names from its
settings file, reads which release last ran on its volume, decides by one table, checks the new settings with the
release's own image, takes a pinned recovery point and copies it off the volume when the release changes, replaces the
Square, and checks that it is healthy and is the release, stopping at the first step that fails.

One image runs one Square: the Square server, its worker and its TensorBank, under a small supervisor. Everything it
keeps is on one volume. The systemd install (`deploy/install.sh`) still works and is unchanged; this is the other way.

**The systemd install's upgrades and its way back** are `deploy/promote.sh`'s, run as root on that host. One table
decides each switch and rollback, and `promote.sh table` prints it; every next step is printed as a whole command
("next: …").
- **No rollback below the floor.** The install records the highest count of migrations of any release that has
  started on this host, and a rollback is refused when the previous release knows fewer migrations than any release
  that has started on this host. The way past a migration is forward: prepare a fixed commit, then switch to it with
  its own `promote.sh`.
- **Two generations of pins.** Before anything stops, a switch keeps each Square's data as it was, as that switch's
  own pinned point, out of the rotation; the points from the last two switches are kept. Copying them off the host is
  an off-host copier you run (one is not in this repository yet).
- **A pin by copy, and its limit.** Where no pin run is possible (the release running isn't healthy, or an unfinished
  rollback is taken to a release with more migrations), the switch pins each Square's newest verified routine point by
  copy and says its stamp and age: writes since then aren't in it.

## Build and run

Build and deploy from a clone of `stable`, the branch that moves only after a release passes review (`git switch
stable`); the default branch carries work in progress. One command deploys; the first deploy adds `--first`, which
makes the volume:

```sh
sh deploy/container/deploy.sh vps ../release.env ../square.env --first    # the first deploy
sh deploy/container/deploy.sh vps ../release.env ../square.env            # every deploy after it
ENGINE=docker sh deploy/container/deploy.sh vps ../release.env ../square.env --first   # the same, with Docker
```

`../release.env` names the release in one line, `RELEASE_COMMIT=<its full commit>`, beside the clone. In the clone of
`stable`: `printf 'RELEASE_COMMIT=%s\n' "$(git rev-parse HEAD)" > ../release.env`.

`deploy.sh` runs on the engine's own machine: it checks the port and the Square's health there. An engine reached on
another machine (`CONTAINER_HOST` or `DOCKER_HOST` other than a local `unix://` socket, a `CONTAINER_CONNECTION`, a
`DOCKER_CONTEXT` other than `default`) is refused before anything is read: run `deploy.sh` on that machine instead.

`ENGINE=docker` runs it with Docker (the default engine is Podman). What has run with Docker: `deploy.sh`'s Docker
commands are checked in its tests, against a stand-in engine, and one fresh install of the first public release was run
end to end with Docker itself, on a GitHub Codespace (`deploy.sh vps --first`, then the first owner). What hasn't: the
drill (`deploy/test/container-drill.sh`, the image built and run with throwaway Squares) runs on Podman only, so an
upgrade, a restore and Compose have not been run with Docker itself. The drill's upgrade checks build the release
before this one (the commit before it, or
`DRILL_PREV_REF=<an earlier release's commit>`). On a repository's first commit there is none: they say so and fail, so
the drill fails as a whole (a stated limit), and every other check still runs and reports its own result. With Docker, every `podman` command in this guide is the same with `docker` in its place (`docker exec`,
`docker stop -t 30`), except Podman's own restart service and Compose settings, which Docker doesn't need.

- **The settings file** (`../square.env` here, outside the clone, one `NAME=value` per line) holds the settings below,
  at least `TS_PUBLIC_URL=https://square.example.org` (and `TS_TRUST_PROXY=1` behind a proxy), and the Square's two
  names:
  - `TS_VOLUME`, the volume its data lives on (required, no default: `TS_VOLUME=tensorsquare-data`, say);
  - `TS_CONTAINER`, its container (`tensorsquare` unless set).

  `deploy.sh` reads the file once, into a copy of its own. `PORT` (else `TS_PORT`) sets the port published on
  127.0.0.1 (default 8080); with Compose, set `PORT` (Compose publishes and passes `PORT`, never `TS_PORT`, and a
  deploy where the two disagree is refused before anything stops).
- **What it does,** stopping at the first step that fails:
  - the preflight: this clone is the release `release.env` names, with nothing else in it;
  - the image, built by `deploy/container/build.sh` from the commit's own files (`git archive`, then checked against
    the commit's tree), so nothing else in a checkout (an ignored backup, a key, a changed file) reaches a build; tagged
    only `localhost/tensorsquare:<commit>`, so an older release's image is still there for a rollback;
  - the commit the image carries (`/app/RELEASE`), read before any volume is mounted;
  - what is there: the volume `TS_VOLUME` names, the container `TS_CONTAINER` names and its volume, and which release
    last ran on that volume (`/data/RELEASE`, which every start and every restore writes; read with the new image, the
    volume mounted read only). A listing the engine can't give stops the deploy; it is never taken as "nothing there",
    and a volume the engine can't read is "couldn't read the volume", never "no release";
  - one table decides, before anything is stopped, removed, made or started, and the decision is printed as one
    `plan:` line (below);
  - the release's own image checks the new settings (its `settings` check, with no volume); a setting it refuses stops
    the deploy with the running Square untouched;
  - the port: free on this host, unless the Square being replaced holds it (`ss`); a port in use, or one that couldn't
    be checked, stops the deploy with the running Square untouched;
  - on an upgrade, a pinned recovery point taken with the running release, then copied off the volume into
    `../points/<container>/` beside the clone (`--points DIR` for another folder outside it), checked against the
    Square's own file and flushed, never replacing another file (Rolling back an upgrade);
  - the container replaced, 127.0.0.1 only, the capabilities below, restarted always;
  - the checks: the container on the settings file's volume (the one seen at the start), healthy at `/healthz` on the
    published port, the same container still running and never restarted (its start time too), `tensorsquare version`
    the release, and still the same container after.

  | The volume `TS_VOLUME` names | What the deploy does |
  |---|---|
  | doesn't exist | with `--first`, and only where no container of that name exists: makes it (labelled as this run's) and starts the Square on it; without: refused |
  | exists, with `--first` | refused |
  | says this release ran on it | starts the Square on it, replacing whatever holds the container's name (running, stopped or restarting); no pinned point |
  | says an older release ran on it (an ancestor of this one in the clone's history) | an upgrade: only while that release's Square runs on it, which takes the pinned point; otherwise refused, naming both ways out: bring that release up first (its `release.env`, the same command), or go back |
  | says a later release ran on it, or one the clone doesn't know | refused before any pin or stop: a deploy never goes back on a volume. The way back is step 4 of Rolling back an upgrade: the pin's copy restored with the release that made it, onto a new volume |
  | says no release, and holds a Square's data (a record, a restore's folder or a database) | refused: a restore stopped part way, or the mark was lost; run the restore again onto a new volume, or check it. Nothing says it may be removed |
  | says no release, holds none of a Square's data, and a deploy made it (its label) | refused, naming no removal: see Volumes a deploy refuses, below |
  | says this release, holds no record, and a deploy made it | refused, naming no removal: see Volumes a deploy refuses, below |
  | says no release, holds nothing, made by hand | refused |
  | its mark isn't a plain file, or it can't be read | refused ("isn't a plain file", "couldn't read the volume"), saying nothing about its data |

  A container of that name on another volume is replaced only with `--move`; its volume is kept, and named.
- **Starting over:** a first deploy starts a new Square only where no container of that name exists, and never with
  `--move`. To start over, give the new Square names of its own: a new `TS_CONTAINER` and a new `TS_VOLUME` (and its
  own `PORT` while the old one runs) in its settings file, and run the first deploy with `--first`. The old container
  and its volume are kept as they are: nothing is stopped or removed. Your proxy (and the address in
  `TS_PUBLIC_URL`) still reaches the old Square until you point it at the new `PORT`: do that before the new Square's
  setup link is used. What to do with the old Square and its volume: ask for help. On Railway and Fly, a new Square is
  a new service or app with its own volume (docs/hosting.md).
- **Volumes a deploy refuses.** A refusal never names a removal, and no volume is removed on one; what each one
  means, and what to do instead:

  | The refusal says | What it means | What to do |
  |---|---|---|
  | says no release, holds none of a Square's data, a deploy made it | a first deploy that stopped before its start finished | the release's own image looked at it (read only) for this refusal and found none of a Square's data on it. Keep it, and run the first deploy with `--first`, a new `TS_VOLUME` and a new `TS_CONTAINER` (Starting over); ask for help to clean it up |
  | says this release, holds no record, a deploy made it | either a first start that stopped before it finished (no owner yet), or a used Square whose record was lost | never remove it on the message alone: keep it. If the Square ever had an owner, restore a recovery point onto a new volume (Backups and restore). If it never had one, run the first deploy with `--first`, a new `TS_VOLUME` and a new `TS_CONTAINER` whenever a container of that name exists (Starting over) |
  | holds a Square's data but says no release | a restore that stopped part way, or a lost mark | run the restore again onto a new volume; never remove it |
- **A first deploy that fails** (a port taken at the start, an engine error, an interruption) takes back the volume it
  made, as long as no Square has finished its first start there (no record, so no owner can exist on it), and the
  container when it is on that volume, so the same command (with `--first`) runs again. Once the Square has finished
  its first start there, both are kept: see the container's log, put the cause right and run the same command without
  `--first`.
- **One deploy at a time, from one account on one machine:** a second deploy or restore of the same Square while one runs is refused
  (one lock sits beside its points, another is kept by the engine and the container's name, so two clones or two
  points folders still meet). The locks are the account's, on the machine the script runs on: run a Square's deploys
  from one account on one machine (on Fly too, where two first deploys of one new app from two machines wouldn't meet). Each lock is a folder holding its run's process id. A run stopped by a power cut or a kill leaves it,
  and the next run says so and names it: once you are sure no deploy or restore of that Square is running, delete
  that folder and run again.
- **A setting changed:** edit the file and run the same command again. The same release on the same volume: no new
  pinned point, and the same commit's image, built again from its cache.
- **Another volume:** set `TS_VOLUME` to it and run the same command with `--move`; the volume the Square was on is
  kept.

- **The address:** `TS_PUBLIC_URL` is required. It is the https address people and apps reach this Square at, and
  passkeys, invitations and record links are all built from it. An `http://127.0.0.1:…` address is accepted for a
  Square only this machine reaches. On Fly it may be left unset: the Square then uses the app's own address,
  `https://<app>.fly.dev` (Fly sets the app's name, which never changes).
- **The port:** the Square listens on `PORT` (set by hosts such as Railway and Fly), else `TS_PORT`, else 8080. It is
  the one public port, from 1024 up. The Bank listens only inside the container, on loopback.
- **HTTPS:** the container speaks plain HTTP. Put a proxy that holds the certificate in front of it (the host's own, or
  Caddy or nginx on a VPS), and set `TS_TRUST_PROXY` to the number of proxies in front (usually 1), so rate limits see
  each visitor's address. Unset, only a proxy on the container's own loopback is trusted. On Railway and Fly, set
  `TS_CLIENT_IP_HEADER` instead (their files below do): their proxies put the visitor's address in a header of their
  own, and counting proxies would give every visitor the same address.
- **Privileges:** the image starts as the container's root, so that the Square and the Bank can run as two separate
  users, neither able to read the other's files. The supervisor uses root only to prepare the volume and the keys
  and to start and stop the processes; the Square and the Bank run as their own users, with no capabilities.
  `deploy.sh` gives the container only what it needs (CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL) and
  `no-new-privileges`. Hosts that admit only images running as a non-root user aren't
  supported; Railway, Fly and a VPS are. Railway and Fly don't offer the capability list or `no-new-privileges`:
  there the supervisor has root's usual capabilities, and the Square and the Bank still run as their own users.
- **Starting and stopping:** the Square starts first; the Bank and the worker start once it is listening. On a stop
  the Square stops last, within seconds; give it 30 (`--stop-timeout 30`, `podman stop -t 30`). As with the systemd
  install, an agent call the worker is making when it stops is cut off. A stop that has to kill a process is reported
  as a failure.
- **Restarts:** if the Square, the worker or the Bank ends, the container stops the other two and exits; the host's
  restart policy starts it again (Railway and Fly do this; the Compose file and `deploy.sh` say `always`; keep it). A
  crash therefore means a container restart of some seconds, during which apps and browsers retry.
- **After the host reboots** (the owner's decision): with the default engine, rootless Podman, the Square does not
  start again by itself. Run the same deploy command: it starts the Square on its volume (the table's third row).
  With Docker, its service starts the container again at boot.
  - **Optional, once:** have Podman start it at boot. As root, `loginctl enable-linger <the user that runs Podman>`;
    then as that user, `systemctl --user enable --now podman-restart.service`. Podman's restart service starts every
    container whose policy is `always` at boot, which a Square's is. It is a change to the host, so it's yours to make.
  - The systemd install (`deploy/install.sh`) is the way to run a Square unattended on a VPS without this step.
- **One volume, at `/data`:** a start with no volume there (a folder on the container's own disk, or nothing) is
  refused before anything is written, so keys and data are never made where the next deploy would lose them. A second
  container started on the same volume stops at once. What the container can't tell about a host's disk: Limits on a
  host, accepted (below).
- **With Compose:** `sh deploy/container/deploy.sh compose ../release.env ../square.env` (the first time with
  `--first`): the same steps and the same table, through the engine's own Compose and `deploy/container/compose.yaml`;
  `PORT` sets the port on both sides. With Docker (`ENGINE=docker`), it runs `docker compose`: Docker's Compose plugin. The names are the settings file's: `deploy.sh` hands them to Compose as
  `TS_CONTAINER` and `TS_VOLUME`, the project is the container's name (so it takes no dot), and the volume is external:
  made by the first deploy, never by Compose. Compose reads the commit's own `compose.yaml`, taken when the run
  begins, never the clone's file. Before anything is pinned or stopped, Compose must read the settings file with it
  (it interpolates `$` and `${…}` in values), and the project must hold no container but the Square's own.
  - **What Compose sees:** `deploy.sh` runs it with an empty environment, apart from the engine's own variables (where
    the engine keeps its containers and how it reaches its service: `PATH`, `HOME`, `XDG_RUNTIME_DIR`, `TMPDIR`,
    `CONTAINER_HOST`, `CONTAINER_CONNECTION`, `CONTAINER_SSHKEY`, `CONTAINERS_*`, `DOCKER_*`), the release's commit
    and those two names. Compose's own switches set in your shell
    (`COMPOSE_PROFILES`, `COMPOSE_REMOVE_ORPHANS` and the like) don't reach it, and neither do values a settings
    file's `${…}` would take from your shell.
  - **Which Compose:** with Podman, `podman compose` runs the first Compose program it finds, in the order of
    `compose_providers` in Podman's `containers.conf`. Docker's Compose plugin comes before `podman-compose` in
    Podman's own list, and needs Podman's API socket. On a host with both, name the one you use: under `[engine]` in
    `~/.config/containers/containers.conf`, `compose_providers = ["podman-compose"]`. `podman compose version` says
    which one runs.

## The first owner

Once it is running, ask the Square for a one-time setup link, from the host's operator console, inside the running
container (`<container>` is the settings file's `TS_CONTAINER`, `tensorsquare` unless set; the same in every command
below):

```sh
podman exec <container> tensorsquare owner:invite      # Docker: docker exec; Fly: fly ssh console; Railway: the service's SSH command
podman exec <container> cat /data/keys/owner-invite-….txt   # the file it names
podman exec <container> rm /data/keys/owner-invite-….txt
```

- **Where it shows:** nowhere but that file. The commands whose output is a secret (`owner:invite`, `owner:reset`,
  `agents:adopt`) write it to a new file under `/data/keys`, readable by the container's root only, and print the
  file's full path with the commands that read and delete it (their `<container>` is yours), however they are run, so a
  log never holds the secret. Use that path once, as printed: read the file, then delete it.
- **How it works:** it works once, for 72 hours, and only while the Square has no owner. A new one replaces it.
- **`owner:create`** (which asks for a password at the terminal) isn't offered in the container: the link makes the
  account in the browser.
- **Using it:** opening it reserves nothing: whoever first finishes setup with it makes the owner account. Send it
  privately and keep it private until setup is done; if anyone else may have seen it, make a new one (`owner:invite`
  again), which replaces it.

## What is on the volume

| Folder | Holds | Owner |
|---|---|---|
| `/data/square` | the Square's databases, its signed history and its own keys | the Square's user (`tsq`), 0700 |
| `/data/bank` | the Bank's database, originals and settings | the Bank's user (`tsb`), 0700 |
| `/data/keys` | the vault key, the key the Square shares with its Bank, the Bank's connector and backup keys, the recovery key, and `manifest.json` (the record that the first start completed) | the container's root, 0700 |
| `/data/recovery` | recovery points (below) | the container's root; the Square's group may read the sealed points (0750), which the owner fetches from Settings. A point being made is put together in a root-only `.work-*` folder there (0700, with the keys it seals) for the seconds it takes, then removed |

**Keys are made once.** On the first start, on a volume with nothing on it yet, the supervisor makes every key (the five above and
the Square's own three), has the Square and the Bank create their databases, and then writes `keys/manifest.json`:
the record that the first start completed. After that no key is ever made: the supervisor checks on every start
and CLI run that every folder, key (each in its proper form) and database (with its tables) is there; the Square and the Bank
themselves refuse to make a key, or to create a database, in the container. If one is missing, the container stops,
names it and changes nothing. A volume that holds data but no record is never set up afresh. For copies kept
elsewhere: The recovery key (below).

If the very first start is interrupted while the databases are being created (before the record is written), the
next start refuses the volume: keep it. Start a new Square on a volume of its own (Starting over; on Railway and Fly,
docs/hosting.md), or restore a recovery point onto a new volume (Backups and restore); ask for help with this one.

What the check can't tell: whether a set of keys copied in by hand from another volume belongs with this volume's
data. Don't mix volumes' keys. Keep this volume: restore a recovery point onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly); ask for help with this one (Backups and restore,
below).

## Settings

Only these reach the Square and the Bank from the container's environment; anything else is ignored, and an empty
value counts as unset:

| Setting | Meaning |
|---|---|
| `TS_PUBLIC_URL` | The Square's address (required; on Fly, unset means `https://<app>.fly.dev`) |
| `PORT`, `TS_PORT` | The public port (default 8080) |
| `TS_HANDLE` | The Square's handle (default `square`) |
| `TS_TRUST_PROXY` | Proxies in front: 1, 2 or 3. Unset: only one on the container's loopback |
| `TS_CLIENT_IP_HEADER` | Instead of `TS_TRUST_PROXY`, behind a host's own proxy: `fly-client-ip` on Fly, `x-real-ip` on Railway. The visitor's address is that header when it holds one address; `X-Forwarded-For` is then ignored. Only behind that host's own edge, which sets the header: never publish the container's port any other way, or a visitor could write it |
| `TS_PASSKEY_RP_ID`, `TS_EXTRA_ORIGINS` | Passkey domain, and extra addresses the owner signs in from |
| `TS_GOOGLE` | `on` to offer Google connections |
| `TS_HALL` | TensorHall is included and on; `off` removes it (its screens and tools; the owner can also switch it off in Settings) |
| `TS_TIMESTAMPS` | `on` to timestamp the history publicly (OpenTimestamps: an outside service). Off by default |
| `TS_RETENTION_DAYS` | History kept before it is condensed (default 30) |
| `TS_RECOVERY_MINUTES` | Minutes between recovery points, 5 to 1440 (default 30; read by the supervisor) |
| `TS_INTAKE_MAX_BYTES`, `TS_INTAKE_PER_MINUTE`, `TS_INTAKE_PER_DAY`, `TS_INTAKE_MAX_STORED_BYTES` | The site intake's limits (`docs/intake.md`); out of range, the Square refuses to start |
| `TB_VECTORS` | `on` for search by meaning in the Bank (below). Off by default: keyword search |

**Search by meaning:**
1. Download the Bank's local embedding model (about 0.5 GB, from the model's public host) into the volume:

   ```sh
   podman exec <container> tensorsquare bank models:fetch
   ```

2. Add `TB_VECTORS=on` to the settings file and run the deploy command again. The model takes about that much more
   memory.

Keyword search needs none of it.

**History custody:** the container sets `TS_CUSTODY=host` itself (outside the container, set it explicitly: a Square with
none set reports "Witnessed" even with no witness behind it, a stated limit): Settings and Activity say "Signed history stored on this
host". What that means and how to keep proof elsewhere (exports, public timestamps) is in `docs/hosting.md`, "Your
history: stored on this host", the one place it is said.

## Health

`/healthz` answers `{"ok":true}` only while the Square answers, the worker has run within the last minute, and the
Bank answers. Otherwise it answers 503 with `{"ok":false}`; when the worker or the Bank stops answering (or comes
back), the container's log says which. The image's health check uses it. A process that ends stops the container, and
the host's restart policy takes over.

A host's own health check is answered whatever name it arrives under (Railway's comes as `healthcheck.railway.app`,
Fly's over its private network); every other address still answers only under the Square's own name.

The worker's last run is read by the clock. If the host's clock jumps forward by more than a minute, health answers 503
until the worker next runs (seconds); if it is set back by more than a minute, until the clock has caught up with the
worker's last recorded run.

## On Railway and Fly

**Not yet tested on either:** their files follow each host's documentation, but no Square has been deployed and run
there yet. Of the ways to host it, the tested route is a VPS, with the container (above); the systemd install is for
installs that already run it.

The same image runs on both, from this repository's `Dockerfile`:
- **Railway:** `deploy/railway/README.md`, the template's settings (one service, a volume at `/data`, the health
  path, the variables).
- **Fly:** `fly.toml` at the top of the repository, an ordinary Fly app with a volume at `/data`.

On both, the first owner's link comes from the host's own console (Railway: the service's own SSH command, its
README says how; Fly: `fly ssh console`), as above. Then
`docs/first-job.md` is a first job with two real AI apps.

## Backups and restore

**Recovery points.** A few minutes after it starts, and then every 30 minutes (`TS_RECOVERY_MINUTES`, from 5 to 1440),
the container takes a recovery point:
1. the Bank's own backup;
2. the Square's own backup, each by its product;
3. the pair with its keys, sealed into one file under `/data/recovery`, which keeps the newest 48.

The format is the one the systemd install's `deploy/recovery.sh` writes, so either install's tools open it. A point
that can't be made is logged; the Square keeps running. To take one now (before an upgrade: Rolling back an upgrade,
below, says what to keep):

```sh
podman exec <container> tensorsquare recovery:now
```

**The recovery key.** Points are sealed under `/data/keys/recovery.key`, made at the first start. Without it a point
can't be opened. The owner downloads it once from Settings → Recovery points (after a fresh proof of who is signed in);
after that the Square no longer holds a copy. The host keeps its own, for its operator:
`podman exec <container> cat /data/keys/recovery.key`.
- **Copies off this host** (this is the one place the guides say it; the others point here): keep the recovery key in
  a password manager, then delete the downloaded key file (it lands in your downloads folder, beside the points you
  download). Now and then, download a point from Settings → Recovery points and keep it somewhere else, apart
  from the key: the two together open everything in it. Never copy `/data` itself: a raw copy holds the keys beside
  what they open, plan sign-ins included, and putting one back skips what a restore does (voiding the copy's sign-ins,
  keys and work in flight).
- **Where points live:** on the same volume as the Square, so they protect against mistakes, not against losing the
  volume (that is what the copies above are for). Until the owner downloads the key, the Square holds that one copy
  of it, so it could open its own points (and the Bank's keys inside them); after the download it can only hand out
  sealed files.
- **One key per Square:** the first-start record (`keys/manifest.json`) names the key the volume was made (or
  restored) with. Every start, and every point before it seals or prunes, checks the key against it. A different key
  is refused rather than starting a second lineage.
- **The container stays responsive while a point is made:** each point is made by its own process, so the supervisor
  can still stop the Bank at once if the Square exits. It logs an error if its own loop is ever held up for more than
  a quarter of a second.

**Restore onto a new, empty volume**, with the release's own image, in a clone of the release `release.env` names (on
a machine of your own: Railway and Fly run no restore, docs/hosting.md).
First set `TS_VOLUME` in `../square.env` to a new volume's name (`tensorsquare-restored`, say), then:

```sh
sh deploy/container/deploy.sh restore ../release.env ../square.env ../points/<container>/20261122T030000Z.pinned.tar.gpg
```

It asks for the recovery key: paste it from your password manager, then Enter (it isn't shown; piped in, it is read
from standard input). The restored volume then says this release ran on it. Then deploy on it:
`sh deploy/container/deploy.sh vps ../release.env ../square.env` (with Compose, `compose` in place of `vps`), adding
`--move` when a container of that name is on another volume (the restore says which); the volume the Square was on is
kept. `../points/<container>/` is the folder beside the clone that `deploy.sh`
copies each pinned point into, and where you keep downloaded points, apart from the key; it stays outside the clone,
so the preflight passes.
- **The key file:** `deploy.sh` writes the key into a private folder of its own (0700, readable by its owner only; in
  memory under `/dev/shm`, which must be a writable tmpfs: a host without one is refused) and removes that folder whether the restore passes or fails; the
  volume must be new. The restore makes it labelled as its own; if the restore fails or is stopped part way, it removes
  that volume (only when the label is its own and the volume doesn't yet say the release) and says so, so the same
  command can run again; the point is never touched. The Bank's restore runs as its own user in the same container, so any other key file is refused and
  nothing is changed. The key comes from your password manager for the restore: keep `recovery.key` off the host except
  while you restore, and delete it from there afterwards (if you saved it as a file). Never put it in the folder the
  points are in.
- **Either install's key:** a key from the systemd install (`deploy/recovery.sh key-init`, 43 characters with no `=`)
  opens its bundles here too, as given; don't add padding.
- **The bundle must hold both of the Square's databases;** a restore never makes one. Both are checked read-only
  (an SQLite file with a schema), and the Square's backup against its own manifest, its history against its custody
  and the bundled vault key against what it sealed, before any product opens anything.

**What the restore does:**
- It opens the bundle and checks every file against its manifest.
- The Bank goes back through the Bank's own restore, as a lost bank: paused, every app, device and connector
  credential revoked, collectors off. Work that was handed out when the point was made is withdrawn, never run again,
  because it may already have run and been paid for.
- The Square's copy is voided before anything listens. The copy is older than now, so whatever was withdrawn in
  between still looks live in it:
  - sign-ins, passkeys and recovery codes are gone;
  - agents' keys, apps' sign-ins and helpers' pairings are revoked;
  - invitations are void;
  - every Road is held: nothing crosses it either way, and it can't be resumed. Close it, then pair with that Square
    again, both owners approving afresh. If the other Square still holds a Road with this one (a second restore of
    the same point, say), a new invitation from it replaces that Road there: its card says so, and it is in history;
  - every request not finished ends; endpoints, wake-ups and schedules are off, and so are the Hall's loops (a run
    in progress ends), everything of the Hall's not finished, the answer monitor and the plan's background use;
  - connections need testing again, and the Hall's dollar budget is unset;
  - feeds are paused and Presence is in Stealth;
  - the Square is paused.
- **Signing in afterwards:** the Square starts signed out, and the copy's password and authenticator code open
  nothing. The operator gives the owner a reset link (`podman exec <container> tensorsquare owner:reset --confirm
  <username>`, which writes the link to a root-only file, as `owner:invite` does), and the owner sets a new password
  and authenticator.

**If the restore stops part way** (a crash, a full disk), nothing on the volume starts: an ordinary start refuses while
`/data/.restore` is there.
- **Stopped before putting files in place** (almost always): if `deploy.sh` said it removed the volume it made, run
  the same command again. Otherwise (it kept the volume and said so, or `deploy.sh` itself was stopped), name another
  new volume in `TS_VOLUME` and run the restore again. It starts over from the bundle.
- **Stopped while putting them in place** (four renames on the volume, a few milliseconds): the volume can't be used.
  Every start and every restore refuses it, changing nothing. Name a new volume in `TS_VOLUME` and run the restore
  again: the restore makes the new volume itself.

**Rolling back an upgrade** (the one place the guides say it; host files point to their column): before a new image
runs, a pinned point is taken with the old one, and a copy is kept off the volume. On a VPS, under Compose and on Fly,
`deploy.sh` does both in the deploy itself, before it replaces anything, and only when the release changes: a settings change on
the same release keeps the pin its upgrade made. On Railway, you do both before you move the branch your service
deploys (your own, never this repository's `stable`: `deploy/railway/README.md`). A pinned point stays
out of the rotation (the newest 48) until the next pinned one replaces it; Settings → Recovery points marks it "kept
before an upgrade". The copy is what a rollback uses, so keep it apart from the recovery key (The recovery key,
above).

| Step | VPS | Compose | Railway | Fly |
|---|---|---|---|---|
| 1. Pin a point with the old image, and copy it off the volume | step 2's command does both before it replaces the Square, and only while the old release's Square runs (else it refuses): it pins with that release, copies the file into `../points/<container>/` beside the clone and checks the copy against the Square's own, or stops with nothing replaced | step 2's command does both before Compose replaces the Square, as on a VPS | `<ssh> -- tensorsquare recovery:now --pin`, then download that point from Settings → Recovery points ("kept before an upgrade"), apart from the key, before you move your branch | step 2's command does both before it deploys, as on a VPS (`../points/<app>/`) |
| 2. Deploy the new image | `sh deploy/container/deploy.sh vps <new release.env> ../square.env` | `sh deploy/container/deploy.sh compose <new release.env> ../square.env` | move your own branch to the new release's commit of `stable` (`deploy/railway/README.md`, Before each new image): Railway deploys that commit | `sh deploy/container/deploy.sh fly <new release.env> <your app>` |
| 3. Keep the copy apart from the key | the file step 2 names (`../points/<container>/<point>.pinned.tar.gpg`): keep it there or with your other copies, never beside the key | as on a VPS | the download from step 1, the same way | as on a VPS |
| 4. Go back | set `TS_VOLUME` in `../square.env` to a new volume's name; `sh deploy/container/deploy.sh restore <old release.env> ../square.env ../points/<container>/<point>.pinned.tar.gpg`, then `sh deploy/container/deploy.sh vps <old release.env> ../square.env --move` (`--move` because the container is still on the upgraded volume; without a container of that name, leave it out: the restore says which) | as on a VPS, with `sh deploy/container/deploy.sh restore <old release.env> ../square.env ../points/<container>/<point>.pinned.tar.gpg`, then `sh deploy/container/deploy.sh compose <old release.env> ../square.env --move` (`--move` as on a VPS) | not on this host: restore the downloaded point onto a fresh Square with the VPS column's step 4, on a machine of your own | not on this host: as on Railway, with the copy from step 2 |

**Moving to a new release** (step 2): in your clone of `stable` (a full clone, not a shallow one: the upgrade check
reads its history), `git pull`. Keep the old `release.env` for going back (`mv ../release.env ../release.old.env`), and
write the new one from the clone: `printf 'RELEASE_COMMIT=%s\n' "$(git rev-parse HEAD)" > ../release.env`. Then
run step 2's command, without `--first`. On a VPS, under Compose and on Fly, it takes and copies the pinned point itself
(step 1); on Railway, pin the point and download it, apart from the key, before you move your branch.

Each command runs in a clone of the release its `release.env` names: going back, the same clone switched to the old
release, so its own `deploy.sh`, preflight and restore meet what the new one left. The point is restored with the
release that made it (the old one), never deployed over the upgraded volume: an older release's `deploy.sh` refuses a
volume a later release ran on. A restore uses that release's own
image (a restore with the new image would upgrade the restored databases, which the old one then refuses). Going back
asks nothing of the failing release: the volume it ran on is kept whole, and named. Anything done after the point is
lost.

**A point is two snapshots, seconds apart, not one moment.** The Bank is backed up first, then the Square; each is
consistent in itself, and the point records the gap between them (`skew_seconds`). Unlike the systemd install, the
container does not hold the Square's writers during that gap: freezing a process that might be holding the database
open would stall the Square's own backup.

**What a restore of such a point can show.** Anything that crossed from the Square to the Bank during the gap is in the
restored Square but not in the restored Bank:
- History summaries the Square had delivered are queued again by the restore, and the Bank files a repeat only once.
- The Square resends its roster of agents.
- An answer an agent sent the Bank in those seconds may be missing; ask for that work again if it matters.

Nothing goes the other way: the Bank's half is the older one.

**Limits of recovery, accepted** (each a deliberate choice, not a defect to be found again):
- **A stop while the restored files are being put in place** means a new volume (above).
- **A Bank original damaged before its backup:** a point checks the Bank's archive against its seal (the header and
  the HMAC over the whole archive), not each original against the hash it was stored with. An original already
  damaged on the disk would go into the point as it is.
- **A recovery key file deliberately owned by a product's user** on the host is refused (above), but the restore
  can't tell every way a host may map users into the container.
- **Storage damaged between two attempts at a restore:** the second attempt starts over from the bundle, so only the
  bundle and the key matter.
- **Cross-install restore, one direction:** a bundle from the systemd install (`deploy/recovery.sh`) restores into a
  container, with its own key as given. A container's point restored under systemd is not supported.
- **systemd recovery** (`deploy/recovery.sh`) is checked by its stubbed harness (`deploy/test/restore-harness.sh`),
  not on a host: the drilled restore path is the container.
- **A restored Square writes about itself while paused:** its history summaries and the Hall's weekly report queued
  for its own Bank, the Hall's statistics and suggestions, and the Hall tidying the threads of bench runs the restore
  ended. Nothing is spent and nothing acts. The one thing that can go out: with `TS_TIMESTAMPS=on` (off by default in
  the container), the worker keeps timestamping history while paused, which sends a hash and nothing else.
- **A clock set back between two upgrades** (QC-j1-r2-10): a point is named by its snapshot time, and a new point's
  reconcile keeps the pinned point with the newest name. If the host's clock was set back between two pinned points
  and an interruption left both, the earlier upgrade's pin can be the one kept. The copy `deploy.sh` makes of each pin
  in `../points` before its upgrade (Rolling back an upgrade) doesn't depend on the clock: keep it apart from the key.
- **A delivery or a change caught in flight at the point:** a Road message being sent is marked "may not have crossed",
  and a change that was running is marked `unknown`: check with the other side before doing either again.

**Limits on a host, accepted** (each a deliberate choice, not a defect to be found again):
- **Two machines with one host name** (a cloned image) and a Docker socket forwarded from one to the other pass the
  engine's host-name check (QC-j1-r9-9). The deploy then stops at the health check, unless a Square answers on the
  same port on the machine the script runs on. Give each machine its own host name. Docker is not drilled.
- **A disposable disk mount** can't be told from a volume inside the container. Give it a named volume (the host's
  own, or `-v name:/data`); the proof that it persists is a redeploy that keeps the owner and the records.
- **A volume mounted over a tmpfs at `/data`** is refused, as a tmpfs alone is.
- **Points on the volume last 48 intervals** (about a day by default), an unpinned manual one included; the pinned
  pre-upgrade point stays until the next pinned one (Rolling back an upgrade). Only one pinned point is kept on the
  volume, so two upgrades in a row leave the second's there; each upgrade's copy in `../points` stays.
- **A push by someone else** to the branch a service deploys from deploys without a point; the loss is bounded by the
  last scheduled point.
- **A host's own snapshot or disk copy** made outside these files holds the keys beside what they open (plan sign-ins
  included), and putting one back skips the restore's rules. Fly's scheduled snapshots are off in `fly.toml`; take no
  others.
- **The first-deploy address check** shows separate rate-limit buckets, not whose address each is.
- **No rollback in place on Railway or Fly** (the owner's decision): neither runs the image's `restore` against files
  you supply, so the pinned point's copy (downloaded on Railway, copied by `deploy.sh` on Fly; kept apart from the key)
  is restored onto a fresh Square on a machine of your own to go back (Rolling back an upgrade, step 4).
- **On hosts that build (Railway, Fly), the commit is checked only after the start** (the owner's decision): the host
  builds the image, so `tensorsquare version` (the `--running` check), and on Railway the deployment's commit in its
  dashboard, is the first look at what runs.
- **On Railway, a variable of your own can misstate the commit** (the owner's decision): an image built from a checkout
  with no `RELEASE` file takes Railway's own commit variable (`RAILWAY_GIT_COMMIT_SHA`), and a service variable by that
  name would replace it. Check the deployment's commit in Railway's dashboard too.

## Not in the container yet

- An automatic pinned point before an upgrade on Railway: the owner or operator takes it (`recovery:now --pin`,
  Rolling back an upgrade, above). On a VPS, under Compose and on Fly, `deploy.sh` takes it.
