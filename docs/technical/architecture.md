# Follow a request

The Square is a workspace for one owner. Each side groups related work. For example, Share holds drafts and Hear collects responses. The main process runs TypeScript directly on Node 24.12 or newer within the 24 series. The browser runs JavaScript from `web/`. No runtime packages are listed in `package.json`.

```mermaid
flowchart LR
  Browser -->|session| App["src/app.ts"]
  Agent -->|token| MCP["src/mcp.ts"]
  Bot -->|separate listener| MCP
  CLI -->|local socket| Control["src/control.ts"]
  MCP --> Agents["src/agents.ts"]
  Agents --> App
  App --> Parts["Shared services"]
  MCP --> Parts
  Control --> Parts
  Parts --> DB[(square.db)]
  Parts --> Files["files/"]
  Parts --> Hub["src/t3.ts"]
  Hub --> T3["T3 Code"]
  App -->|events| Browser
```

`src/main.ts` builds the database, memory, connections and services before listening. The browser and agents share the main loopback listener. The optional bot listener accepts only MCP. The installed command can ask the running process to pair a browser or make a backup through a socket in the data directory. Installation, version changes and restore also use separate processes.

For a settings change, the browser sends JSON to `/api/settings/set`. The action in `src/app.ts` checks the request and uses `SettingsStore` in `src/settings.ts`. Other screens learn which data to fetch through `ScreenBus`. An agent asking for the same change goes through [permission and approval checks](actions.md) before the action. The owner alone can change those permissions.

For a memory search, `src/mcp.ts` gets the caller from `src/connections.ts` and dispatches to TensorBank. The [index](data.md) lives in the same database. Searching does not require sending a query to a model. For work that leaves the machine, see [security](security.md).

## Where to start in the source

Paths below start in `src/`. Each group answers a different question about the running process.

| Start and connect | Responsibility |
| --- | --- |
| `main.ts`, `square/parts.ts` | Construct the shared services and describe what they need from each other. |
| `setup.ts`, `setup-plan.ts`, `setup-site.ts` | Choose the next setup step, put everything that is left into one plan and identify the published setup resources. |
| `oneline.ts`, `claudehelpers.ts` | Prepare connector installation and integrate helper hooks. |
| `leaving.ts` | Remove integrations before uninstall and report anything unreachable. |
| `bringover.ts` | Inspect and import an earlier TensorBank database. |
| `copy.ts` | Put one encrypted backup and its erasure list in a plain tar archive for download. |
| `demo.ts`, `demo/fake-t3.ts` | Supply example work and a local stand-in for T3 Code. |
| `nightly.ts` | Schedule maintenance, helper work and checks for updates. |
| `mention.ts` | Hand one agent a day the sentence about a new version, and keep the owner's no. |
| `report.ts` | Write a masked problem report, compare it with known problems and make the address of the filled GitHub form. |
| `core/aside.ts`, `core/db.ts` | Run a long statement on a worker connection and manage the main SQLite connection. |
| `core/http.ts`, `core/web.ts` | Provide the inbound HTTP server and outgoing requests respectively. |
| `core/project.ts` | Turn repository or folder information into a project key. |
| `core/memo.ts` | Reuse calculations on the same input. |
| `core/types.ts`, `core/util.ts` | Define shared interfaces and implement validation, IDs and errors. |

| Memory | Responsibility |
| --- | --- |
| `bankapi.ts`, `bank/index.ts`, `bank/bank.ts` | Define what the Square needs, export the implementation and manage evidence and decisions. |
| `bank/text.ts`, `bank/search.ts` | Split and normalize words, then rank matching facts and passages. |
| `bank/gaps.ts` | Group questions memory could not answer. |
| `bank/own-words.ts` | Find the owner's sentence in the task behind an agent's proposal. |
| `bank/text-out.ts` | Export settled memory as Markdown. |
| `bank/redact.ts` | Remove recognized secrets from text. |

| Work under `src/square/` | Responsibility |
| --- | --- |
| `share.ts`, `numbers.ts` | Prepare drafts and check numerical claims against sources. |
| `story.ts`, `film.ts`, `picture.ts` | Describe drawn scenes, validate MP4 structure and draw a change in a measurement. |
| `night.ts`, `five.ts` | Prepare Night Shift episodes and select questions for the owner. |
| `hear.ts`, `links.ts` | Collect outside responses and identify posts by their complete links. |
| `learn.ts`, `blocks.ts` | Score predictions and track people who agreed to appear in the Square. |
| `loop.ts` | Sort incoming material and follow approved ideas through trials. |
| `github.ts`, `site.ts` | Read repository activity and manage the website and its mailbox. |
| `tests.ts`, `tried.ts` | Run model comparisons and summarize what a finished task actually tried. |
| `stranger.ts`, `leftovers.ts` | Try a public page without prior context and assign approved work before allowance expires. |
| `packs.ts` | Assemble feedback for another app. |
| `hand.ts`, `asks.ts` | Record who decided and detect questions in a task's final words. |
| `files.ts`, `scrub.ts` | Store media and clear copies affected by forgetting. |
| `repair.ts`, `trouble.ts` | Reconcile interrupted work at startup and surface failures an owner might miss. |

