# Runbook

> **Inside TensorSquare** this Bank is installed, upgraded and backed up with the Square: see the repository's
> `README.md`, `docs/container.md` and `deploy/install.sh`. This runbook is the standalone TensorBank's; its server
> procedures (the new-VPS set-up among them) don't apply to a Square.

How to keep TensorBank healthy, and what to do when something goes wrong. Commands assume the
owner's SSH session on the VPS (your own SSH session to the server). The CLI is
`/srv/tensorbank/bin/tensorbank`; run it as the service user: `sudo -u tensorbank /srv/tensorbank/bin/tensorbank <command>`
(written `tb <command>` below).

**Never** paste keys, tokens, passwords, recovery codes or OAuth codes into a chat or a ticket.
**Never** touch other services on the host, Docker, the firewall, other tunnels or DNS.

## What runs by itself

| What | When | Where it reports |
|---|---|---|
| Encrypted backup | Daily 08:30 UTC (`tensorbank-backup.timer`) | Overview alerts; Operations → Data care → Backups and restore |
| Restore drill (restores the new backup privately and checks it) | Monthly, inside the backup job; again the next night after a failed one | Same |
| Copy of backups off the server | Only if you set one up: with `packaging/unix` installed with its SSH settings, daily 11:00 and after you log in (`tb-pull-backups.sh`); or your own tool | Alert if no copy is reported for 3 days (only a tool that reports its copies is seen) |
| Integrity check (database, keyword index, references, originals on disk; missing index entries rebuilt) | Daily, by the service | Alert if it fails or hasn't run for 2 days |
| Audit log retention (400 days) and run-log trimming | With the integrity check | — |
| Claude Code and Codex collection (a computer with the collector) | Every 15 minutes | Alert if quiet for 3 days |
| Gmail and Drive sync | Every 15 minutes, once connected | Alert on errors |
| Digests, briefs, contradiction checks, bot indexes | Hourly queueing; ChatGPT's scheduled task writes them | Overdue-work alert |

Alerts live in the app (DEC-01): the admin GUI's Overview lists them, most severe first.

## Weekly look (five minutes)

1. Overview: no red alerts.
2. Operations → Data care → Backups and restore: last backup within a day, a copy off this server, restore
   drill passed within a month.
3. Operations → Health → System: integrity check passed today, disk space comfortable.
4. Review: clear what bots and AI saved.

## Alerts and what to do

**The last backup failed / backups are overdue.**
`journalctl -u tensorbank-backup -n 50` shows why. Common causes: disk full (see below), the key
credential missing (`ls -l /srv/tensorbank/secrets/backup.key` must exist, root 0400). Run one
now: `sudo systemctl start tensorbank-backup`, then check Operations.

**The last restore drill failed.** A backup could not be restored or didn't match its own
header. The drill restores into a private temporary folder; nothing live is touched.
1. `journalctl -u tensorbank-backup -n 80` for the drill's line.
2. Run a backup and a drill now: `sudo systemctl start tensorbank-backup` (it drills after a failure).
3. If the new backup's drill passes, the earlier file was damaged: delete it from
   `/srv/tensorbank/backups/nightly/` and let your off-server copy take the new one.
4. If drills keep failing, run the integrity check (below): the live database may be the problem.
   Don't delete older backups until a drill passes.

**The integrity check found a problem.**
- *Missing original files*: an original was deleted outside TensorBank. Restore that file from the
  newest backup that has it (`backup:restore` into an empty folder, copy only
  `artifacts/<ab>/<sha>` back, owner `tensorbank`, mode 0440), then `tb ops:check`.
- *Database or keyword index check failed*: stop and take a copy before anything else:
  `sudo systemctl stop tensorbank`, copy `/srv/tensorbank/data/` aside, then `tb reindex`
  (rebuilds the keyword index from the records). If the database check itself fails, restore the
  newest backup that drills clean (see *Recovering the server*).
- *Broken references*: report it; data is intact but a link points nowhere. `tb ops:check` again
  after the next deploy.

**Disk space is getting low.** `df -h /srv/tensorbank`. Large items: `/srv/tensorbank/backups`
(14 nightly files), `/srv/tensorbank/artifacts`, the models folder. Lower `TB_BACKUP_KEEP` in
`/srv/tensorbank/config/tensorbank.env` (then restart), or delete the oldest backups *that your
off-server copy already has* (`tb backup:list`).

