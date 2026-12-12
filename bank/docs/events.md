# MCP Events

TensorBank's MCP endpoint (`https://<your TensorBank>/mcp`, your TensorBank's public address followed by `/mcp`) offers **MCP Events**: an app or bot
connected to TensorBank can ask to be woken when something happens, without you opening a chat.
ChatGPT supports this in **Work chats** (on the web, and in the desktop app with Cloud selected) and
in **dots**. ([OpenAI: MCP Events](https://developers.openai.com/plugins/build/mcp-events); the MCP
events spec is still a draft.)

## Events

| Event | For | Arguments | What it says |
| --- | --- | --- | --- |
| `work.pending` | your apps | `task` (optional) | AI work waits for this connection: how many items, by task. At most every 15 minutes, when work comes in. |
| `schedule.fired` | your apps | `schedule_id` (optional) | A schedule you set woke it (Operations → Schedules, route **MCP Events**), with what waits for it. |
| `watch.hit` | your unlimited apps | `watch_id` (optional) | New finds for your watched questions: which watch, how many, their record ids. |
| `commitment.due` | apps and bots | `days_ahead` (0-14, default 1) | Open commitments coming due: ids, due dates, source records. Each once per due date. |
| `handoff.ready` | apps and bots | none | Work was handed to it ([Handoffs](handoffs.md)): which handoffs, from whom. |
| `brief.changed` | apps and bots | `project` (optional) | A project's brief it reads changed ([Project briefs](briefs.md)): the project, the brief's id, and whether it is still waiting for your review. Bots get the one you accepted, unless you let them read the newest. Not sent for briefs already there when it subscribed. |
| `records.new` | apps and bots | `project`, `type` (optional) | New source records it may read: how many, and up to 20 ids. Not ones it saved itself. At most every 15 minutes. |

Every event is a pointer: ids, counts and short names, never what a record says. The app then reads
with its usual tools (`fetch`, `tensorbank_next_work`, `tensorbank_watches`, `tensorbank_commitments`),
under its own access as it is at that moment. What it may read is checked again before every event is
sent: a bot sees only events for what its policy lets it read, a limited app never sees watched
questions, and a connection disabled or removed is sent nothing. A dot names itself with `bot` in the
arguments, as on the tools.

What an event says is worked out again before each attempt, retries included: a record it may no
longer read is left out (and the count with it), and an event left with nothing isn't sent. A
subscription lives only as long as the sign-in it was made with: once that is revoked (the app
disconnected, the connection removed, the owner account reset), nothing more is sent.

No subscription is sent more than 12 events an hour.

## How it works

1. The app calls `events/subscribe` with the event, its arguments, and a delivery: an https address
   it receives events at and a signing secret (`whsec_…`) it chose.
2. TensorBank checks the address first: it posts a signed challenge
   (`{"type":"verification","challenge":"…"}`), and the address must send the challenge back. Only
   then is the subscription made. A private or local address, or one that doesn't answer, is refused.
3. The subscription lasts the time granted (asked for by the app, between 5 minutes and a day; an
   hour by default). The app renews it before then. A new secret on renewal is signed alongside the
   old one for an hour.
4. When the event happens (checked every minute), TensorBank posts it:
   `{"eventId", "name", "timestamp", "data", "cursor": null}`, signed the
   [Standard Webhooks](https://www.standardwebhooks.com/) way (`webhook-id`, `webhook-timestamp`,
   `webhook-signature`) with `X-MCP-Subscription-Id`. A failed delivery is tried again after 1, 5 and
   15 minutes under the same `eventId`; not after 410, 413 or a redirect. Every attempt is in
   **Operations → Automation → Schedules → Wake-up history** (route `mcp-events`).

Earlier events aren't replayed: a subscription starts from when it is made.

**Operations → Automation → Schedules → Event subscriptions** lists every subscription: which connection, the
event, when it must be renewed by, its last send. **Remove** ends one (the app may subscribe again).
Removing a subscription (or the app unsubscribing) calls off every event still to be sent to it. A
restore, or resetting the owner account, removes them all (each app subscribes again when it
reconnects).

## Trying it in ChatGPT

1. Refresh the TensorBank connector in ChatGPT (Settings → Apps → TensorBank), so it sees that
   TensorBank offers events.
2. In a **Work chat** with TensorBank on, ask: *"Subscribe to TensorBank's work.pending event. When it
   fires, do the pending TensorBank work."*
3. The subscription should appear under Event subscriptions. When work next comes in, the delivery
   shows in Wake-up history, and the chat picks up the work.

For a scheduled wake instead: ask it to subscribe to `schedule.fired`, then add a schedule in
Operations → Schedules with the route **MCP Events** for that connection.

## Details for implementers

- Methods: `events/list` (with `inputSchema` and `payloadSchema` for each), `events/subscribe`
  (returns `id`, `refreshBefore`, `cursor`, `truncated`), `events/unsubscribe` (always `{}`).
- The capability is advertised as `"events": {}` in the answers to `initialize` and
  `server/discover`.
- Subscription ids are derived from the subscriber, the address, the event and its arguments, so
  subscribing again renews the same one.
- Errors:
  - `-32602`: bad arguments, address or secret.
  - `-32023`: no such event.
  - `-32024`: forbidden.
  - `-32025`: too many subscriptions (20 per connection).
  - `-32015` `CallbackEndpointError`: the address failed the challenge, with `data.reason` one of
    `challenge_failed`, `timeout`, `connection_refused`, `tls_error`, `http_4xx`, `http_5xx`.
- Code: `apps/server/src/events.ts` and `apps/server/src/mcp/events.ts`.
