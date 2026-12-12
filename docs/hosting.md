# Running TensorSquare on a host

What changes when your Square runs on a host (Railway, Fly, or a VPS with the Compose file) instead of your own machine: where its signed history lives, what its address means, how to move it to your own domain, and what it costs.

**Railway and Fly are not yet tested:** their files follow each host's documentation, but no Square has been deployed and run there yet. Of the ways to host it, the tested route is a VPS, with the container ([the container guide](container.md)). The systemd install is for installs that already run it: its guide for a fresh VPS isn't written yet.

## Your history: stored on this host

Every change in your Square is written to a signed, append-only history and sealed into write-once files. On a host, those files live on the host's volume. The Square says so: Settings and Activity show **Stored on this host**, with this line:

> Signed history stored on this host: sealed into write-once files on this host's volume. A change shows up when checked, but whoever controls the host could replace them. To keep proof elsewhere, make an export now and then (Settings › Export) and keep it off this host: a later export whose history differs from it up to its last event shows the change.

The setting is `TS_CUSTODY=host`, and the container sets it. A Square on your own server can use `witnessed` instead. That needs a PC witness, a separate scheduled task on your PC (not the desktop helper) that copies the sealed files every 15 minutes, plus public timestamps. The witness needs your own SSH destination, so it isn't in this repository: you set one up yourself.

**To keep proof somewhere the host can't reach: exports.**
- **Make one now and then.** Settings › Export › **Make an export**, then download it and keep it on your own machine or storage. It holds every event of your history with its hash, the result of checking it, and no credentials. Its manifest names the last event, by number (`head_seq`) and hash (`head_hash`).
- **To check later, make a new export and compare the events both hold.**
  - An export holds only the history the Square still keeps: events older than its retention (30 days by default) are condensed into TensorBank and left out, so a newer export starts later than an older one.
  - Compare from the newer export's first event up to the older export's `head_seq`. Each of those events must carry the same hash in both.
  - Each export also carries the signed retention anchors, which record where condensed history went.
  - A history replaced on the host can't match an export kept elsewhere over the events they share. Make exports often enough that each overlaps the last.
  - Activity › Verify checks the history on the host as it is now. It doesn't compare it with an export.
- **Public timestamps** (`TS_TIMESTAMPS=on`): every hour the Square sends a salted hash of its history head (never its content) to public OpenTimestamps calendars, anchored in Bitcoin. This sends a hash to outside servers, so it is off unless you switch it on.
  - The proof that ties the hash to your history is kept in the Square, on this host. On its own, a timestamp is not proof kept elsewhere.
  - Exports don't carry the proofs.

## Your address

The Square has one public address, `TS_PUBLIC_URL`: the exact address the host gives you, such as `https://your-app.up.railway.app` or `https://your-app.fly.dev`. The Square answers at that address, at loopback, and at any extra address you allow (`TS_EXTRA_ORIGINS`); at any other address it refuses the request. Things that name the address:
- passkeys;
- Road invites, and the Square's Road identity (`did:web:` with that host name), which other Squares check every Road request against;
- connected apps' addresses (MCP), and the desktop helper's;
- feeds;
- your website's intake address;
- TensorBank's links back to the Square (`TB_SQUARE_UI_URL`). The systemd install's `deploy/public-url.sh` sets it with the address; on the container, check that it names the new one.

The ChatGPT plan's own sign-in doesn't depend on the address.

**Passkeys belong to an address.** A passkey made at `your-app.fly.dev` works only there; your browser won't offer it at another address. Password plus your authenticator code works at any address the Square accepts.

Once you are on your own domain, `TS_PASSKEY_RP_ID=your.domain` makes passkeys belong to the domain instead. They then survive a later move between addresses under it, for example from `square.your.domain` to `app.your.domain`. It can't carry passkeys from the host's domain to yours.
- **Set it before you make passkeys on the domain.** Passkeys made before it (under `square.your.domain` alone) stop being offered once it is set: make a new one after setting it.

## Changing a setting

