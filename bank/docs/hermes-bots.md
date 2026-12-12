# Connecting Hermes (Grok) bots

The research and outreach bots run on Hermes Agent (Nous Research). Each bot connects to
TensorBank's MCP server as its own connection, under a policy you set in the admin GUI. This is
the early build-out: bots can search, read and save memories, but they get no AI work-queue
access. TensorBank never acts on X for them.

## 1. Create the bot in TensorBank

In the admin GUI, open **Agents → Add a bot**. Give it a name (for example `Scout`) and a team
(for example `research`). Bots in the same team can read each other's saves.

Then open **Edit policy**:

| Setting | Default | Meaning |
|---|---|---|
| Read what its team saved | on | Records saved by bots in the same team. A bot with no team reads only its own saves. |
| Also allow | none | Extra records by project, tag, source or type, e.g. *project is Public research*. |
| Always deny | none | Records it may never read, even if allowed above. **Deny wins.** |
| Inbox project | `Agent inbox` | Every save goes here, unreviewed and tagged `team/<team>`, whatever project the bot asks for. |
| Saves per hour | 60 | A rate limit for this bot. |

The preview shows how many records the policy makes readable, with examples, before you save it.
Records you reject, Gmail, and deleted records are never readable by bots. Links to records a bot
can't read are hidden from it.

## 2. Point Hermes at TensorBank

On the machine where the bot runs, add this to `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  tensorbank:
    url: https://<your TensorBank>/mcp   # your own address, from the admin GUI's Connections screen
    auth: oauth
```

Hermes discovers TensorBank's sign-in settings, registers itself, and opens a browser for
approval the first time it connects. It stores tokens under `~/.hermes/mcp-tokens/`, not in the
config file. On a headless server, Hermes asks you to paste the redirect URL back. See the
[Hermes MCP config reference](https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference).

**One Hermes profile per bot.** Each bot needs its own token store (its own Hermes home or
profile), so each one signs in as its own connection.

## 3. Approve it as the bot

On the TensorBank page that opens:
1. Under **Connect as**, choose the bot, e.g. **Scout (bot, team research)**. Don't choose
   *New connection*: that would create an unrestricted assistant connection, not a bot.
2. Sign in with your password and authenticator code, then **Approve**.

The bot gets `memory:read` and `memory:write` only, and the **Agents** screen now shows it as
*connected*.

## 4. What the bot can do

| Tool | Behaviour for a bot |
|---|---|
| `search` | Keyword and meaning search over what its policy allows |
| `fetch` | Full record, if its policy allows it |
| `tensorbank_save_memory` | Saved to its inbox project (or another its policy lists), unreviewed, under its rate limit |
| `tensorbank_update_memory` | A new version of one of its own saves (same id, history kept), unreviewed again, under the same rate limit |

A bot whose policy allows no saves (0 an hour) is read-only: it isn't offered the save, update or propose tools.

Every search, read and save is in **Operations → Activity** under the bot's name. Review its saves
under **Library → Written by: ai, Review: unreviewed**, or the project filter for its inbox.
Disable a bot from **Agents** or **Connections**: its tokens are revoked at once.
