# TensorSquare on Railway

This folder is the Railway template's definition of record: what the template holds, setting by setting. The same image
runs on Fly (`fly.toml`) and on any VPS (`deploy/container/compose.yaml`); `docs/container.md` covers all three.
Settings were checked against Railway's documentation on 22 Nov 2026.

**Not yet tested on Railway:** this template follows Railway's documentation, but no Square has been deployed and run
there yet. Of the ways to host it, the tested route is a VPS (`docs/container.md`).

**Which release runs, and when it changes:** the release is named once, in `release.env`, beside a clone of it where
`sh deploy/preflight.sh ../release.env` passes. Railway builds, and deploys again, whatever the branch your service is
connected to points at. Connect it to a branch only you move, never to this repository's `stable` itself: in your own
fork of this repository, a branch such as `deploy`, set to a release commit of `stable`. A new release then reaches your
Square only when you move that branch, after pinning a point with the release running and downloading it, kept apart
from the key (Before each new image, below), never before. After each deploy,
`<ssh> -- tensorsquare version | sh deploy/preflight.sh ../release.env --running` must pass (`<ssh>`: After it deploys,
below).

Railway's `railway.json` and `railway.toml` are deprecated, and Railway stops reading them on 1 Dec 2026, so there are
none here. A template is made in Railway's dashboard. `.railway/railway.ts` holds the same settings as Railway
Infrastructure as Code, for anyone who prefers the CLI: it can set up the project that a template is then made from.

## The template

**One service, "TensorSquare":**
- **Source:** this repository's `stable` branch, which moves only after a release passes review, given as its own
  address, `https://github.com/<owner>/<repository>/tree/stable` (a plain repository address picks the default branch,
  which carries work in progress). Railway builds the `Dockerfile` at its root, which it finds on its own. No build or
  start command: the image's own entrypoint starts everything. That address is where the template starts, never what
  a Square runs on: a service deployed from a template stays attached to the template's repository (Railway's
  documentation, Deploy a Template). **Before the first owner** (After it deploys, below), make its source your own:
  1. In the service's settings, under Source, **Upstream Repo → Eject**: Railway makes a copy of the repository in
     your GitHub account.
  2. In a clone of that copy, make the branch `deploy` at the release's commit of `stable`. A fresh clone has only
     `origin` (your copy), so add this repository as `upstream` once:
     `git remote add upstream https://github.com/LI-Vibes-LLC/tensorsquare.git`. Then `git fetch upstream stable`,
     and `git push origin <the release's commit>:refs/heads/deploy`.
  3. Set the service's source branch to `deploy` (Which release runs, above).

  Until the source is your own branch, the service has no owner and nothing on its volume to lose; once it is, a new
  release reaches it only when you move `deploy` (Before each new image). Railway offers a template's updates for you
  to apply (Template Updates): never apply one. It would deploy before you have pinned a point and downloaded it, kept
  apart from the key.
- **Variables**, each with the description the template shows:

  | Variable | Value | Description |
  |---|---|---|
  | `TS_PUBLIC_URL` | `https://${{RAILWAY_PUBLIC_DOMAIN}}` | This Square's address. Leave it as it is: Railway fills in the service's public domain. With a domain of your own, set it to `https://` and that domain (passkeys and app sign-ins are tied to the address, so set it before you add them, or see the address-move guide). |
  | `TS_CLIENT_IP_HEADER` | `x-real-ip` | Where the visitor's address comes from: Railway's edge sets X-Real-IP. Leave it. |
  | `TS_HANDLE` | *(optional)* | This Square's handle, lower case (default `square`). |
  | `TS_HALL` | *(optional)* | TensorHall is on; `off` removes it. |
  | `TS_TIMESTAMPS` | *(optional)* | `on` to timestamp the signed history publicly (an outside service). Off by default. |
  | `TB_VECTORS` | *(optional)* | `on` for search by meaning in the Bank, after downloading its model (about 0.5 GB on the volume and that much more memory: `docs/container.md`). Off by default. |

  There are no secrets to generate: every key is made on the volume at the first start, and never again.
- **Settings:**
  - Healthcheck path `/healthz`. It answers only when the Square, its worker and its Bank are each alive. The default
    timeout (300 s) covers the first start.
  - Public networking: HTTP, with a generated domain. Railway sets `PORT` and the Square listens on it.
  - Replicas: 1. A volume can't be used with more, and a Square is one instance.
  - Draining time (Settings → Deploy → Teardown, `drainingSeconds`): **40 s**. Railway's default is 0 s, which would
    kill the Square's processes mid-stop; the supervisor stops them in turn, within 10 s each.
  - Restart policy: Railway's default, On Failure. If the Square, its worker or its Bank ends, the container exits and
    Railway starts it again.
- **Volume:** attached to the service, mount path **`/data`**. Everything the Square keeps is there: its keys, its
  databases and its recovery points. A start without a volume at `/data` is refused.
  - **Size:** Railway's Free and Trial plans give 0.5 GB; Hobby gives 5 GB. 0.5 GB is tight once there are recovery
    points, and too small for search by meaning.

