# Handoffs

A **handoff** passes a piece of work from one agent to another, or from you to one. It carries:

- the goal;
- the records the work rests on, each kept at the version it was handed over at;
- the questions still open;
- optionally, a project as its scope.

The receiver doesn't need anything copied between chats.

## How it stays safe

- The pack is put together when the receiver reads it, under the **receiver's** access as it is
  then, never the sender's.
- A named record the receiver may not read is left out. Only how many were left out is said.
- Supporting records for the goal come from what the receiver may read. A goal too short to search on (fewer than
  three words beyond the commonest, like "wake test") gets none, and the pack says so.
- The sender can only name records it may read itself.
- A handoff can't be changed once made. A new one can replace it (`supersedes`), which closes the
  old one.
- The goal and questions are the sender's words. They may not contain credentials or record ids:
  records go in the record list.
- A record that changed since it was handed over is shown as it was then, marked *changed since*.
- A record deleted since takes the goal's or a question's words that quoted it with it, as in the
  audit log.
- Gmail and Calendar records are only ever given as they are now, never an earlier version.
- Everything in a pack, supporting records included, is read at one moment, so a change of access
  partway through can't leak into it.
- The whole pack, as the receiver reads it, stays within its size budget (`max_chars`). Handed-over
  records that don't fit are counted, not dropped silently.
- Quotas: 30 handoffs an hour per connection (its dots and sub-bots counted with it), 20 open per
  sender and receiver. Closed handoffs are kept 90 days.

## For agents

| Tool | Does |
| --- | --- |
| `tensorbank_handoff` | Hands work to another connection or bot, by its name: `to`, `goal`, `record_ids`, `questions`, `project`. |
| `tensorbank_handoffs` | Without an id: the handoffs made to you that are still open. With `handoff_id`: that pack, as you may read it (it is then marked taken). Add `close: true` when you are done. |

An agent subscribed to the MCP event `handoff.ready` ([MCP Events](events.md)) is woken when work is
handed to it. A connection that can't subscribe (T3 Code, which runs Claude Code on your PC) is woken by
a trigger you add for it that fires on handoffs ([Triggers](triggers.md#with-t3-code)). A dot or
sub-bot names itself with `bot`, as on the other tools. Any connection or bot
may hand work to any other: the pack never shows the receiver more than it may read.

After an update that adds these tools, refresh the connector in ChatGPT (and reconnect Claude.ai) so
they appear.

## For you

**Operations → Handoffs** lists outstanding handoffs (tick *closed ones too* for all), a page at a time
(*Show more*). From there:

- **Hand work to an agent** makes a handoff from you.
- **As it sees it** shows a pack exactly as its receiver would get it now. A ChatGPT dot is shown
  through the connection it last came through, whose limits apply too (named under the pack).
  Viewing it records nothing and leaves it open.
- **Close** ends one.
