# TensorBank skills for ChatGPT and Codex

`tensorbank-scheduled-work/` is a skill in the standard `SKILL.md` format (a folder with a `SKILL.md`). It teaches a
GPT model (written for GPT-6.1 Terra) to work through TensorBank's AI work queue on a schedule, including the bot
indexes, and to leave a report in Operations. The playbooks TensorBank hands out still decide the content of each
result; the skill covers the run around them: the budget, the order, rejections, setting items aside, what never to
do unattended, and the report.

## Deploying
- **ChatGPT:** add the `tensorbank-scheduled-work` folder (or a zip of it) as a skill, and keep the TensorBank app
  enabled for the chat or scheduled task that uses it.
- **Codex:** copy the folder to `~/.codex/skills/tensorbank-scheduled-work/`. Codex needs its own TensorBank
  connection (`docs/chatgpt-work-and-codex.md`).

## A scheduled task
Create it in a chat with TensorBank turned on (Work mode had no app tools in our tests), with this prompt:

> Use the tensorbank-scheduled-work skill: do one run of TensorBank's work queue, including the bot indexes, and
> report what you did.

Every three or four hours is enough. Each run takes at most 15 items, and the next one continues the queue.

**Upgrading TensorBank:** replace the uploaded skill folder with the new one, and refresh the TensorBank connector in
ChatGPT. An older copy of the skill keeps its old instructions: it does not leave memory imports out of `auto`, so it
can hold an import away from the chat you use for it.

## Notes
- The playbooks are tuned for `gpt-6.1-sol`. Results from another model are accepted and labelled with the model's
  name, and the audit log records which model was recommended.
- The skill skips `memory-import` items. Run those in a chat you're watching, because they are saved as confirmed
  records.
- After TensorBank's tools change, refresh the TensorBank app in ChatGPT, because it keeps the tool list from when it
  was connected.
