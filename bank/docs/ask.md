# Ask mode and ChatGPT work

**Ask** (in the admin GUI) answers questions from your own records:

1. You type a question. TensorBank immediately finds the evidence (keywords plus meaning) and
   shows it.
2. The question is queued as AI work (task `answer`). ChatGPT writes the answer through your
   subscription, following `playbooks/answer.md` (GPT-6.1 Sol at high effort). The answer:
   - uses only the evidence;
   - cites every claim as `[rec_...]`;
   - marks anything you haven't confirmed as *(unconfirmed)*;
   - says what's missing.
3. The answer appears in Ask and in the Library as an unreviewed record. It goes stale if its
   evidence changes.

To get an answer right away, use **Copy prompt for ChatGPT** and paste it into a ChatGPT chat in
**chat mode** with TensorBank turned on. Work mode has no plugin tools. The prompt names the
queued question's work item, so ChatGPT fetches exactly that question with its evidence and the
answer playbook, and saves the answer back to TensorBank (it shows up in Ask). If nothing matched
the question, nothing is queued and the prompt asks for an answer in chat only.

## One scheduled task for all ChatGPT work

Rather than one task per job, keep a single recurring ChatGPT scheduled task, created in chat
mode with TensorBank tagged and the model set to GPT-6.1 Sol. For example, every 2 hours:

> Use TensorBank: do all pending TensorBank work, following each task's playbook.

TensorBank's `tensorbank_next_work` lists the other tasks with pending work, so one run covers:
- summaries (`summarize`);
- graph topic syntheses;
- Ask answers (`answer`).

ChatGPT doesn't report failed runs, so the Overview raises an alert when work has waited more
than 24 hours.
