# Lessons from your corrections

When you correct what an AI or a bot wrote, the correction can teach something: a fact it got
wrong, how you like things written, or what a writer should never do. TensorBank keeps your
corrections, ChatGPT proposes what they teach, and **you** decide what is kept.

## What counts as a correction

- Editing the text of a record an AI or a bot wrote: a summary, a brief, an answer, a bot's save.
- Editing your own notes, or a source's records (an email, a document), is not a correction.
- TensorSquare will send its own corrections (your edits to a bot's held message).

Only the words you **added** are kept, with how many lines you took out, and only while they are still
there: edit the record again to take some out, and they leave the correction too (a batch already
waiting for ChatGPT is withdrawn and queued again without them). What you removed is never
kept or sent anywhere: you may have taken it out on purpose.

## How lessons are proposed

Once a day (the built-in **Learn from corrections** schedule, 06:30; Operations → Schedules), a
batch of up to 20 corrections goes to ChatGPT with the corrected records as they are now. ChatGPT
proposes up to five lessons per batch, each:

- a **fact**, a **preference** or an **instruction**;
- scoped to **everywhere**, **one project**, or **one bot**;
- citing the corrected records it comes from.

Many batches teach nothing, and then nothing is proposed.

## Reviewing them

**Review → Lessons** shows the proposals, a few a day (10 by default; change it at the top of the
lane, or set 0 to stop learning from corrections). For each:

- **Adopt** saves it as your own confirmed memory (type *memory*, tagged *lesson*), citing its
  evidence. **Edit** first to change its words, kind or scope.
- **Decline** sets it aside. The same lesson is never proposed again.
- **Stop learning from …** mutes corrections of that bot's or app's work (a batch waiting for ChatGPT
  with one of them is withdrawn at once). Unmute it at the top of
  the lane.

Nothing is ever adopted without you. A lesson proposed again (from more corrections) is shown once,
with how many times it was proposed.

## What an adopted lesson does

It is a record like any other you saved: your apps find it, and bots find it as their access
allows. A lesson scoped to a project is filed in that project. A lesson scoped to **one bot** is
read by that bot (and its sub-bots) only, of all your bots; your own apps still see it.

## Deleting

Deleting a record withdraws, at once, every lesson not yet adopted that was learned from it. Once it
is purged, its corrections go, and so does every copy of them in TensorBank's work history. A lesson
you adopted keeps citing the records it was learned from (all of them, not only the ones ChatGPT
cited), so who may read it follows them; deleting the lesson itself leaves nothing of its words in
its proposal.
