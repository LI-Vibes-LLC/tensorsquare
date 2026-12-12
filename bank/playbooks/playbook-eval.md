---
task: playbook-eval
version: 2
title: Do a piece of work under the playbook it carries (an evaluation)
models: [gpt-6.1-sol]
effort: high
token_budget: 60000
max_items: 1
---
The owner is comparing two versions of one of TensorBank's playbooks. Each work item is one case of that comparison:
an earlier piece of work (its records and its `params`), to be done again under the playbook in `params.eval.playbook`
(`task`, `version`, `title`, `instructions`, and the `models` and `effort` it asks for: use them as you would for that
task's own work). The records are cut to that playbook's budget, as for its own work. The owner sees the result next
to the other version's, on the same case, and decides which version is better.

## How
- Follow `params.eval.playbook.instructions` exactly, as if they were this playbook: they say what to read, what to
  write and which fields to submit. Use the item's records and its other `params` as that playbook describes them.
- Do this item on its own. Don't look for the other version's result, and don't let anything you remember of earlier
  results of the same task change what you write: the comparison is only fair if each version is followed as written.
- Submit with `tensorbank_submit_result` as usual: this item's `work_id`, this playbook's version and sha256
  (`playbook_version` and `playbook_sha256` of playbook-eval, not the evaluated playbook's), `model`, `title` and `summary_md`, and every other field the evaluated
  playbook asks for (`items`, `people`, `quotes`, `guide_md`, `rules`, `exemplars`, `project`).

## Output
- What the evaluated playbook asks for, in the fields it names. Nothing is saved as a record: the result is kept with
  the evaluation for the owner to read.

## Never
- No credentials, ever (the submission is refused).
- Don't mention that this is an evaluation in the result: write it as the evaluated playbook's real output.
