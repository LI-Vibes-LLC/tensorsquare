# Retention rules

Operations → Retention. A rule matches records by tag, source, type or project and an age in days
(by when the record was written: the source's date if it has one, otherwise when TensorBank got it),
and does one of two things to each match:

- **Archive**: the record leaves search, Today and the Library's default view, but apps and bots
  that may read it still can, by id.
- **Retire**: archived, and tagged `retired`, which takes it out of reach of every app and bot.
  The owner still sees it in the Library. (Tagging a record `retired` by hand does the same.)

A retire rule also takes records already archived (by another rule or by you), so archiving after 30 days
and retiring after 90 both happen. It takes superseded records too (an app can still fetch one by its id): they
gain the tag and stay superseded, and Restore leaves them superseded. Renaming a project carries its rules to the new name (moving it to no
project is refused while a rule applies to it).

Rules run every hour, up to 500 records a run; **Apply now** runs them at once. Pinned records are
never touched, and a rule never deletes anything: to delete records, use **Delete** on a record or in the
Library's bulk actions ([Deleting records](deletion.md)).

Everything a rule did is listed under **What the rules did**. **Restore** makes the record active
again, removes the `retired` tag the rule added, and exempts the record from rules from then on (so
the next run doesn't archive it again). Removing a rule stops it; records it already changed stay as
they are until restored.

Summaries, digests, answers and anything else built on or citing a retired record are out of reach of
apps and bots too (the same lineage rule as for deleted records).
