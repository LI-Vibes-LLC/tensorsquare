# Sources

Sources (in the sidebar) lists every source of records and the rule each follows. Rules are applied on
the server as items arrive, whoever sends them, so changing one needs nothing on the PC.

| Group | Sources |
| --- | --- |
| Collected from this PC | Claude Code (`claude-code`), Codex (`codex`) |
| Google | Gmail (`gmail`), Drive (`gdrive`), Calendar (`gcal`) |
| Uploads and imports | Uploads, ChatGPT and Claude.ai export uploads, ChatGPT memory imports, notes and quick capture |
| Saved by your apps / bots | one per connection (ChatGPT, Codex, each bot), named after it |

## A rule

- **Collect**: *collected*, *paused* (nothing is stored; the PC collectors hold items and send them
  again once the source is collected; uploads, imports and saves are refused meanwhile), or *off*
  (nothing is stored).
- **Run every** (scheduled sources: Claude Code, Codex, Gmail, Drive, Calendar): how often it runs,
  from every 5 minutes to once a week; 15 minutes by default. The PC task checks every 5 minutes and
  asks the server whether its source is due; the Google parts run when theirs is. **Sync now** on the
  Google card runs every part at once.
- **Only these projects / never these projects** (collectors): one pattern per line, case-insensitive,
  `*` for any run of characters, `?` for one, `(none)` for a session with no project. An item outside
  them isn't stored; the collector offers it again after 6 hours, so a changed rule takes effect.
- **Smallest kept**: items shorter than this many characters aren't stored.
- **Defaults for new records**: a project when the item came with none, tags, privacy (normal,
  *sensitive*, or *owner-only*: your own apps only, never bots, nor anything built on them), and whether
  they arrive unreviewed or confirmed. Records already stored keep what they have.

Which Gmail labels, Drive folders and calendars are collected is chosen in **Import → Google**.