## Answer a waiting agent on a phone

1. `src/t3.ts` lists active threads and reads pending requests in T3 Code. It stores the request ID, machine and thread in `questions`. A question inferred from closing prose by `src/square/asks.ts` is different. It has no pending request to answer through this route.
2. `src/app.ts` tells connected screens that Make changed. `web/app.js` fetches the current data. With notifications enabled, `src/push.ts` can send an empty ping after a minute. The phone fetches the words through its paired session.
3. The owner selects answers. `question/answer` in `src/app.ts` passes them to `T3Hub.answer` in `src/t3.ts`. It validates them against the request and schedules delivery four seconds later. The owner can undo during that interval.
4. `src/t3.ts` sends `t3_pending_request` with `respond` through `src/t3client.ts`. If delivery is uncertain, check the original task. On restart a question still marked `sending` reopens with a note. The timer itself cannot survive a restart.

## Carry a rule into the next task

1. An agent can propose a rule through `memory_save` in `src/mcp.ts`. `src/bank/bank.ts` keeps the note as evidence and the proposal as unconfirmed. `src/bank/own-words.ts` helps identify the owner's wording.
2. When the owner accepts it, `bank/settle` in `src/app.ts` reaches `Bank.settle`. The fact records its project and period of validity. A replacement links back to the earlier fact.
3. At the next initialization `src/connections.ts` resolves the caller and project. `src/main.ts` asks for the brief subject to memory rights and task restrictions. `src/mcp.ts` builds the instructions from settled rules and decisions.
4. The client decides what reaches the model. A client that omits startup instructions can call `memory_brief`. Search for items that did not fit. The [connection guide](../connect-t3.md) explains how helper hooks differ between clients.

## Publish a reviewed page

Suppose the owner looked at a preview and an agent has permission to request publication. The ticket identifies one proposed change. The following path assumes the default public-action check and a task whose messages the Square can verify.

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as Square
  participant T as T3 Code
  participant O as Owner
  participant W as Website service
  A->>S: square_look site
  S-->>A: Page ID and revision
  A->>S: square_do site/publish with ID and revision
  S-->>A: Ticket and exact line
  A->>T: Show line and ask for approval
  T->>O: Display request
  O->>T: Yes
  A->>S: square_do with ticket alone
  S->>T: Read the exchange
  T-->>S: Shown line and owner reply
  S->>W: Start publishing the checked revision
  S-->>A: Started
```

1. `src/catalog.ts` marks `site/publish` as public. `src/fields.ts` checks the supplied page ID and revision. `src/agents.ts` records the request in `agent_acts`.
2. The agent shows the exact line with its four signs and ends the turn. `src/word.ts` checks what was shown and how the owner replied. The line ties the yes to the request the owner actually saw. An agent's paraphrase could omit the public effect or name another page.
3. On return, `src/agents.ts` checks the ticket and task. When the exchange cannot be verified or the request needs a longer review, the owner approves in the app instead.
4. `src/app.ts` calls `publish` in `src/square/site.ts`. It checks the preview revision, the site's response and whether the source draft changed. If the draft changed, preview again. Check the resulting page state before reporting it live.

## Follow one night

1. `src/nightly.ts` schedules the first check after five seconds and repeats every five minutes. A busy check excludes a second one. Each pass settles due calls, rechecks drafts, polls connected repositories and the site, gathers and follows Loop work, recounts results and checks Leftovers. These checks can run during the day too.
2. `nightOf` in `src/settings.ts` recognizes a four-hour window starting at the configured local hour. Outside a new night's run, the Loop can report shipped work. For a new night the scheduler saves the night marker before assigning helpers. A crash can skip work that night. It prevents repeated spending on restart.
3. `src/square/loop.ts` gets the first opportunity when due and enabled. The scheduler reserves capacity for work the Loop still owes. Then `src/square/share.ts` can request two posts if fewer than five drafts are waiting. `src/square/night.ts` can start an episode. Both require nights and their own switches.
4. `src/square/stranger.ts` can visit a configured address under its separate switch. The episode and visit checks each require more than 6.5 days since the relevant previous record. The scheduler checks switches again before starting work and records problems for Settings.
5. `src/t3.ts` counts helper starts in the preceding 24 hours, including finished runs. The default cap is six, configurable from zero through twenty. Midnight does not reset it. A full allowance stops a new helper. It does not cancel a running one.
6. `src/updates.ts` gets the last check. Automatic installation waits for a later quiet pass in the window. Site work, running comparisons or helpers and outstanding Loop builds can keep it waiting.

## After a restart

The database retains task summaries, pending requests, approval records, helper starts and settings including night markers. Media, credentials and installation journals have their own files. `src/main.ts` runs `src/square/repair.ts` and `src/square/scrub.ts` on startup. A task already launched in T3 Code can continue independently.

The process loses timers, live event streams, cached queries, open T3 clients and the last connector version reported to `src/connections.ts`. Screens reconnect and read current state. Seeing an old task row proves the Square recorded it. Consult T3 Code for its current outcome.