The move below changes settings such as `TS_EXTRA_ORIGINS` and `TS_PUBLIC_URL`. A setting changes with the same release restarted. On a VPS and Compose, `deploy.sh` builds the same commit's image again, from its cache: the image is the same release, and a host whose cache is gone needs the build's network again. `stable`, which moves only after a release passes review, supplies the release commits: a VPS, Compose and Fly deploy a clone of one, and a Railway service deploys your own branch (`deploy`, in your own fork), set to one of them, never `stable` itself (`deploy/railway/README.md`). On each host:
- **Railway:** in the service's Variables, change the value, then deploy the staged change. Railway deploys the service again from your own branch, which is still the release.
- **Fly:** `fly secrets set -a <your app> TS_EXTRA_ORIGINS=https://your.domain`, naming each setting you change; `<your app>` is the app's name, as in `<your app>.fly.dev`. Fly restarts the Machine on the image it already runs.
- **A VPS:** edit the settings file, then `sh deploy/container/deploy.sh vps ../release.env ../square.env`, with no flag. It starts the same release with the new settings on the settings file's volume (`TS_VOLUME`), then checks that the Square answers healthy and is the release. A run on the release already running takes no new pinned point: the one its upgrade made stays, and so does its copy under `../points`. Leave `TS_VOLUME` as it is: moving to another volume is `--move` ([the container guide](container.md)).
- **Compose:** edit the settings file, then `sh deploy/container/deploy.sh compose ../release.env ../square.env`. The same as on a VPS: the same release on the settings file's volume, no new pinned point, the same checks.

**After a reboot,** on a VPS or with Compose on the default engine (Podman), the Square doesn't start by itself: run the same command again, and it starts the same release on the same volume, with the same checks. To have it start at boot instead, the container guide has an optional one-time step ([the container guide](container.md)).

**Where `deploy.sh` runs, on a VPS and with Compose:** on the machine the engine runs on, where it can check the port and the Square's health. An engine pointed at another machine is refused: `CONTAINER_HOST` or `DOCKER_HOST` naming anything but a `unix://` socket, `CONTAINER_CONNECTION`, or a `DOCKER_CONTEXT` other than `default`. The script says "deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, without CONTAINER_HOST" (or the variable it found).

**Starting over on a new volume** (a new, empty Square) is a first deploy under new names, as the container guide's Starting over says: "a first deploy starts a new Square only where no container of that name exists, and never with `--move`. To start over, give the new Square names of its own: a new `TS_CONTAINER` and a new `TS_VOLUME` (and its own `PORT` while the old one runs) in its settings file, and run the first deploy with `--first`. The old container and its volume are kept as they are: nothing is stopped or removed. Your proxy (and the address in `TS_PUBLIC_URL`) still reaches the old Square until you point it at the new `PORT`: do that before the new Square's setup link is used. What to do with the old Square and its volume: ask for help. On Railway and Fly, a new Square is a new service or app with its own volume (docs/hosting.md)." With `--move` as well, the script stops with nothing changed and points there: "--move doesn't go with --first: a first deploy starts a new Square only where no container named <container> exists. Nothing changed: see docs/container.md (Starting over)".

**A volume a deploy refuses** (on a VPS or with Compose) is never removed on the script's word: its refusals name no removal, and say nothing changed. What each one means is the container guide's table ([the container guide](container.md), Volumes a deploy refuses): "A refusal never names a removal, and no volume is removed on one; what each one means, and what to do instead". Check the volume against it before anything else. Of a volume that says this release but holds no record, for instance: "never remove it on the message alone".

**Going back to an older release** is never a deploy of the older release onto the newer volume, on a VPS, with Compose or on Fly: the script stops with "a deploy never goes back on a volume. Nothing changed". The way back is the one that message names. On a VPS and with Compose, while a container of that name is there: "restore the pin's copy (../points/<container>/) with the release that made it, onto a new volume, then deploy that release with --move"; when none is (an upgrade that stopped between removing the old container and starting the new one): "restore the pin's copy (../points/<container>/) with the release that made it, onto a new volume, then deploy that release without --move (no container named <container> is here)" ([the container guide](container.md), Rolling back an upgrade, step 4). On Fly there is no rollback in place, so there is no `--move` either: "To go back on Fly (no rollback in place there): restore the pin's copy (../points/<your app>/) with the release that made it onto a fresh Square on a machine of your own" ([the container guide](container.md), Rolling back an upgrade, the Fly column).

