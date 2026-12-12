# TensorBank from ChatGPT Work mode and Codex

TensorBank is one MCP server (`https://<your TensorBank>/mcp`: your TensorBank's public address
followed by `/mcp`, OAuth). The same steps, with your own address filled in and ready to copy, are
in the admin GUI under **Connections → Use TensorBank across ChatGPT**.

## Chat (web, desktop app, mobile)

Your TensorBank app belongs to your ChatGPT account, so chat mode has it everywhere: on the web,
in the ChatGPT desktop app and on mobile. Turn it on from a chat's **+** menu, or say "Use
TensorBank". Scheduled tasks created in chat mode use it too.

## Codex (desktop app and CLI)

Codex keeps its own MCP servers in `~/.codex/config.toml`, shared by Codex in the ChatGPT desktop
app and the Codex CLI. (The desktop app's **MCPs → Add MCP server** writes to this file; it is
not the account-level TensorBank app.) Codex connects as its own connection (an *assistant*,
like ChatGPT: full read access, AI work, saves unreviewed), so its activity is audited as Codex.

In the desktop app: **MCPs → Add MCP server**, name `tensorbank`, a remote (URL) server with the
URL above, then sign in with OAuth when asked. Or from PowerShell:

```powershell
codex mcp add tensorbank --url https://<your TensorBank>/mcp
codex mcp login tensorbank
```

`login` opens TensorBank's approval page in your browser. Sign in, choose **Codex** under
*Connect as* (or **New connection** named Codex the first time) and approve. Then in Codex:

> Use TensorBank: search for the deploy checklist and summarise it.

Codex can also do TensorBank's AI work ("Use TensorBank: do all pending TensorBank work").

## ChatGPT Work mode (web and desktop app)

In our tests, Work mode offered no app tools, so TensorBank was unavailable there.
OpenAI's documentation doesn't say whether custom apps now work in Work mode. To check, on the
web and in the desktop app:

1. Start a Work mode task and add the TensorBank app to it (the apps or tools menu, if offered).
2. Ask: "Use TensorBank: call tensorbank_index and tell me what it returns."
3. If it works, Operations → Activity shows a `memory.index` entry from ChatGPT. If Work mode
   offers no apps, nothing appears.

Until Work mode supports apps, use chat mode for TensorBank, or hand the job to Codex, which has
TensorBank directly.

## Setting an item aside

Most tasks hand out one item at a time (the playbook's `max_items`), oldest first; ask again after each submit. A
worker that can't do an item properly (its source is cut short, another result already covers it, it is unclear) sets
it aside with `tensorbank_hold_work` and a reason: it leaves the queue for a day so the items behind it keep moving, and
the third time it waits for you. **Operations → Work queue → Set aside by workers** lists them with the reason; **Return
to queue** puts one back. Nothing is withdrawn or lost. After this tool was added, refresh the TensorBank connector in
ChatGPT so it appears.

## Held items (the lease)

When `tensorbank_next_work` hands items to a connection that may submit results (`work:write`), they are held for it
for 30 minutes: no other connection is handed them, or counts them as waiting, until then. Asking for an item again (by
`work_id` or by task) holds it for another 30 minutes. A connection with `work:read` only is shown work but holds
nothing. A scheduled run that uses the current `tensorbank-scheduled-work` skill passes
`exclude_tasks: ["memory-import"]` with `task: "auto"`, so it never holds an import meant for a chat you are watching;
an older copy of the skill does not (replace it when you upgrade: `integrations/openai/skills/README.md`).

**Limits.** The hold belongs to the connection, not to one chat or process: two chats on the same connection can both
be handed an item, and the second result gets `already_completed` (or "This work item is no longer pending" when
the stored result is one that connection may not read), so a result submitted with `tensorbank_submit_result` is
stored once, but both runs may have cost something. Either answer means the work is done: move on to the next item. Memory imports are different: saving
entries (`tensorbank_import_memories`) does not check or renew the hold, so run one import in one chat. A chat that
comes back to an import after a pause asks for it again by `work_id` first. If a final batch's answer was lost and the retry
says "This import is finished, was cancelled, or is more than 7 days old", check Operations → Work queue (or ask the
owner) whether it finished before starting a new import: a finished import should not be started again. A worker silent for more than 30 minutes can be overtaken by another; its late result is still accepted
once. Disabling or removing a connection ends its holds at once; changing a route or a connection's read limits does
not, and the held items may wait up to 30 minutes. TensorBank's built-in OpenRouter worker holds nothing: it leaves
items another connection holds, but while it is in the middle of a call (seconds to a minute) a connected app can be
handed the same item; whichever result arrives second is refused, as before the lease.
