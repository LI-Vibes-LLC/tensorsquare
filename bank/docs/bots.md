# Bots: onboarding, indexes and saving

TensorBank's bots are your agents on other platforms: **ChatGPT dots** (such as Juno), **Grok
Bots** (such as Fenna), **Hermes Agent** bots and any other app that connects to remote MCP
servers with OAuth. Each bot is its own connection:

- it reads only what its policy allows;
- it starts from **its own index**, a short map written for it by ChatGPT;
- it can **save new records**, which land in its own inbox, unreviewed, for you to check. Bots
  never edit or delete existing records;
- everything it does is audited under its name (Operations → Activity), and you can cut it off on
  its own (Agents → Disable revokes its tokens at once).

## Adding a bot

Admin GUI → **Agents → Add a bot** opens a wizard:

1. **Platform**: ChatGPT dot, Grok Bot, Hermes Agent or another MCP app. This picks sensible
   defaults and the setup steps you'll see later.
2. **Name**: the name you know it by, what it's for (its index is written for this job) and,
   optionally, a team (bots in a team can read each other's saves).
3. **Access**: a starting policy, with a live count of what it will be able to read:
   - **Personal agent**: everything except Gmail, rejected records and the tags you deny (Juno).
   - **Outreach**: the same, minus every record tagged `sensitive` (Fenna).
   - **Team only**: its own and its team's saves (the Hermes default).

   Under **Never readable**, add more tags to hide. Deny rules are enforced by TensorBank, for
   search, fetch, links, the index and the catalog alike.
4. **Index**: your brief for its index: what to emphasise and what to leave out. The brief shapes
   the writing; what the bot may read at all is set by the policy.
5. **Connect**: TensorBank creates the bot and, for 30 minutes, offers it first on its approval
   page (marked *connecting now*). Follow the steps for its platform (below), sign in with your
   password and authenticator code, and approve. The wizard shows when it is connected.
6. **Test**: copy the test message to the bot. The wizard shows when it reaches TensorBank.

You can change the brief (**Brief**), the policy (**Edit policy**) and see or rebuild the index
(**Index**) from the bot's card. **Connect <name>** reopens the 30-minute window if you need to
connect it again.

### A ChatGPT dot

A dot can't sign in to TensorBank as itself: it uses your account's plugins, and ChatGPT doesn't let
you give a dot a plugin of its own. So a dot uses **your ChatGPT connection** and **names itself**
on every TensorBank call (`bot: "<its name>"`). A call that carries its name runs as that bot: its
read policy, its inbox and rate limit for saves, and it is logged as that bot (through the ChatGPT
connection). There is nothing to approve. On the card, a dot shows **via ChatGPT** once TensorBank
has seen a call made as it, or **not set up in ChatGPT** until then, and **Set up in ChatGPT**
instead of a Connect button.

Setting up (the wizard's set-up step, or **Set up in ChatGPT** on the card):

1. In the Dots workspace (`chatgpt.com/dots/home`), open the dot you set up and make sure your
   TensorBank plugin is on.
2. Refresh TensorBank's tools in ChatGPT (**Settings → Plugins → TensorBank → View details →
   Refresh tools**), then start a new chat: the bot argument on search, fetch and save is new.
3. Add the instruction the wizard shows to the dot's instructions. The wizard writes it for that bot,
   with its own name: it tells the dot to pass `bot: "<its name>"` to every TensorBank tool.

A dot's own limits hold only as long as it names itself: TensorBank can't tell a dot from you when it calls
without its name, and such a call runs with your ChatGPT connection's access. For a limit TensorBank
enforces whatever the dot does, set it on the ChatGPT connection itself (**Connections → ChatGPT →
Never readable by ChatGPT**): records matching those rules stay out of reach for that connection, its
AI work, and every dot that uses it, named or not. The wizard's Test step
(or **Test** on its card) shows whether the dot's check search arrived under its name, and its
**Activity** shows every call it made as itself. Only bots set up as ChatGPT dots can be named this
way; other bots connect as themselves.
### A Grok Bot

1. In Grok, **Connectors** (grok.com/connectors) → **New connector → Custom**, or ask the bot in chat
   to add a custom MCP server with the URL below.
2. Name **TensorBank**, URL `https://<your TensorBank>/mcp` (your own address; the admin GUI's
   **Connections** screen shows it), OAuth (no API key or headers).
3. On TensorBank's approval page, check that the bot it has chosen is the one you just created (it offers
   the bot waiting to connect); choose it if not, then approve.
