# Run the installed app

On Linux, run `tensorsquare status` as the installing user. If the command is outside PATH, use `~/.tensorsquare/app/bin/tensorsquare` for a default install. Check [configuration](configuration.md) first if it reports an unexpected folder.

`bin/tensorsquare` dispatches these commands. The daily backup in the help text assumes a working user timer. `bin/cli.ts` also has internal operations for service and installer use. Those may change without notice.

<!-- begin reference -->

| Command | Use |
| --- | --- |
| `start` | start it (in the background when this machine has a user service, else in this window; --background: without a service too) |
| `stop` | stop it |
| `status` | is it running, where, and the last backup |
| `setup` | what is done and the one next step; setup plan: all that is left, in one plan. An agent can walk you through it |
| `pair` | a one-time code to connect a browser or phone |
| `backup` | make a backup now (one runs by itself every day) |
| `backups` | List backups. |
| `verify` | check that a backup opens with your key and is whole: tensorsquare verify &lt;file> |
| `restore` | list backups, or restore one: tensorsquare restore &lt;file> |
| `update` | look for a new version, and install it if you say yes; goes back by itself if it does not start |
| `bring-over` | bring in what an earlier TensorBank holds: tensorsquare bring-over &lt;copy of tensorbank.db> |
| `versions` | which versions are kept here, and what was new in each |
| `agent` | for an agent with a shell here: tensorsquare agent how\|look\|do (what it may do is set in Settings) |
| `go-back` | return to an older version that is kept here: tensorsquare go-back [version] |
| `upgrade` | install a version from a folder on this machine: tensorsquare upgrade &lt;folder> |
| `uninstall` | remove TensorSquare (your data stays unless you ask) |
| `doctor` | check everything and say what to fix (--share: without your names and addresses, for a report) |
| `demo` | look around with made-up data; nothing of yours is touched |
| `help\|-h\|--help` | Print usage. |

<!-- end reference -->

## Arguments that matter

* `pair --code-only` prints the code alone. `backup --path` prints the archive path. `--quiet` suppresses the usual success message. The installer uses `--pin` to protect a backup during a switch.
* `setup [plan | link | skip <step>[,<step>] | again] [--json]` gives setup progress or changes the walkthrough. `plan` prints all that is left, with every line that needs `sudo`, and ends with the `skip` for what it leaves as it is. `install.sh --plan` prints the same before an installation.
* `doctor --share` replaces folders, user, machine name and every address but this machine's own in its output, and names a broken settings line by its number. Read it before you post it.
* `setup link` prints a one-time address. Treat a sign-in link like a password.
* `agent how "How do I start a task?"` finds operations. `agent look make` reads tasks. Use `agent do <action> --with -` for JSON on standard input, or `agent do --ticket <id>` to follow an [approval](actions.md).
* `bring-over <copy>` previews a TensorBank import. Select parts with `--take` and a comma-separated list. Repeat `--project "Old=New"` to map names. Only add `--go` after reviewing the preview. Use `bring-over --undo` to take the import back.
* For [restore](backup-format.md), supply the backup file first. A following `--yes` skips the prompt. `update --yes` and `go-back [version] --yes` also skip confirmation. Read [what can be lost](updates-and-releases.md) first.
* `uninstall` keeps data by default. `--delete-data` requests removal, including backups and keys. Review [undo everything](../undo-everything.md) for changes on other devices.

## Services and logs

`install.sh` writes user units where supported. `tensorsquare.service` runs the app. `tensorsquare-backup.timer` triggers `tensorsquare-backup.service`. `tensorsquare-update.service` handles requested updates. Check `journalctl --user -u tensorsquare.service -n 40 --no-pager` and substitute the failing unit as needed. Without a service, foreground output goes to the terminal. A manual background start writes `$TS_HOME/tensorsquare.log`. See [faults](troubleshooting.md).
