# Project briefs

Each project with enough records gets a **current-state brief**: what is current, what was decided,
what is still open, and what is an older baseline. ChatGPT writes it from the project's digests,
decisions, notes and imported memories. When those change, a new brief is written, at most once a day.

## Reviewing briefs

Until you accept one of a project's briefs, each new brief becomes current at once, as it always did.

Once you **accept** one (Projects → the project → *Accept this brief*, or confirm it in Review):

- A newer brief **waits for you**. The one you accepted stays current.
- The project's page shows what changed, section by section: sections added, removed and changed
  (line by line). A change only in whitespace isn't shown.
- **Accept** makes the newer brief current. **Reject** sets it aside. The same sources aren't written
  up again; the next brief comes once they change.
- If a third brief arrives before you decide, it replaces the waiting one.
- Rejecting the brief you had accepted ends the review. A waiting brief is set aside too (it was
  written from the one you rejected), the next brief is written from the project's records, and new ones
  are current at once again until you accept another.
- A waiting brief archived meanwhile can't be accepted: look at the page again.

## What bots read

Your own apps (ChatGPT, Claude, Codex) see both briefs; the newer one is unreviewed. Bots (dots and
sub-bots) read **the brief you accepted**. To let them read the newest instead, change it in
**Settings → Project briefs**.

Bots never see a brief written for your review, nor anything built on it, until you accept it: not
while it waits, nor once it is replaced, set aside or left behind by a project merge. After a restore,
bots read the newest only if both the restored and the earlier bank allowed it, a brief held on either
stays held, and a project whose briefs waited for your review still does (with no accepted brief in the
backup, the next one is current but kept from bots until you accept it).

## Freshness

The project's page also shows:

- the date of the newest source the brief is written from;
- when a brief was last written, and whether its sources have changed since;
- the last brief work, if it didn't finish (withdrawn, and why);
- the project's open contradictions, linked to Review.

**Refresh now** queues a new brief at once if its sources changed, whenever the last one was
written. It does nothing if the brief is already up to date, or if its digests aren't done yet.

Briefs are queued by the built-in **Refresh project briefs** schedule (every hour; Operations →
Schedules), which can be timed or paused on its own.

## For agents

An app or bot subscribed to the MCP event `brief.changed` ([MCP Events](events.md)) is told when the
brief it reads changes: the project, the brief's record id, and whether it is still waiting for your
review. It isn't sent for the briefs already there when it subscribed.