**Google sync failed / Google needs signing in again.** Import → Google shows the message. A
revoked or expired sign-in: Sign in with Google again. "The connector key is missing": run
`sudo bash /srv/tensorbank/src/deploy/install.sh`, then upload the client JSON and sign in again
(sealed values can't be opened without the key that sealed them).

**The Windows collector has been quiet.** If the computer was on: `%LOCALAPPDATA%\TensorBank\collector.log`.
"another collector run is in progress" for hours means a stuck run: the OS holds the lock until that process
ends, so nothing takes it over. End `tb-collector-claudecode.exe` in Task Manager. (`collector.lock` itself stays
between runs; the file being there doesn't mean a run is working.)
SSH failures: the pinned host key must still match (never bypass a mismatch: stop and check).

**Search by meaning is unavailable.** Keyword search still works. `tb vectors:status`; if the
model is missing, `tb models:fetch` then restart the service.

**Work is overdue (no submissions in 24 h).** The ChatGPT scheduled task stopped: open ChatGPT →
Scheduled tasks and check "Use TensorBank: do all pending TensorBank work…" is still on, model
GPT-6.1 Sol, chat mode.

## Recovering the server

**Normally: Operations → Data care → Backups and restore, then Restore from a backup.** Choose a nightly backup
(or upload one from your copy off the server), paste the backup key from your password manager, and TensorBank checks it (integrity, schema, counts, sampled
contents and originals) and shows what restoring it means: records made since that will be gone, deletions
made since that will be made again. Activating it needs your password and authenticator code; TensorBank
restarts, puts the backup in place before opening its database, keeps the earlier data aside
(`data/.restore/before-…`, removable from the same screen once you're happy), and starts with automatic
collection and AI work **paused**. Check the Library and Overview, then resume both in **Settings → Pause**.
A restore brings back content, not access: connections, tokens, devices, sign-in sessions, the password and
recovery codes, the Google, GitHub and OpenRouter credentials, work triggers, Sources rules and what is shared
(Gmail labels, calendars for bots) stay as they were just before it (a token revoked or a share turned off since
stays so); Gmail threads are shown to apps again only once their text is known current. What decides who may read
each record (its project, type, review state and tags) is also kept as it is now, for every record both hold: the
restore brings back text, not access (so it doesn't undo a re-tagging or a project move; do that again by hand). If the earlier database
can't be read, every app and device must connect again, connectors must be signed in again, sharing is off, and
the owner sign-in from the backup is removed too (it may be an old password or authenticator): set it up again on
the server with `tb owner:create`. Every deletion ever made is made again, and deleted items
the backup doesn't hold stay suppressed. The swap is journalled (`data/.restore/journal.json`): if it is
interrupted, the next start puts the live bank back, and the service won't start half-swapped (`journalctl -u
tensorbank` says why). It is put in place only while no other TensorBank process has the bank open (a backup, a
collector sending sessions, a `tb` command: they hold `data/.bank-lock.db` shared); until then the service restarts every
few seconds ("restore waiting" in the journal).

**Emergency route** (the GUI can't be reached): the same restore, prepared on the server. Use the newest backup
whose drill passed (Operations → Data care → Backups and restore; or `tb backup:drill <file>`). A backup from your off-server copy goes into
`/srv/tensorbank/backups/uploaded/` first (owned by `tensorbank`).

1. Stop the service: `sudo systemctl stop tensorbank`.
2. Stage and check it: `sudo cat /srv/tensorbank/secrets/backup.key | sudo -u tensorbank /srv/tensorbank/bin/tensorbank restore:prepare <file> --key-stdin`
   (add `--uploaded` for one from off the server). It prints any problem and refuses a backup that fails its checks.
3. Start: `sudo systemctl start tensorbank`. It puts the backup in place, keeps the earlier data aside, and
   reconciles exactly as the wizard does (credentials, access and deletions as they were; collection and AI work
   paused). If the earlier database can't be read, every app and device must connect again and the owner is set
   up again (`tb owner:create`). `journalctl -u tensorbank` shows "restore put in place".
4. Check `curl -s http://127.0.0.1:7410/healthz` and the Overview; run `tb ops:check`; resume in Settings.
5. Records added after that backup are missing: collectors re-send changed sessions on their own;
   ChatGPT saves since then are gone.

Never copy a restored `tensorbank.db` into place by hand: that skips the reconciliation (an app's revoked token
would work again, deleted records would come back).
**A new VPS.** Set up an empty TensorBank (as root; Linux with systemd, `git`, `curl` and `python3`):

```sh
useradd --system --user-group --home-dir /srv/tensorbank --shell /usr/sbin/nologin tensorbank
install -d -o tensorbank -g tensorbank -m 0750 /srv/tensorbank /srv/tensorbank/data /srv/tensorbank/artifacts /srv/tensorbank/logs
sudo -u tensorbank git clone <this repository's clone URL> /srv/tensorbank/src
sudo -u tensorbank bash /srv/tensorbank/src/dev/setup-toolchain.sh
sudo -u tensorbank bash -c '. /srv/tensorbank/toolchain/env.sh && cd /srv/tensorbank/src && pnpm install --frozen-lockfile && pnpm -r build'
sudo bash /srv/tensorbank/src/deploy/install.sh
```

The first `install.sh` copies the example configuration to `/srv/tensorbank/config/tensorbank.env` and stops: set
`TB_PUBLIC_URL` there to this server's public https address, put that address behind your own HTTPS proxy or tunnel to
`127.0.0.1:7410`. Before running `install.sh` again, put your saved backup key in place (`install.sh` makes a new key
only when none is there, and a new key can't open your old backups):

```sh
sudo install -d -o tensorbank -g tensorbank -m 0700 /srv/tensorbank/secrets
sudo install -o root -g root -m 0400 <your saved key file> /srv/tensorbank/secrets/backup.key
sudo bash /srv/tensorbank/src/deploy/install.sh
```

Then restore as above with a backup from your copy off the server. With no earlier bank to take them from, every credential in the backup is revoked:
set the owner up again (`tb owner:create`), then apps and devices reconnect (once the public address is set up
again). Upload the Google client JSON and sign in again (the connector key is new).

## Keys and where they live

| Key | Where | If lost |
|---|---|---|
| Backup key | `/srv/tensorbank/secrets/backup.key` (root 0400); **a copy you save yourself** (a password manager), checked by opening a backup with it (`backup:verify --key-stdin`) | If you used `tb-pull-backups.sh`, its settings folder holds a copy (`backup.key`): check it with `backup:verify --key-stdin`. Without any copy, backups can't be opened. |
| Connector key (seals the Google client and sign-in) | `/srv/tensorbank/config/connectors.key` (root:tensorbank 0440) | Upload the Google client JSON and sign in again. |
| Owner password, authenticator, recovery codes | Your password manager and authenticator app | Settings → Account changes the password and makes new recovery codes (password and code needed). All lost: `tb owner:reset` then `tb owner:create` on the server (signs everything out). |
| Device tokens | Each paired device (DPAPI on Windows); only hashes on the server | Revoke the device in Connections → Devices and pair it again. |

## Deploying a change

1. Tests: `pnpm test` in `apps/server`; Go checks in `collectors/claudecode`.
2. Build: `pnpm -r build`.
3. Back up first: `sudo systemctl start tensorbank-backup`.
4. `sudo bash /srv/tensorbank/src/deploy/install.sh` (migrations run on start; a pre-migration copy
   of the database is kept in `backups/`).
5. Check: `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:7410/healthz` is 200.

**Rolling back**: check out the previous commit in `/srv/tensorbank/src`, build, install. Recent migrations only add
(tables, columns and indexes an older build ignores; it never refuses a newer schema), so the database stays as it is. **Never** put a
`backups/pre-migrate-v<N>-*.db` copy (or any other database file) in place by hand: it holds the credentials and records
of its moment, and nothing would reconcile them (a revoked token would work again, deleted records would come back). If
the data itself must go back, restore a backup through the wizard or `tb restore:prepare` on a build that can read it
(the newest build reads every older backup); the pre-migration copies are for inspection and support only.

## Logs

- Service: `journalctl -u tensorbank` (one JSON line per request and event; no request bodies,
  tokens or codes). Backup job: `journalctl -u tensorbank-backup`. The system journal's own size
  limits apply (TensorBank doesn't change them: they're shared with other services on the host).
- The audit log (sign-ins, connections, saves, submissions, imports, syncs) is in the database:
  Overview → Recent activity, kept 400 days.
- A Windows collector: `%LOCALAPPDATA%\TensorBank\collector.log` (rotates at 1 MB).
