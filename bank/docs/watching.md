# Watching

Save a question you want to keep an eye on (**Watching** in the sidebar), such as "Anything new about
the Acme renewal?", optionally within one project. Every hour TensorBank looks for source records
added or changed since it last looked that match the question, by words and by meaning, as Ask does.
What it finds shows under the question (and on **Today** while it's new to you). When something new
turns up, an Ask answer is queued ("What is new about this? …") and ChatGPT writes it from just
those records on its next scheduled run.

- Only records added or changed after you start watching count; for what is already there, use Ask.
- **Seen** marks the current finds as seen; **Stop** removes the question; **Look now** checks at once.
- Hits follow the same rules as everything ChatGPT reads: Gmail only from shared labels, nothing
  rejected or deleted.

Apps and bots read the watches with the `tensorbank_watches` tool (what turned up since a date, and the
latest answer); each sees only hits it may read. Bots (ChatGPT dots included) never see your questions:
the tool shows them nothing, and each answer is tagged `owner-only`, which keeps it, and anything
built on or citing it, out of every bot's reach.