# Keeping the bank in order

Two tools help keep what the bank knows correct: one list of what needs attention, and, for any
record, what is built on it.

## The maintenance queue

**Review → Maintenance** lists everything that needs attention, in one place:

| Kind | What it is |
| --- | --- |
| Contradictions | Records ChatGPT found contradicting each other, not yet resolved. |
| Broken links | Records built on one that was deleted, or naming records the bank doesn't have. |
| Out of date | Summaries, digests, briefs and answers written from records that changed since. |
| Unanswered | Questions you asked in Ask that are waiting for you, waiting over a day, or were withdrawn. |
| Expired | Records past the *valid until* date you gave them. |
| Unreviewed | Records you haven't confirmed yet. |

The list is ranked by **what is built on each item**: records that derive from it or cite it, with a
project brief counting three times, plus its other uses (a bot's index, an open handoff). A
contradiction counts what is built on the records it names. Ties go by kind (in the order above),
then the oldest first.

From the list:

- **Refresh** an out-of-date record: the work that wrote it is queued again.
- **Ask again** an unanswered question: the same question, with the same records.
- **Resolve in Contradictions** opens that lane.
- Anything else opens where it lives (the record in the Library).

## What is built on a record

A record's page has a **Used by** tab. It lists:

- every record built on it, nearest first: what derives from it or cites it, and what is built on
  those in turn;
- its other uses: a bot's index (which you can refresh), open handoffs naming it;
- who has read it.

Tick the ones to **Refresh**, or pick the out-of-date ones. Each refresh queues the work that wrote
it again, from the records as they are now:

| Built on it | Refreshing it |
| --- | --- |
| A digest | Plans the digest again. |
| A project brief | Refreshes the brief (as **Refresh now** on the project's page). |
| An answer | Asks the question again, with the same records. |
| A topic summary | Summarizes the topic again. |
| A briefing | Rebuilds it for its own day or week. |
| A contradiction check or commitments reading | Schedules the check again. |
| Your own notes, a source's records, a bot's saves | Not refreshed: whoever wrote them edits them. |

After you edit a record, its page opens **Used by** if anything there can be refreshed.

A handoff isn't rewritten: its receiver sees the record as it was handed over, marked *changed
since*.

## Copies the bank can't remove

When an app or bot reads a record, it may keep what it read in its own memory or chat history.
TensorBank can't reach those copies. **Used by** and the delete dialog name who has read the record
(fetched it, or was given it in a search, a context pack or AI work; what was given is known for the
last 90 days),
so you can ask in each one. Deleting a record still removes it, and what is built on it, from
everything TensorBank gives out.
