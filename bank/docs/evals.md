# Evaluating playbooks

Each AI task (summaries, digests, commitments, answers, voice guides…) follows a playbook:
`playbooks/<task>.md`. To change one with confidence, compare it with the version in use on work it
has already done. Open **Operations → Playbooks**, then **Evaluate** on the playbook. Summaries,
digests, commitments, conflict checks, project briefs and answers can be evaluated; memory imports,
bot indexes, briefings and voice guides can't yet (their work carries more than records: catalogs,
copied context or voice material).

## Cases

A case is a finished work item of that playbook: its records and its parameters (an answer's
question, a digest's part…). Its records are compared on the text they have when you add the case:
if one changes later, the case can't be run until you remove it and add a newer finished item
instead (a work item whose records changed after it was done can't become a case). Add cases from
the list of finished work; give each a
name, and if you like a line on what a good result does there (for you, when comparing). Up to 30
per playbook.

## Candidates

**Draft from vN** opens the playbook in use, frontmatter included, with its version raised by one.
Edit it and save it as a candidate: it must be a valid playbook of the same task, with a version
above the one in use.

## Running an evaluation

**Evaluate** on a candidate queues every case twice, once under the playbook in use and once under
the candidate, as work for your AI worker (task `playbook-eval`; each item carries the playbook to
follow). The worker does them as it does any work: ChatGPT, Codex or Claude Code, never OpenRouter,
and never a connection you have limited. Nothing it writes for an evaluation is saved as a record:
the outputs are kept with the evaluation. One evaluation of a playbook runs at a time; cancel it to
start another. Each item is checked as the evaluated task's work is: if one of a case's records is
changed, removed or restricted before both versions are done, the case is withdrawn from the
evaluation (both outputs and your verdict), so the two are always written from the same records.

**Compare** shows each case's two outputs side by side. Mark which is better (or the same); the
counts show on the list of evaluations.

## Promoting

**Promote** makes the candidate the playbook in use. It is kept in TensorBank's database (so
backups carry it) and used in place of the repository's file while its version is higher; a later
version of the file (from an update) takes over again. **Back to the file** undoes a promotion. A version number names one text only: a new
candidate's version must be above every version promoted before, even one reverted since. Work queued under the old version is answered under the new one: the worker is told the version
changed and asks again.
