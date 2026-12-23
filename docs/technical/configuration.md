# Configure an installation

The Linux installer uses `TS_HOME` (normally `~/.tensorsquare`). Edit `config.env` there, then stop and start the app. Keep a copy before changing it. For example, `TS_PORT=7777` sets the main port. Changing that line alone leaves the bot port and any proxy target unchanged.

`install.sh` and `bin/tensorsquare` accept blank lines, comments starting with # after optional whitespace, and assignments matching `^[A-Z_][A-Z0-9_]*=[A-Za-z0-9._/:@%+,=-]*$`. Keep the file private. The shell sources it and the service reads it as an environment file. Use literal values. The template expressions below are expanded by the installer.

On first install DATA normally means `$TS_HOME/data`. Choose a separate absolute directory if overriding it. Later the file decides. Changing the path does not move data. PORT is selected in the range 7777 to 7808. The source entry point in `src/main.ts` falls back to 7777 and 7778 independently.

Use a full origin with scheme and any nonstandard port. Both origin settings add host names to MCP checks. Neither opens a port. `TS_PUBLIC_ORIGIN` can be written during Tailscale setup. `TS_TRANSCRIBE` takes one executable path. `src/app.ts` passes a recording path and reads stdout with a two minute timeout. Leave it unset to disable this. See [update sources](updates-and-releases.md) and [backup keys](backup-format.md).

## Other environment choices

Set these where the relevant program starts. In particular, a connector on another machine cannot read the Square's local configuration.

* `T3CODE_HOME` selects the T3 Code home for the one-line connector setup in `src/oneline.ts`. It defaults to `~/.t3`. The setup looks under `userdata` for the environment ID and settings. Set it on the machine running that setup if T3 Code uses another home.
* `TS_T3_PORT` changes the local discovery probe in `src/t3look.ts` from port 3773. It does not change T3 Code's own listener or an existing sign-in.
* `TS_NODE_MIRROR` changes the Node download base in `install.sh`. Set it in the environment before launching the installer. The default is `https://nodejs.org/dist`. The mirror must serve the expected files with the pinned checksums.

Leave the following internal variables unset. They describe one operation and do not belong in `config.env`.

* `TS_BY_ITSELF` marks an unattended switch so busy work can defer it.
* `TS_LOCK_FD` passes the already held installation lock by file descriptor.
* `TS_IN_SWITCH` tells recovery that the installer is directing the switch.
* `TS_UPDATE_TO` binds the installer to the version selected from the checked package.
* `TS_BACK_SEEN` identifies the downgrade loss list the owner accepted.
* `TS_CMD` is the installer's local choice of command name or path for printed instructions.

The last table shows app preferences from `src/settings.ts`. Change those in Settings. They live in SQLite and survive a restart.

<!-- begin reference -->

| Variable | Installer template | Use |
| --- | --- | --- |
| `TS_DATA` | `$DATA` | Absolute data directory |
| `TS_PORT` | `$PORT` | Browser and agent port |
| `TS_BOT_PORT` | `$((PORT + 1))` | Separate bot port |
| `TS_HOST` | `127.0.0.1` | Written but ignored by both listeners |
| `TS_PUBLIC_ORIGIN` | `optional` | External browser origin and MCP host |
| `TS_BOT_ORIGIN` | `optional` | Additional MCP host |
| `TS_TRANSCRIBE` | `optional` | Recording transcriber executable |
| `TS_UPDATE_URL` | `optional` | Signed notice location |
| `TS_DEMO_PORT` | `optional` | Demo port (7790) |
| `TS_BACKUP_KEY` | `optional` | Key file override for verify and restore |
| `TS_SOURCE` | `optional` | Fallback upgrade folder |

## In the database

| Setting | Initial value |
| --- | --- |
| `ownerName` | `""` |
| `voice` | `""` |
| `neverSay` | `""` |
| `look` | `"binary"` |
| `mode` | `"auto"` |
| `motion` | `true` |
| `helperAgent` | `""` |
| `helperModel` | `""` |
| `nightlyCap` | `6` |
| `startMode` | `"approval-required"` |
| `nights` | `false` |
| `nightHour` | `3` |
| `timeZone` | `host time zone` |
| `drafts` | `true` |
| `five` | `true` |
| `night` | `true` |
| `calls` | `true` |
| `blocks` | `true` |
| `more` | `true` |
| `leftovers` | `false` |
| `stranger` | `false` |
| `loop` | `false` |
| `leftoverReserve` | `15` |
| `leftoverHours` | `12` |
| `strangerAddress` | `""` |
| `strangerGoal` | `""` |
| `followerGoal` | `0` |
| `homeViewGoal` | `0` |
| `botDoor` | `false` |
| `blockSize` | `100` |
| `blockTitle` | `""` |
| `updates` | `"tell"` |
| `contenders` | `[]` |
| `agentRights` | `{"all":"do","areas":{},"acts":{},"conns":{},"word":true}` |

<!-- end reference -->