**Overview** (Railway's outline for a template page):

> # Deploy and Host TensorSquare with Railway
>
> TensorSquare is a home for your AI agents: they share one memory (its Bank), hand work to each other, and what they
> send each other waits for your approval where you choose. ChatGPT, Claude and other apps connect to it over MCP. One
> person's own instance, on one volume.
>
> **Not yet tested on Railway:** this template follows Railway's documentation, but no Square has been deployed and
> run on Railway yet. Of the ways to host it, the tested route is a VPS (the container guide, `docs/container.md`).
>
> ## About Hosting TensorSquare
>
> One service runs the Square, its worker and its Bank under a small supervisor, from one image, with one volume at
> `/data` for everything it keeps. Keys are made once, at the first start, on a volume with nothing on it yet. Recovery points are taken
> every 30 minutes and can be downloaded as one sealed file, kept apart from its recovery key. The first owner's one-time setup link comes from the
> service's own SSH command (Railway's dashboard: Copy SSH Command), never from the log.
>
> ## Common Use Cases
>
> - Keep one memory that ChatGPT and Claude both read and write.
> - Hand a task from one AI app to another, with the context it rests on.
> - Approve what agents send each other, and the settings changes an assistant drafts, before they take effect.
> - See how your agents work together (TensorHall).
>
> ## Dependencies for TensorSquare Hosting
>
> - One Railway service, at one replica, and one volume: a Square is one instance, and its volume can't be shared.
>
> ### Deployment Dependencies
>
> - The container guide: `docs/container.md`. The first job: `docs/first-job.md`.
>
> ### Why Deploy TensorSquare on Railway?
>
> Railway runs the one service and its volume for you, with a public HTTPS address, and you need no server of your own.
> A Square doesn't scale out: keep it at one replica. A new release reaches your Square only when you move the branch
> your service deploys, after taking and downloading a recovery point (the guide: `deploy/railway/README.md`).

## After it deploys: the first owner

Deployed from the template: first make the service's source your own branch (The template, Source, above), and only
then make the first owner.

Each command runs through the service's own SSH command: in the dashboard, right-click the service and choose **Copy
SSH Command** (it names the project, the environment and the service). Below it is `<ssh>`; add ` -- ` and the command.
A command that names a path starts with `MSYS_NO_PATHCONV=1`: from Git Bash, a bare argument starting with `/` is
otherwise turned into a Windows path before Railway's side sees it (in any other shell the setting does nothing).

```sh
<ssh> -- tensorsquare owner:invite        # prints the full path of a root-only file under /data/keys
MSYS_NO_PATHCONV=1 <ssh> -- cat /data/keys/owner-invite-….txt   # the link: open it, privately
MSYS_NO_PATHCONV=1 <ssh> -- rm /data/keys/owner-invite-….txt
```

The link works once, for 72 hours, while the Square has no owner. Then `docs/first-job.md`.

## Before each new image

What to take and keep first: `docs/container.md`, Rolling back an upgrade (the Railway column). There is no rollback
in place on Railway: download the pinned point before the upgrade, and keep it apart from the key. In this order:
1. **Pin a point with the release running:**
   ```sh
   <ssh> -- tensorsquare recovery:now --pin   # docs/container.md, Rolling back an upgrade
   ```
2. **Download it** from Settings → Recovery points ("kept before an upgrade"), and keep it apart from the key.
3. **Only then move your branch** to the new release's commit of `stable`, in your clone of your fork (without an
   `upstream` remote yet, add it once: `git remote add upstream https://github.com/LI-Vibes-LLC/tensorsquare.git`):
   `git fetch upstream stable`, then `git push origin <the new release's commit>:deploy` (the first time, when the
   branch doesn't exist yet, `git push origin <the release's commit>:refs/heads/deploy`: git won't make a new branch
   from a bare commit under a short name; `upstream` is this
   repository, `origin` your fork). Railway deploys that commit.

## Create the project

The one set of steps, for your own Square and for a maintainer making the template:
1. **In the dashboard:** New Project → Deploy from GitHub repo, choosing your own fork of this repository. In the
   service's settings: under Source, the branch it deploys: your own branch (`deploy`), set to a release commit of
   `stable`, which moves only after a release passes review (the default branch carries work in progress; Which
   release runs, above); then every setting above (the variables, Networking → Generate Domain, the health path,
   1 replica, the draining time, the volume at `/data`).
2. **Or with the CLI**: first install Railway's own CLI, the `railway` command (`npm install -g @railway/cli`, or
   another way from Railway's documentation, CLI), and sign in with `railway login`; `npm ci` below installs only the
   Infrastructure as Code package, not the `railway` command. Then, from a copy of this folder outside the clone, so
   the clone keeps nothing it didn't hold (its
   preflight refuses any other file): `cp -r deploy/railway ../tensorsquare-railway`, then in that copy `npm ci`
   (exactly the versions `package-lock.json` names); `railway init`, which makes a new, empty project (never use
   this file on a project that already holds services or volumes: an apply removes what the file doesn't name);
   `railway config plan --out railway-plan.json`, which must show only creations (one service, one volume, two
   variables) and no deletion, or stop; `railway config apply --plan railway-plan.json`, which applies exactly that
   plan (if the project changed since, it refuses and nothing is applied: plan again). Then in the dashboard connect your fork to the service (Source: your own
   branch, as above) and generate its domain.
3. Deploy, and check that the health check passes and the first owner's link works (After it deploys, above).

**A volume the Square refuses** (a start stopped before its record, or a restore's leftovers): keep the volume. On
Railway a service has one volume, so a new Square is a new service with its own volume (deployed as above), and this
one is kept as it is; to use this one again, ask for help. Never delete or wipe it on a message alone: a used Square's
data and its recovery points may be on it.

**Making the template** (maintainers): Project → Settings → **Generate Template from Project** (from the project
above, never a template made with no project), check every setting above in the composer, the source's `/tree/stable` address included,
and add the overview. Deploy the template once and check that its deployment's commit is `stable`'s before publishing.
Publish it only when the repository is public.
