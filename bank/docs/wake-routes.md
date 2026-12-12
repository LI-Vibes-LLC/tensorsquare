# Waking agents: every route

TensorBank can start an agent working without you opening a chat: when work waits for it (Operations
→ Workers → Wake a worker), on a timetable (Operations → Schedules), or when something happens (MCP
Events). Every route works the same way:

- A wake carries a pointer and counts, never your records. The agent reads through its own TensorBank
  access.
- It is signed, retried under one id, and duplicates are dropped.
- Its connection's access is checked again before every attempt.
- Every attempt shows under Operations → Automation → Schedules → Wake-up history.

Each route shows how far it is proven:
- **live-verified:** its receiver has answered;
- **contract-tested:** proven against a stand-in in the tests;
- **untested.**

| Agent | Route | You set up | Status |
| --- | --- | --- | --- |
| ChatGPT Work chat or dot | **MCP Events** ([MCP Events](events.md)) | Refresh the connector; in the chat, ask it to subscribe | contract-tested |
| ChatGPT workspace agent (Business, Enterprise) | Trigger, kind **ChatGPT workspace agent** | In ChatGPT Admin: turn on Workspace agents and personal access tokens, create a token with the "Workspace Agents" scope, and publish the agent's API channel (its `agtch_` trigger id) | contract-tested |
| Claude Code in Anthropic's cloud | Trigger, kind **Claude Code routine** | At claude.ai/code/routines: a routine with the TensorBank connector, an API trigger, and its token | contract-tested |
| Claude Code or Codex on your PC | **No wake** (pull) | Run the PC worker (`tb-worker.sh` from `packaging/unix` on Linux and macOS; the Windows installer is not in the public release yet): the PC asks every 15 minutes, starting the agent only when work waits | live (the PC worker) |
| T3 Code | Trigger, kind **Webhook**, signed GitHub style, when work waits or when something is handed to it | T3 served on your tailnet (Tailscale HTTPS), its name in `TB_TAILNET_WEBHOOK_HOSTS`, and a T3 scheduled task with a webhook trigger ([Triggers](triggers.md#with-t3-code)) | contract-tested |
| Hermes Agent | Trigger, kind **Webhook**, signed **Hermes Generic V2** (or GitHub style) | A webhook route on your Hermes gateway (`hermes webhook subscribe …`) with its secret | contract-tested |
| Anything else that starts on an HTTPS request | Trigger, kind **Webhook**, signed GitHub style, **Standard Webhooks** or not at all | Its address (and secret) | contract-tested |
| Grok bots (Fenna) | **No wake** (pull) | Nothing: Grok has no way to be woken from outside, so the bot picks things up on its own routine. (Grok models can do TensorBank's AI work through OpenRouter, under its cap.) | none |
| Email | Not built | It would need Google with permission to send mail: a new permission, so it waits for your decision | none |

## Tokens and tests

A workspace agent's access token and a routine's token are stored sealed and never shown again.
**Test** really wakes the agent: a workspace agent starts a run, and a routine starts a session.

## Retries

- **Webhooks** are tried again after 1, 5 and 15 minutes on anything but 2xx, 410, 413 or a redirect.
- **A workspace agent** gets the same `Idempotency-Key` (the wake id) on every attempt, so it never
  runs twice. It is tried again after no answer, 408, 425, 429 or 5xx.
- **A Claude Code routine** has no such key. It is tried again only when the request can't have
  started a session: the connection was refused before sending, or the answer was 408, 425 or 429.
  After no answer, a 5xx, or an attempt cut short by a restart, it may or may not have started, so it
  is not sent again. The log says so.
