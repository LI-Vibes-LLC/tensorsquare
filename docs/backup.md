# Backups

## What happens by itself

With the background service, TensorSquare backs up **once a day**. If the machine was off at that time, it backs up soon after it is on again. The newest **14** are kept; older ones are deleted. The one an update has just made is not deleted before that update is over. If the clock of the machine was ahead for a while, backups dated in the future count as old ones and stand at the end of the list.

Without the service (a machine with no systemd user session, where you start TensorSquare by hand), **nothing backs up by itself**. Run `tensorsquare backup` yourself, or from your own scheduler.

Each backup holds the database (your memory, decisions, drafts, settings) and `files/` (recordings, videos, pictures). It does not hold `keys/` (the backup key itself, and keys to other services) or the list of things you erased. That list, `erased.list`, is kept beside the backups instead (see [Things you erased](#things-you-erased)).

The folders below are the usual ones. If `TS_DATA` in `~/.tensorsquare/config.env` names another data folder, it is that one; `tensorsquare status` shows which.

Every backup is:
- **Encrypted** (AES-256-GCM) with your backup key. Without the key, nobody can read it, including you.
- **Read back and checked before it counts**: opened with the key, every file compared, and the database checked. A backup that fails any check is deleted and the command says so.

## Commands

```sh
tensorsquare backup                   # back up now
tensorsquare restore                  # list the backups, newest first
tensorsquare restore <file>           # restore one (asks you to type "restore")
tensorsquare verify <file>            # check that one opens with your key and is whole; writes nothing beside it
```

## Keep the key somewhere else

The backups are in `~/.tensorsquare/data/backups`, on the same disk as everything else. If the disk dies, they go with it. So, now and then, copy these to another place you trust (a USB stick, a password manager, another computer):

- `~/.tensorsquare/data/keys/backup.key` (once is enough: it never changes)
- the folder `~/.tensorsquare/data/backups`, whole. It holds the backups and, beside them, `erased.list`: the list of what you made TensorSquare forget. Copy the list every time, with the newest backup, even if you copy nothing else.

In **Settings**, under **This Square**, two buttons do the same from any browser. **Save a copy on this device** makes a backup and downloads that very one, with the list beside it. **Copy the key** puts the key on your clipboard. Both ask you afterwards whether it is saved: a browser does not tell a page where a download or a pasted key ended up, so only your answer counts, and for a copy only once all of it was sent. The date in Settings says when that copy was made.

**Without the key, a backup cannot be opened.** There is no way around that; it is what keeps it private.

## Restoring

```sh
tensorsquare restore ~/.tensorsquare/data/backups/square-20261222T055700123Z.tsbk
```

1. It checks the backup with your key first. A backup with even one changed byte is refused, and nothing is touched.
2. It stops TensorSquare: the service, or a copy you started by hand.
3. It unpacks the backup into a new folder beside your data and checks it whole.
4. **Things you erased since that backup are erased again**, the same way as the first time, and stay blocked from coming back.
5. Only then does it swap the new copy in, one step at a time, each step written down before the next. What was there before is kept once, in `~/.tensorsquare/data/before-restore`, until the next restore, or until you make TensorBank forget something: it would still hold those words, so it goes too.
6. If the service was running, it starts it again. **A copy you started by hand is stopped and stays stopped**: start it again yourself when the restore is done, with `tensorsquare start --background`.

**Doors stay shut.** A token you removed, one that a newer key took the place of, and a browser you signed out since that backup stay out, and an unused pairing code in it no longer works. Helpers started in the last two days are carried over from the data being replaced (when it is still there), so the day's limit is not handed out twice. Working at night, Leftovers, The Stranger, the Loop and the bot door start switched off, even if the backup had them on. So does "Do the best ones by itself" for every goal, and what bots may see of your goals. What had been queued without your press comes back to the brief. A test that an agent was still running when you restored stays known, and keeps its place until T3 Code says it is over, so nothing starts beside it. The command lists what it switched off; turn on what you still want, in Settings or in the Loop.

**What you closed since that backup stays closed,** as long as the data being replaced is still there and from the same installation. For your agents the stricter of the two holds, for each part of the Square, each single action and each connection: what was closed in either is closed, and everything else they may only look at until you say otherwise. An action that had to ask you first is off. A project that posts may not use, one that nothing is saved from, a link between projects that you cut, and words you added to “Never say these” stay that way too. On a new disk only the backup and `erased.list` are there, and the list knows keys, browsers and what you forgot. So look at **What your agents may do** in Settings after such a restore. A computer that got its key after that backup needs a new line: **Add an agent**.

If the restore is cut off (power, Ctrl C) while it is swapping, run the same command again: it finishes the swap it started, from the step it had reached. Until then, TensorSquare will not start on that data. If it is cut off before that, nothing of yours has changed, and the unpacked copy is removed at the next start or the next restore.

**Which list counts.** The restore looks for `erased.list` in two places: your data folder (`~/.tensorsquare/data/erased.list`, or the one `TS_DATA` names) and the folder the backup file is in. The prompt before a restore names both. A list has one part for each installation, and each part ends with a count. A backup names its installation too. Only the part of the backup's own installation is used, and it is trusted only when it is whole: a part that was cut short still erases what it names, but every door is shut, as below. A list from an installation that is neither the backup's nor the one being replaced is never used. The command names it, shuts every door, and keeps it in `before-restore/`.

**When no whole list of this backup's installation is found**, and the data being replaced is not from that installation either, the restore cannot know what you made it forget after that backup, nor which apps and browsers you shut out. So it shuts all of them out: every connected app and bot is disconnected and every browser signed out. This decision is written down before anything is swapped, so a restore that is cut off and run again decides the same way. It tells you so, and that things you forgot after that backup may be back. Forget them again, then pair and connect again. From then on that installation starts a new history: a backup made before that moment is never trusted again, so restoring one later shuts every door too. Copying `erased.list` with your backups avoids all of this.

### On a new machine

You need two things: a backup, and your key. The backup is either the copied `backups` folder, or the file from **Settings → This Square → Save a copy on this device**. The key is either the file `backup.key`, or the line of 64 letters and numbers that **Copy the key** gave you.

1. **Install TensorSquare there** ([install.md](install.md)). Do the rest before you use it: the key you put in takes the place of the new one, and a backup made with the new one would not open any more.
2. **Bring the backup over**, for example with `scp` from the computer it is on. The copy from Settings is one archive, `tensorsquare-copy-<day>.tar`. Unpack it on the new machine:

   ```sh
   tar -xf tensorsquare-copy-2026-12-23.tar
   ls tensorsquare-copy
   ```

   In it are the backup, `square-....tsbk`, and `erased.list`. **Leave the two beside each other.** The list says what you made TensorSquare forget, and which apps and browsers you shut out.
3. **Put the key in its place.** With the file:

   ```sh
   cp backup.key ~/.tensorsquare/data/keys/backup.key
   chmod 600 ~/.tensorsquare/data/keys/backup.key
   ```

   With the line from your password manager: type the first command below, paste the key, press Enter, then Ctrl D. This way it is not kept in the history of the terminal.

   ```sh
   cat > ~/.tensorsquare/data/keys/backup.key
   chmod 600 ~/.tensorsquare/data/keys/backup.key
   ```
4. **Restore.** It checks first that the backup opens with this key, and changes nothing if it does not.

   ```sh
   tensorsquare restore tensorsquare-copy/square-....tsbk
   ```
5. Where there is no background service, start it: `tensorsquare start --background`. Then delete the archive and what you unpacked, if you have them elsewhere.

The restore reads `erased.list` from beside the backup file. The new install has no list of that installation yet, so the copy beside the backup is the one that counts. If you only have the backup file, see "When no whole list of this backup's installation is found" above.

Browsers and phones that were signed in when the backup was made, and that you did not sign out since, are signed in again, if the new machine has the same address and the same data folder, and `erased.list` was whole. All others need a new code: `tensorsquare pair`. **T3 Code you connect again in any case**, like every other service: those sign-ins live in `keys/`, which is never in a backup.

## Things you erased

When you tell TensorBank to forget something, it is removed with everything made from it, and a fingerprint of it is kept so it is never saved again. A restore reads those fingerprints and erases the same things again in the restored copy. The same list remembers every key that was taken away, also one that a newer key took the place of, and signed-out browsers.

The fingerprints are written to `~/.tensorsquare/data/erased.list` as well, at the moment you erase something, and to a copy beside the backups, `~/.tensorsquare/data/backups/erased.list`. So a restore knows them even when the database itself is lost or damaged, and copying the backups folder copies the list too. After a restore, the list is written again for the restored installation, holding everything erased before and everything the restored copy has erased. A copy you made earlier knows only what was erased up to the moment you made it: anything erased after that can come back with a restore from that copy, so copy the list again whenever you copy a backup.

Older backups still hold what you erased, encrypted, until they age out (14 days with daily backups). Restoring one of them does not bring it back, as long as a whole list of that installation lies beside the backup or in your data folder, or the data you restore over is still from that installation. If you want it gone from the backups too, delete the backups older than the moment you erased it.

## Not tested yet

- A restore after a real disk failure on another machine (tested: a lost database file on the same machine).
- Backups larger than a few megabytes in our tests. The format streams, so size should not matter, up to a limit of 60 GB per backup.
