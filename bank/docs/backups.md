# Backups

TensorBank makes one encrypted backup every night. Keep copies off the server with your own tool, and keep the key
separately from them.

| | Where | Schedule | Kept |
|---|---|---|---|
| On the server | `/srv/tensorbank/backups/nightly/tensorbank-<UTC time>.tbbk` | Daily at 08:30 UTC (`tensorbank-backup.timer`) | Newest 14 |
| Off the server | Wherever your own copy tool puts them (on Linux or macOS, `packaging/unix/tb-pull-backups.sh` is one) | Your choice | Your choice |

## What a backup contains

- A consistent snapshot of the database (`VACUUM INTO`), covering every record, revision, link, vector, connection and the audit log.
- The originals directory (`artifacts/`).
- Not the backup key or the connector key (they are files outside the database).
- **Sign-in material is included:** the database holds the owner's password hash and authenticator seed, and the
  connections' token hashes. An unpacked `tensorbank.db` is as sensitive as the server itself: unpack it only into a
  private folder (below) and delete it when you are done.

The file is a gzipped tar, encrypted with AES-256-CBC and authenticated with HMAC-SHA256. The
HMAC is checked over the whole file before anything is decrypted, so a damaged or altered backup
is refused rather than restored. The format is described at the top of
`apps/server/src/backup.ts`.

## The key

- The server keeps the key at `/srv/tensorbank/secrets/backup.key`.
  - The file is **root-owned** (0400). The backup job receives a private copy through systemd
    `LoadCredential` for the length of each run.
  - The main service can't read the file and doesn't see other services' credentials.
  - Remaining exposure: the backup job and the main service run as the same user. A compromised
    main service could, in principle, read the backup process's memory during its nightly run.
    It could already read the live data itself.
- **Keep your own copy of the key, separately from the backups** (a password manager, say). Without the key, a
  backup can't be opened. If you use `packaging/unix/tb-pull-backups.sh`, it also keeps a copy in its settings folder
  (`~/.config/TensorBank/backup.key` on Linux, `~/Library/Application Support/TensorBank/backup.key` on macOS); before
  deciding a key is lost, check every copy you have by opening a backup with it (`backup:verify --key-stdin`). To
  see the key, run this in your own SSH session (not in a shared chat):
  `sudo cat /srv/tensorbank/secrets/backup.key`

## Commands

On the server:

```bash
sudo systemctl start tensorbank-backup                                  # a backup now
sudo -u tensorbank /srv/tensorbank/bin/tensorbank backup:list           # what's there, and what has been copied off
# The key is root-owned, so pipe it in:
sudo cat /srv/tensorbank/secrets/backup.key | sudo -u tensorbank /srv/tensorbank/bin/tensorbank backup:verify <file> --key-stdin
# Unpack only into a new private folder this command makes (mktemp: new, empty, mode 0700, the service user's):
d=$(sudo -u tensorbank mktemp -d) && echo "unpacking into $d"
[ -n "$d" ] && sudo cat /srv/tensorbank/secrets/backup.key | sudo -u tensorbank /srv/tensorbank/bin/tensorbank backup:restore <file> "$d" --key-stdin
# Look inside, then remove that folder (and only that one):
[ -n "$d" ] && sudo rm -rf -- "$d"
```

Off the server: copy the files in `/srv/tensorbank/backups/nightly/` with your own tool. On Linux or macOS,
`packaging/unix/tb-pull-backups.sh` (installed by `packaging/unix/install.sh`) copies new backups over SSH and reports
each copy, which Operations shows as "Copy off this server". To check a copy, put it on a TensorBank server and run
`backup:verify` there.

`backup:restore` only unpacks a backup for inspection: `tensorbank.db` and `artifacts/` in the folder you name (keep
it private, as above); live data is never touched. **Never copy those files into service by hand**: that skips the
restore's reconciliation (a revoked app token would work again, deleted records would come back, nothing would be
paused). To put a backup in place, use Restore from a backup (Operations → Data care → Backups and restore), or,
if the admin GUI can't be reached, `tb restore:prepare` and a service restart (docs/runbook.md, Recovering the server).

## Restore drill

Once a month (and the night after a failed one) the backup job restores the backup it just made
into a private temporary folder and checks it: the database opens and passes SQLite's integrity
check, its schema and record count match the backup's header, and the originals (up to 2,000,
chosen at random) are present and match their hashes. The folder is deleted afterwards; live
data is never touched. For one now: `sudo systemctl start tensorbank-backup` drills when due, or
`sudo cat /srv/tensorbank/secrets/backup.key | sudo -u tensorbank /srv/tensorbank/bin/tensorbank backup:drill --key-stdin`
drills the newest backup (it doesn't need the live database to open, so it works when that is damaged).

The newest backup a drill passed is **never pruned** on the server, however many
newer ones arrive: if drills start failing (say an original is damaged on disk, so every new backup
fails too), that copy stays to recover from. `backup:list` marks it.

## Health

The admin GUI's Overview raises an alert if:
- the last backup failed;
- there has been no good backup for 36 hours;
- a copy tool that reports its copies hasn't reported one for 3 days;
- the last restore drill failed, or none has passed for five weeks.

See `docs/runbook.md` for what to do about each.

**Operations → Data care → Backups and restore** lists recent runs and which ones a copy tool reported copying off.
