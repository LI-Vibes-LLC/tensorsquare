# Waking a worker (triggers)

**Operations → Workers → Wake a worker** lets TensorBank start a worker itself: when work waits for a
connection, or (if you choose **Wakes it when: something is handed to it**) when a handoff is made to it
([Handoffs](handoffs.md)), it calls a trigger. A trigger is a **webhook** (signed GitHub style, the
[Standard Webhooks](https://www.standardwebhooks.com/) way, Hermes Agent's Generic V2 way, or not at
all), a **ChatGPT workspace agent**, or a **Claude Code routine**. Every route, and what each needs
from you: [Waking agents](wake-routes.md). That connection may take the work now under its route (a worker
second in line isn't woken before the fallback time). Calls come at most once per wait you set. It is
checked every 5 minutes. A webhook can also be woken on a timetable: see [Schedules](scheduling.md).

The request carries counts only, never record content:

```json
{"event": "tensorbank.work_pending", "wake_id": "wak_…", "connection": "Claude Code", "pending": 3, "by_task": {"digest": 3}, "at": "2026-10-24T13:00:00.000Z"}
```

A trigger that fires on handoffs is called once for each new open handoff to its connection (a few
together if they came at once), with the handoffs' ids and who they came from, never their goal or
records. If they were all taken or closed before it went, it isn't sent:

```json
{"event": "tensorbank.handoff_ready", "wake_id": "wak_…", "connection": "Claude Code", "handoffs": [{"handoff_id": "hnd_…", "from": "ChatGPT"}], "at": "2026-11-04T16:00:00.000Z"}
```

With a signing secret it is signed as GitHub signs webhooks: `X-Hub-Signature-256: sha256=<HMAC-SHA256
of the body>`. The URL (often a credential itself, its host included) and the secret are stored sealed;
afterwards the trigger is shown and logged by its name only. **Test** sends a `tensorbank.test` event.

Every call is in the wake log (**Operations → Automation → Schedules → Wake-up history**). A call that fails is
tried again after 1, 5 and 15 minutes under the same `wake_id` (also sent as the
`X-TensorBank-Wake-Id` header, so a receiver can drop a repeat), except when the receiver answers 410
or 413, or redirects. TensorBank never calls an address on a private or local network (checked when
the webhook is added and again, on what the name resolves to, each time it is called), and never
follows a redirect. The one exception is a tailnet machine named in the server's configuration (see
below), for a webhook you add: nothing an app sets up (an MCP Events subscription) can reach it.

## With T3 Code

T3 Code can run a scheduled task on each request to a webhook. That task can be a Claude Code thread
with the TensorBank plugin ([Claude Code](claude-code.md)), so TensorBank calls T3, and T3 has Claude
Code do the work on your subscription. Here it is woken for handoffs (ChatGPT hands Claude Code a
piece of work); ChatGPT does the queued AI work.

T3 is reached over your tailnet, never the internet:

1. In T3 Code, turn on **Tailscale HTTPS** (port 443). T3 stays on your PC's loopback address;
   Tailscale serves it at `https://<your-pc>.<tailnet>.ts.net`, for your tailnet only.
2. In the Tailscale admin's access controls, let the server reach only that port on your PC (a rule
   from the server's tailnet addresses to the PC's, `tcp:443`), and nothing else.
3. On the server, `TB_TAILNET_WEBHOOK_HOSTS=<your-pc>.<tailnet>.ts.net` in
   `/srv/tensorbank/config/tensorbank.env`, then a restart. Only names listed there can be called; the
   name is looked up through Tailscale's own resolver (100.100.100.100), must come back as Tailscale
   addresses (never the server's own), and its certificate is checked.
4. In a T3 thread in this project, ask for a webhook scheduled task bound to that thread, with a
   prompt such as *"Read your TensorBank handoffs with tensorbank_handoffs, do each, and close it when
   done."* If you want it signed, give T3 a signing secret when it asks (privately, never in chat), and
   use the same one here.
5. T3 shows the task's webhook URL. Add it here with **Add a trigger**: kind **Webhook**, **Wakes it
   when: something is handed to it**, for the **Claude Code** connection. **Test** checks it answers.

The same works for any service that starts an agent on an HTTPS request (Hermes Agent's webhook
routes accept the GitHub-style signature).
