# Model Lab

Operations → Model Lab shows how fast, how costly and how good each model is at TensorBank's AI work, and lets you try
another model on recent work before switching to it.

## Metrics

Every accepted result records:

- the model its worker reported;
- the effort, if the worker reported one (the optional `effort` field of `tensorbank_submit_result`, kept only as one of
  minimal, low, medium, high, xhigh or max);
- the time from the moment the worker was handed the item to the accepted result;
- the characters it was given and wrote;
- how often it was rejected first.

Results are grouped by task, model and effort, with the median and 90th-percentile time, and time per 10,000 characters
given, so long and short items compare fairly.

Tokens appear where TensorBank can see them:

| Worker | Tokens |
| --- | --- |
| OpenRouter | Exact, per call, with cost. |
| Claude Code or Codex run by `tb-worker` (PC, server, Mac, Linux) | The run's total, reported after the agent ends (`tensorbank work:usage`), shared evenly among the results it submitted (shown with ≈). The worker reads the agent's JSON output in memory and keeps only the counts; nothing else is written anywhere. |
| ChatGPT (the app, scheduled tasks) | None: ChatGPT doesn't report them. Speed, size and quality still are. |

## Trials

A trial has another model redo recent finished work of one task (summarize, digest, brief, commitments, conflicts or
answer) under the playbook in use, and compares each new result with the one produced in use.

- **Through OpenRouter:** choose the model and, optionally, the effort. TensorBank makes the calls at once, each
  reserved against the monthly cap like any OpenRouter call. The items' records go to OpenRouter and the model's
  provider. The scheduled OpenRouter worker never does trial work.
- **By one of your connections:** the items wait for that connection alone, as `playbook-eval` work. Run it with the
  model and effort you want to try, and name them in the trial's label.

What a trial uses and keeps:

- **Which work is used:** the most recent finished items whose records haven't changed since. Results you edited are left
  out.
- **Where results go:** they are kept with the trial, never saved as records.
- **When an item is withdrawn:** if its records change before the challenger does it, or the result in use is deleted.
  It keeps nothing then.

Each item is shown as A and B, with the sides drawn at random, once both results are in. Which is which, and what each
took, shows once you judge it. The result in use is shown as it was when the trial began, whatever is done to the record
since.

The two sides' totals over the whole trial show once they can't point to an unjudged item:

- time, input tokens and cost, once three items are compared or every compared item is judged;
- lengths and output tokens, once every compared item is judged.

An OpenRouter item counts every call made for it, a continued trial's earlier calls included. A trial is a small
sample: a direction, not a verdict.
