# Recover an installation

For a working recovery copy, keep three things. Copy the checked `.tsbk` and the latest `backups/erased.list` off the machine. Keep `keys/backup.key` separately and privately. Save configuration separately and plan to reconnect services. See the [recovery walkthrough](../backup.md).

## Check before replacing anything

1. Run `tensorsquare backup`. Use `tensorsquare backups` to find the file. The daily schedule depends on the user timer. Without it, arrange backups yourself.
2. Run `tensorsquare verify <file>` with the matching key. `TS_BACKUP_KEY` can name another key file for verification or restore. Verification checks the seal and SQLite integrity. It cannot tell you whether your erasure history is current.
3. Save any newer work. Run `tensorsquare restore <file>` and review the prompt. The wrapper stops the app. `src/backup.ts` checks a staged copy, applies migrations and erasures, then swaps the database and files. `.restore/journal.json` records progress. After interruption repeat restore with the same file. Leave the journal in place.
4. Check status, recent work, signed-in devices and connections. Restart a manually stopped instance if needed. The previous data can remain under `before-restore` until the next restore or a request to forget. Protect that directory too.

The list records fingerprints, including revoked credentials. A stale list can let forgotten content return. Without trusted history for the installation, clean recovery revokes connections and clears sessions. Pair again and replace credentials. Pairing codes are cleared even with trusted history.

## Archive layout

This is an internal format. Use the matching reader in `src/backup.ts`. The writer takes a SQLite `VACUUM INTO` snapshot, adds files, checks the temporary archive by reading it back and then promotes it. Retention targets 14 backups with special handling for pinned copies.

* The header is `TSBACKUP2\n`, eight bytes of key check and a 12-byte nonce. The reader also recognizes `TSBACKUP1\n`. The key check is the first eight bytes of HMAC-SHA256 over `tensorsquare backup key`. The key file stores hex.
* AES-256-GCM protects the body. A 16-byte tag follows. Treat every entry as unverified until the final check passes.
* Each entry starts with a four-byte unsigned big-endian JSON byte length and UTF-8 metadata containing `name` and uncompressed `size`. Raw bytes follow for ordinary files. With `packed: true`, read individually compressed Zstandard chunks, each prefixed by its four-byte big-endian compressed length, until the declared output size is reached.
* A length-prefixed JSON record with `end: true`, `files` and `at` ends the body. The database is `square.db`. Media lives under `files/`. Neither the service sign-ins nor the backup key is included.
