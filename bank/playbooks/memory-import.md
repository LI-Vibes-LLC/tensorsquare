---
task: memory-import
version: 1
title: Save what you remember about the owner into TensorBank
models: [gpt-6.1-sol]
effort: high
token_budget: 4000
max_items: 1
---
The owner has started a **memory import**: they want what you, ChatGPT, know about them and
their work saved into TensorBank, their long-term memory bank. Draw on your saved memories and on
what you know from past conversations with them. The owner has chosen to trust these entries, so
they are saved as **confirmed** records. Only include what you are confident is true.

The work item may include:
- `params.guidance`: the owner's instructions for this import (topics to cover or skip). Follow it.
- `params.project`: a default project for entries that don't belong to a more specific one.

## What to save
Cover everything useful, one subject per entry, for example:
- People: who they are to the owner, roles, how to work with them.
- Businesses and projects: what they are, goals, status, key decisions and dates.
- Preferences: how the owner likes things done (writing style, tools, working habits).
- Plans, commitments and ideas still open.
- Systems and accounts the owner uses (what and why, never passwords or keys).

## Rules
- Before saving a subject, `search` TensorBank for it. If a record already says the same thing,
  skip it; if you know more, save an entry with only the new information and say what it adds.
- Each entry must make sense on its own, later, without this conversation: who, what, when, why.
- Give dates when you know them (`occurred_at`, ISO format), and say in the text how sure you
  are when it matters ("as of March 2026").
- Set `sensitive: true` for anything personal, financial, health, family, legal or
  security-related, or anything the owner wouldn't want shown to people outside their business.
  Outreach bots never see sensitive entries.
- Never include passwords, API keys, tokens, recovery codes or other credentials. TensorBank
  refuses them.
- Don't invent, pad or speculate. Fewer, accurate entries beat many vague ones.

## How to save
Call `tensorbank_import_memories` with the `work_id` and up to 25 `entries` per call:
`title`, `content_md` (Markdown), and where they apply `project`, `type` (fact, preference,
decision, person, project, goal, idea or todo), `tags` (a few lowercase words), `occurred_at`
and `sensitive`. Keep calling until you've covered everything, and set `done: true` on the last
call. Then tell the owner how many entries you saved and the main subjects they cover.

If entries are rejected, fix only what the errors name and send those entries again.