4. Make sure the connector is on for that bot. Grok connectors are shared by every bot on your
   account: any Grok bot using it acts as the bot you approved, with that bot's access.

Grok Bots sign in through Cursor's agent platform: the approval page says *Connect Cursor*, and
the callback is `https://www.cursor.com/agents/mcp/oauth/callback`. TensorBank allows it, and grok.com's `https://grok.com/connectors-oauth-exchange-code/`,
by exact match. If Grok reports
that the redirect isn't allowed, Operations → Activity shows an `oauth.register` entry with the
callback it asked for; add it to `TB_REDIRECT_URIS` in `/srv/tensorbank/config/tensorbank.env`
(comma-separated, keep ChatGPT's and Grok's) and restart TensorBank.

### Hermes Agent bots

See [hermes-bots.md](hermes-bots.md): one Hermes profile per bot, with TensorBank under
`mcp_servers` and `auth: oauth`.

## Removing a bot

**Remove** on a bot's card revokes its connection at once and takes it off the Agents and
Connections screens; its settings, brief and index are deleted and it can't be enabled again. The
records it saved stay in the Library (its inbox project). To bring it back, add it again with the
wizard: its old name is free.

## Bot indexes

A bot's index is the first thing it reads (`tensorbank_index`), followed by a live catalog of its
projects, types, tags, best summaries and newest records. ChatGPT writes it with the
`bot-index` playbook (GPT-6.1 Sol), as part of the scheduled "do all TensorBank work" task:

- It is written from **only the records that bot can read**, and every citation is checked.
- It is **not a record**: no other connection can search or read it.
- It is served only while the bot can still read **every** record it was written from. If you
  tag one of them sensitive, delete it or narrow the policy, the index is withheld and rebuilt.
- It is refreshed when what the bot can read changes, **at most once a day**, and **at least
  once a week**. **Rebuild now** on the bot's card queues a fresh one at once.

Until the first index is written, the bot gets the live catalog.

## Briefs from the Librarian

A bot you allow (its card → **Librarian**) can ask for a short, cited brief on a topic, written by
ChatGPT from only what that bot may read: see [the Librarian](librarian.md).

## Importing what ChatGPT remembers

Agents → **Import from ChatGPT's memory** → **Start an import**, optionally with guidance ("cover
my businesses and clients; skip my health") and a default project. Copy the prompt into a
ChatGPT chat (chat mode, TensorBank on). ChatGPT follows the `memory-import` playbook:

- one subject per entry, searched first so nothing is duplicated;
- saved as **confirmed** records (you chose to trust them), tagged `chatgpt-memory`;
- personal, financial, health, family, legal and security matters tagged `sensitive`, so
  outreach bots like Fenna never see them;
- credentials refused.

Only an import you started can save confirmed records: an ordinary chat can't. An import stays
open for 7 days, so you can run the prompt again to continue it; **Cancel this import** closes
it. Find the entries in the Library with **source: chatgpt-memory**.

## Sub-bots

A bot can have sub-bots: bots that work under it and share its connection, so there is nothing to authorize. In
**Agents**, open the primary bot and choose **Add sub-bot** (a name, a team if not the primary's, and optionally what
it's for). The sub-bot starts with the primary's settings and its own index is written for it.

- **How a sub-bot calls TensorBank.** It uses the primary bot's connector and passes its own name as `bot` on every
  TensorBank tool call (`bot: "Karl"`). The primary leaves `bot` out. After adding a primary's first sub-bot, refresh
  the TensorBank connector's tool list in the bot's app so the `bot` option appears.
- **Never beyond its primary.** A sub-bot reads only what both its own policy and its primary's allow, saves only to
  projects its primary may save to (otherwise to the primary's inbox), and shares its primary's hourly saving limit
  (the primary and all its sub-bots together). If the primary is disabled or removed, so are its sub-bots.
- **Its own record.** What a sub-bot saves is recorded as its own (saved by Karl through Fenna), filed under its own
  source and tagged with its team; Access and Agents list its activity under the primary. The primary reads what its
  sub-bots save.
- **Attribution is as declared.** The sub-bot names itself, so if an app mixes up which bot is calling, the call is
  logged under the name it gave (or as the primary if none). It can never widen what is readable: an unknown name is
  refused and everything stays within the primary's limits.
- Sub-bots can't sign in on their own and aren't offered on the approval page; one level only (no sub-bots of
  sub-bots); up to 20 per bot.
