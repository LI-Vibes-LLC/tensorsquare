# Update or go back

Start with `tensorsquare versions` and a [verified backup](backup-format.md). Installed copies can check for updates. A source checkout has no installed release directory for self-update. Settings defaults to `tell`. Choose `night` for unattended installation or `off` to disable automatic checks. See `src/main.ts` and `src/updates.ts`.

## What to trust

The first installer is executable code. Inspect it before running it. Its embedded keys and minimum version decide which downloaded releases it accepts. It also pins Node archive checksums. A local `upgrade <folder>` runs code from the selected folder. Establish its origin yourself.

The normal source is the latest release's `tensorsquare-update.json`. `TS_UPDATE_URL` can select an HTTPS source, a local server or an absolute file path. For offline use keep the archive beside the notice. Changing the source leaves signature checks in force.

`readNotice` checks an outer JSON object containing two strings. `signature` is base64 Ed25519 over the UTF-8 bytes of `tensorsquare-update-v1\n` followed by `signed` exactly as decoded, including whitespace. Verify before parsing that inner JSON. The trusted public keys are in `src/update-keys.ts`.

The signed object gives `app` (tensorsquare), `version`, `at` (release time in milliseconds), `file` (`tensorsquare-<version>.tar.gz`), HTTPS `url`, lowercase `sha256`, `bytes` and `notes`. The reader allows 1 to 100,000,000 bytes. Check the package length and digest before use. A signature authenticates a release. It cannot establish that the source offered the newest one.

## Switch and recovery

The running app records a request for an outside process to handle. The installer must be able to stop the app, change its code and runtime, then check the replacement. If the old server did that work in its own process, stopping it would also stop the operation responsible for recovery. The user update service and the installed command can continue while the main server is down.

`install.sh` serializes changes with `.install.lock`. It records the old and target app and Node paths in `upgrade.journal` before stopping the service. The switch can take a pinned backup, undo steps for a downgrade, change links and check that the expected version answers for the intended data directory. An unattended change can defer while agents work (exit 75).

After interruption leave the journal, releases and backup together. `bin/recover.sh` is copied outside the releases. Its before and after checks finish the switch or arrange a return to the previous version. `src/use.ts` records use so recovery can avoid silently replacing newer work with an earlier snapshot. If neither version starts, preserve the directory and read [the logs](command-line.md).

For `tensorsquare go-back [version]`, `src/ways.ts` rehearses on a copy and describes what the older schema loses. Review that list. The installer rechecks its identifier and stops if the list changed (exit 5). Read it again. Going back converts current data. Restoring a backup replaces it with an earlier snapshot.

## Make a release

1. Run [checks](testing.md). Update `package.json` and add a matching version heading and bullet notes in `CHANGELOG.md`. Commit the intended tree.
2. On the signing machine use `node scripts/release.mjs make <folder>` with the existing private key directory. A final `spare` selects the spare key. Keep both private keys outside repositories and servers. The `keys` subcommand is for initial key creation and writes public keys into the source. Installed copies trust their own embedded keys.
3. If the script updates `test/shipped.json` or raises the installer minimum, review and commit the changes and repeat. It checks released SQL hashes, reverse steps, key membership and the working tree.
4. Inspect `dist/<version>/`. The archive comes from Git HEAD. The script signs and reads back the notice and copies the installer. It does not upload them. For distribution keep the archive name and release tag `v<version>` consistent with the signed URL.
