# OpenRouter worker

TensorBank can do its AI work (summaries, digests, project briefs, commitments, briefings, answers,
contradiction checks, bot indexes) itself, through [OpenRouter](https://openrouter.ai), instead of
waiting for ChatGPT or Claude Code to pick it up. It is set up in **Operations → Workers → OpenRouter**,
and is off until you add a key and turn it on.

## Setting it up

1. On openrouter.ai, create an API key. Give the key a credit limit there too: a second cap,
   enforced by OpenRouter.
2. Paste it into **API key** and **Save key**. TensorBank checks it with OpenRouter, then stores it
   sealed under the connector key (like the Google credentials): it is never shown again, logged or
   put in backups readable without that key. **Remove key** deletes it and turns the worker off.
3. Choose a **default model** (an OpenRouter id such as `anthropic/claude-sonnet-5.5`; the box
   suggests from OpenRouter's list with prices) and, if you like, a different model per kind of work.
   `off` keeps a kind of work away from OpenRouter. Memory imports never go to it.
4. Set the **monthly cap**, how often it checks for work, and tick **Do work through OpenRouter**.

## The cap

Spend is counted per calendar month (UTC). Before each call TensorBank sets aside its worst case: the
prompt at one token per byte (no tokenizer makes more tokens than a text has bytes) plus each
message's framing, and the most the model may write (4,000 tokens, reasoning included) at the dearer
of its output and reasoning prices, at the model's listed prices, plus 25%. A call that would take the month past the cap isn't made; the worker stops
and says so on the card and under Alerts. Each request also carries OpenRouter's `max_price` at the very prices the reservation used, so it is only routed to
providers charging no more: the reserved worst case bounds what it can cost even if a listed price changes.
Each call is then settled at the cost OpenRouter reports. A server error from OpenRouter (5xx) keeps the call's
reservation counted, since it may still have been charged. A
call whose result never came back keeps its set-aside amount. A model OpenRouter lists no price for
isn't used.

## How it works

The worker is a connection of its own, **OpenRouter** (kind: assistant). Its results go through the
same checks as ChatGPT's (citations, verbatim quotes, credentials) and are saved as unreviewed derived
records. Read limits set on it in Connections apply, and disabling it there stops it at once. A result
TensorBank rejects is retried once with the reasons. After three failed calls on one item it leaves
the item to other workers.

With **Only providers that don't keep your data** ticked (the default), requests carry OpenRouter's
`data_collection: deny`, so they go only to providers that don't store or train on what they're sent.

To give OpenRouter a kind of work first, or only as a fallback, put it in that task's list above the
card (see [Workers](claude-code.md#doing-ai-work)): e.g. Claude Code first, then OpenRouter after 60
minutes.
