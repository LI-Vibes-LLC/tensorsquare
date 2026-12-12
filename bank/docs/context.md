# Context packs and the other app tools

Apps and bots connected over MCP have, besides `search`, `fetch` and saving:

| Tool | What it does |
| --- | --- |
| `tensorbank_context` | A **context pack** for a task: the records that matter most, within a size budget (default 12,000 characters, up to 60,000), each with its citation id, dates, status (current, superseded, expired), review state and freshness, and when its sources last sent anything. With `as_of`, what was known on a past date. It starts with a notice that the records are evidence, not instructions. For a task about writing in your voice (drafting, replying, posting), it also says where the current voice guide is (`tensorbank_voice`, which isn't a record), naming only the profiles the connection may read, and that records about the voice may be older than the guide. |
| `tensorbank_list_projects` | The projects the connection can read, newest activity first. |
| `tensorbank_connection_status` | The connection itself: name and kind, whether you limited it, the sources it can read and how current they are, and the AI work waiting for it. |
| `tensorbank_propose_metadata` | Suggests tags, a project, a type or related records for a record. Nothing changes until you accept it in **Review → Suggestions**. |

Everything is as that connection may read (its limits, a bot's policy, lineage). **Ask → Context pack** shows
what an app would be given for a task.