On Railway and Fly, check that the release still runs, from your checkout of it (on a VPS and Compose the script does):
- **Railway:** the service's own SSH command, with `tensorsquare version`, piped to `sh deploy/preflight.sh ../release.env --running`;
- **Fly:** `fly ssh console -a <your app> -C "tensorsquare version" | sh deploy/preflight.sh ../release.env --running`, naming the app. Then the health, as the script checks a VPS: `curl -fsS https://<your app>.fly.dev/healthz` (or your own domain, once the address is yours) must answer `{"ok":true}`.

**On Fly, the region is chosen once,** on the first deploy (`--first`, with `--region R` for another than the example's). Later runs of `sh deploy/container/deploy.sh fly ../release.env <your app>` take no region: they keep the running Machine's region, so the Square doesn't move. If a first deploy stopped after making the app, so that the app is there with no Machine and no volume, a later run stops with "if a first deploy of yours stopped after making the app, run the same command with --first": run the first deploy's command again, with `--first`, and it deploys onto that app without making it again. If that app already holds volumes, it stops and names them, with or without `--first`: "a Square's data may be on them. Nothing changed: see docs/hosting.md (A Fly app with volumes and no Machine)".

**On Fly, volumes the Square refuses (with or without a Machine)**, among them A Fly app with volumes and no Machine: keep them: nothing here can tell what is on them. To start over, run the first deploy under a new app name; to use this app or its volume, ask for help.

**On Railway, a volume the Square refuses** (a start stopped before its record, or a restore's leftovers): keep the volume, as the Railway guide says ([deploy/railway/README.md](../deploy/railway/README.md)): "On Railway a service has one volume, so a new Square is a new service with its own volume". To start over, deploy a new service; to use this one again, ask for help. "Never delete or wipe it on a message alone: a used Square's data and its recovery points may be on it." Restoring onto a new volume, on Railway and on Fly, is the container guide's Rolling back an upgrade, its Railway and Fly columns ([the container guide](container.md)).

**A Square is one Machine** on Fly: keep the app at one. A deploy stops on an app with more than one Machine: "the app <your app> has more than one Machine, and a Square is one Machine: nothing changed. See docs/hosting.md". If the count isn't one after the deploy, the deploy has run (on an upgrade, its pinned point's copy is in `../points/<your app>/`), and it says "after the deploy the app <your app> has N Machines, and a Square is one Machine: see docs/hosting.md". Either way, look at what the app holds, with `fly machines list -a <your app>` and `fly volumes list -a <your app>`, and change neither: as with volumes above, ask for help.

**Deploying to Fly from Git Bash** (on Windows): the Fly deploy hands Fly a folder exported from the release's commit (`build.sh --export`), checked against the commit's archive; its files' own executable bits are checked only by `build.sh --check`, on Linux, and nothing needs them: the image runs its scripts through `sh` and `node`.

## Moving to your own domain

Follow these steps in order. You can stop at any point before step 5, and nothing changes for anyone else. From step 5 the Square's Roads stop working until they are paired again (step 6). What a move interrupts:
- Road messages still waiting to cross: closing a Road drops them;
- the other owners' Roads to you, until you pair again;
- anything that names the old address, until it is updated (step 7).

0. **Let your Roads go quiet.** Tell the other owners you are moving and ask them to hold off. Then wait until every ask your agents sent over a Road has been answered or has ended (Conversations).
1. **Make an export first** (Settings › Export) and keep it off the host.
2. **Point the domain at the host**, keeping the old address working:
   - Railway: the service's Settings › Networking › Custom Domain, then the CNAME record it shows at your DNS provider;
   - Fly: `fly certs add your.domain -a <your app>`, then the records it shows;
   - a VPS: a DNS record for the domain, and the new name in your reverse proxy.
3. **Accept both addresses.** Add `https://your.domain` to `TS_EXTRA_ORIGINS`, leave `TS_PUBLIC_URL` as it is, and apply it (Changing a setting, above). `TS_EXTRA_ORIGINS` is a comma-separated list: keep any address already in it. Now wait until `https://your.domain` shows the Square's sign-in page. Before this step the Square refuses the new name, so the page can't show yet.
4. **Sign in at the new address** with your password and authenticator code. Then add a passkey there: Settings › Account › Passkeys › **Create a passkey here**.
5. **Switch the address.** Set `TS_PUBLIC_URL=https://your.domain`, and in `TS_EXTRA_ORIGINS` put `https://the-old.address` in place of `https://your.domain`, keeping any other address in it. Then apply it (Changing a setting, above). From now on invites, feeds and sign-ins name the new address.
6. **Pair your Roads again.** The other Square knows yours by its old address and identity name, and a Road can't change either. For each Road:
   1. **Write down all its settings:**
      - your agents they may see and ask;
      - their agents you accept;
      - asking and replying;
      - how their messages are handled;
      - the messages-a-minute limit;
      - whether it is paused;
      - each of your agents' rules for their agents (Agents › the agent › **Mediation**). These are kept per agent, and their agents come back as new entries, so the rules don't carry over.
   2. Tell the other owner.
   3. Close it (Other Squares › Roads › **Close Road**).
   4. Invite them again with a new code from the new address.

   They connect and you approve. A new Road starts by accepting all their agents, with both asking and replying, and holds their messages for you. Set it back up in this order:
   1. Untick **Asking** and **Replying**, keep **Their messages** on **Hold for me**, and save. Nothing they send reaches your agents yet.
   2. Pick your agents and press **Save what crosses**, with Asking and Replying still off: the other side sees only what is saved. Once both of you have saved, press **Refresh their agents**. Their agents' names exist only once they have saved theirs.
   3. Set the agents you accept, and each of your agents' Mediation rules for theirs, as noted.
   4. Then asking, replying, how their messages are handled, the limit and the pause, as noted. Save.
7. **Update what points at the Square:**
   - each connected app's server address (ChatGPT, Claude and others);
   - the desktop helper's address: `square` in `%LOCALAPPDATA%\TensorSquare\helper.json` on each computer that runs it, then restart the helper there (a running helper keeps the address it started with). The ChatGPT plan's hosted sign-in goes through it;
   - your website's intake address;
   - feed subscribers.
8. **Drop the old address** when nothing uses it: remove it from `TS_EXTRA_ORIGINS`, apply it (Changing a setting, above), and remove the old passkeys (Settings › Account › Passkeys).

## What it costs

These are dated examples for one always-on Square: the one service (the Square, its worker and its TensorBank), a small volume, and light traffic.

**Prices** are the hosts' own published prices as read on **23 November 2026**, before tax. Check them again before you choose: hosts change prices, and some are promotional.

**Estimates are marked as such.** TensorSquare's own use:
- memory: about 0.5 to 1 GB (estimate; the example uses 1 GB);
- CPU: mostly idle;
- storage: a few GB, which grows with your files and TensorBank.

| Host | Setup | Monthly | Notes |
|---|---|---|---|
| Railway (Hobby; not yet tested) | 1 GB memory, 0.1 vCPU on average, a 5 GB volume, 1 GB out | **about $12.80** (estimate) | Hobby is $5 a month, which includes $5 of usage. Usage: memory $10/GB, CPU $20/vCPU, volume $0.15/GB, egress $0.05/GB. 1 GB × $10 + 0.1 × $20 + 5 × $0.15 + 1 × $0.05 = $12.80, all of it covered by the $5 plus $7.80 more. Railway bills the memory and CPU actually used, so a quieter Square costs less |
| Fly.io (not yet tested) | shared-cpu-1x with 1 GB in Ashburn (`iad`), a 10 GB volume, a shared IPv4, 1 GB out | **about $8.22** | Machine $6.70, volume 10 × $0.15 = $1.50, outbound $0.02/GB. A shared IPv4 is free (a dedicated one is $2). No free allowance for new organisations. With 2 GB of memory: about $14.22 (estimate: the machine $12.70 at $6.00 per extra GB, plus the same volume and egress) |
| A small VPS | 1-2 vCPU, 2 GB memory, 20-50 GB disk, with the container (`deploy.sh`, or the Compose file) | **typically about EUR/USD 5-10 a month** (estimate) | You run the server's updates yourself. 1 GB of memory is tight for the Square and the system together (estimate) |

**Not included:**
- your AI usage: your ChatGPT plan, or an API key's charges;
- a domain name;
- backups stored elsewhere;
- tax.

**Sources** (read 23 Nov 2026):
- https://docs.railway.com/pricing/plans
- https://docs.fly.io/about/pricing
