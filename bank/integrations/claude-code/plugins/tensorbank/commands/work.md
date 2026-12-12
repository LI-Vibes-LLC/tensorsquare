---
description: Do TensorBank's pending AI work (digests, briefs, commitments, briefings, indexes, answers)
argument-hint: "[task] [max items]"
allowed-tools: mcp__plugin_tensorbank_tensorbank
---

Do TensorBank's pending AI work with the TensorBank tools. Use the `tensorbank-worker` subagent for it, so the
records it reads don't fill this conversation, and pass it these instructions and the arguments: $ARGUMENTS

1. Call `tensorbank_next_work` (for the task named in the arguments, if any). It returns work items, the
   playbook to follow and `other_pending` (other tasks with work waiting).
2. For each item, follow the playbook exactly, using only the records the item gives. Cite them inline as
   `[rec_…]` with their `record_id`, and copy any quotes verbatim.
3. Submit each result with `tensorbank_submit_result`, passing the `playbook_version` and `playbook_sha256`
   the playbook states. If a submission is rejected, fix what the errors name and submit again, at most twice;
   if it still fails, set the item aside with `tensorbank_hold_work` and a reason. If it says the item was
   withdrawn or is routed to another worker, move on.
4. Then the next batch, and the other pending tasks, until nothing is left or the maximum number of items
   in the arguments is reached.

Never include a credential (a password, token or key) in anything you submit. Finish with
`tensorbank_report_run` (a few lines for the owner) and a short count of what was submitted, by task, and
anything that failed.