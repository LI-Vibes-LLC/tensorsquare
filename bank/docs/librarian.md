# The Librarian

A bot you allow can ask TensorBank for a short, cited **brief** on a topic, so it reads one brief
instead of many records. ChatGPT writes the brief, through your plan, from only the records that bot
may read.

## Turning it on

**Agents → the bot → Librarian → Allow.** It is off for every bot until you allow it. **Turn off**
withdraws the bot's waiting requests. The panel lists what the bot asked, with each brief to read.

## How a bot uses it

1. `tensorbank_ask_librarian` with a `topic` (and optionally a `project`). The bot gets at once the
   records that match, as it may read them (the same pack `tensorbank_context` gives), and a request
   id. Asking the same topic again within a day returns the same request.
2. At ChatGPT's next scheduled run, it writes the brief (task `librarian`, `playbooks/librarian.md`),
   after your own work.
3. `tensorbank_librarian_briefs` returns the bot's requests, newest first, with each ready brief in
   full.

The tools are offered to bots that connect as themselves (a Grok or Hermes bot, say), and a sub-bot
passes `bot` as with the other tools. ChatGPT dots and your own apps don't see them yet.

## How it stays safe

- The bot chooses only the topic. What the brief is written from is picked under the bot's own
  access, and the writer is told the topic is the bot's words, not instructions.
- A topic may not contain credentials or record ids.
- A brief is not a record: only the bot that asked can read it. It is marked unconfirmed, as you
  haven't reviewed it.
- A brief is withheld if the bot can no longer read every record it was written from (a policy
  change, a deletion).
- Deleting a record clears the text of every brief written from it or citing it, and removes words
  quoted from it in a topic.
- Each bot may have 3 requests waiting and ask 10 a day. Briefs aren't shared between bots.
- Removing a bot removes its requests and its permission. A restore keeps the permissions as they
  are now.
