# What stays on disk

Protect the entire data directory. SQLite, files and service credentials are readable by anyone who can read their contents. Backup encryption applies to the [archive](backup-format.md). It does not cover the live directory.

## Find a record

`src/main.ts` opens `square.db`. `src/core/db.ts` enables foreign keys, full synchronous writes, secure deletion and write-ahead logging. Recent changes can live in `square.db-wal`. Use the backup command for a consistent copy. These table names are internal and may change without notice.

| Purpose | Tables |
| --- | --- |
| Applied steps and backup identity | migrations, installation, installation_history |
| Projects and sources | bank_projects, bank_links, bank_evidence |
| Decisions and history | bank_facts, bank_changes, bank_wordings, bank_receipts, bank_gaps |
| Search and forgetting | bank_fts, bank_words, bank_erased, bank_gone |
| Access and preferences | connections, pairing, sessions, settings, agent_acts |
| T3 Code | machines, tasks, questions, typed, helpers |
| Sharing and feedback | pieces, files, heard, measures, calls, guesses, five, episodes, blocks, wishes |
| Usage and visits | plan_readings, visits |
| The Loop | aims, looks, finds, moves, ideas |
| Repository activity | repos, gh_items, gh_releases, gh_days |
| Publishing and comparisons | site, site_items, model_tests, model_goes, packs |

See `src/connections.ts`, `src/square/schema.ts` and `src/backup.ts`. `src/square/files.ts` stores bytes under `files/` by ID. The row holds the owner, display name, media type, length and digest. `keys/secrets.json` holds service sign-ins. `keys/backup.key` opens archives. Keep the current `erased.list` with off-machine copies.

## Search and change

Evidence is a source record. A settled fact is an accepted statement. `src/bank/schema.ts` contains earlier passage and trigram tables as well as the steps that remove them. The current `bank_fts` is a contentless FTS5 index. It indexes text without keeping the source as a readable column. The migration encodes the evidence number and passage sequence as `n * 4096 + seq`. `bank_words` holds vocabulary. Follow retrieval in `src/bank/search.ts`. Treat both indexes as private.

`Db.bring` rejects unknown step IDs, skips recorded ones and runs missing steps. `Db.kept` caches derived values against writes to named tables. Use the database wrapper for changes so cached reads see them. See [adding a step](testing.md) before changing a schema.

## Follow the links between rows

The columns below show how the application finds related records. Some are optional or hold an external ID. A link here does not imply that SQLite enforces it or deletes related rows automatically.

```mermaid
erDiagram
  bank_projects ||--o{ bank_evidence : project
  bank_projects ||--o{ bank_facts : project
  bank_evidence o|--o{ bank_facts : evidence
  bank_facts o|--o{ bank_changes : fact
  bank_facts ||--o{ bank_wordings : fact
  bank_projects ||--o{ bank_gaps : project
```

| Memory table | One row and its links |
| --- | --- |
| `bank_projects` | A project named by `key`. Its numeric `n` helps restrict the search index. |
| `bank_links` | A pair of project keys `a` and `b` whose memory is linked. |
| `bank_evidence` | One source under `project`. `source` and `ref` identify its origin. `starts` locates passages in the text. |
| `bank_facts` | A proposed or accepted statement under `project`. `evidence` names a source. `replaces` and `replaced_by` link versions of the statement. |
| `bank_changes` | A recorded operation on `project`. For a replacement, `fact` and `prev` identify the new and earlier facts. |
| `bank_wordings` | A question digest `hash` in a project matched to `fact`. |
| `bank_gaps` | An unanswered question for `project`, with a count and the tasks that asked. |
| `bank_receipts` | Access to an `item` of memory by a connection, machine and thread. `op` records how it was read. |
| `bank_erased` | A fingerprint `hash` and time of erasure. It can match a later import without keeping the original record. |
| `bank_gone` | Text awaiting cleanup outside memory. Its local integer ID orders rows. It is cleared after processing. |
| `bank_fts` | One indexed passage. Decode its row ID using the evidence number and passage sequence above. SQLite maintains the associated FTS tables. |
| `bank_words` | A vocabulary term keyed by `word` for spelling matches. |

```mermaid
erDiagram
  aims o|--o{ looks : aim
  aims o|--o{ finds : aim
  aims o|--o{ ideas : aim
  looks o|--o{ finds : look
  looks o|--o{ ideas : look
  pieces o|--o{ ideas : piece
```

A goal can exist before any material arrives. A bookmark can arrive without a goal. A sorting run can cover several goals. This is why a missing `aim` alone does not mean the row is damaged.

| Loop table | One row and its links |
| --- | --- |
| `aims` | A goal with a memory `project` and optional target `machine`, `t3_project` and `repo`. |
| `looks` | A research or sorting run. `aim` can identify a goal. `run` holds the inputs and `findings` the result. |
| `finds` | One incoming item. `aim` and `look` relate it to a goal and run. `fact` can point to saved memory. |
| `moves` | A change in classification. `item` distinguishes an idea ID from a finding identified by run and position. `was_goal` and `goal` record the change. |
| `ideas` | A proposed trial. `aim` and `look` trace its origin. Follow `machine` and `thread_id` to work, `repo` and `pr` to a pull request or `piece` to a draft. |

| System table | One row and its links |
| --- | --- |
| `migrations` | A completed schema step keyed by its source ID, with application time `at`. |
| `installation` | A database identity `id` matched against the header of the erasure list. |
| `installation_history` | A recovery marker `since` for matching the current history of that installation. Backup code creates these identity tables as needed. |
| `settings` | A preference or internal marker identified by `key` with JSON in `value`. |
| `pairing` | The current code digest with its attempt count and expiry. No session exists for that code yet. |
| `sessions` | A browser identified by its token digest `hash`, with last use and expiry. |
| `connections` | An agent or bot identified by `id`. `projects` holds a list of project keys or the all-projects grant. |
| `agent_acts` | One action or approval request. `conn` identifies a connection or local caller. `machine` and `thread` identify the requesting task when known. |
| `machines` | A T3 environment keyed by `id`. `via` identifies a route through another environment. |
| `tasks` | A thread keyed by `machine` and `thread_id`. `project` is the memory key, `t3_project` the external project and `asks` can identify evidence for a closing question. |
| `questions` | One pending request or its recorded outcome. Match `machine` and `thread_id` to the task and `request_id` to T3 Code. |
| `typed` | A digest of text associated with a machine and thread. `own` records attribution. |
| `helpers` | A helper launch. `purpose` and `ref` identify its job. `machine` and `thread_id` locate confirmed work. |

| Work table | One row and its links |
| --- | --- |
| `pieces` | A draft or post keyed by `id` with body, sources and publication state. |
| `files` | A media object. `owner` names its parent record and `id` names the file. |
| `measures` | An observation at a time. `piece` names a post or is null for account totals. |
| `heard` | An incoming message. `machine` and `thread_id` can identify follow-up work. |
| `calls` | A prediction question. A post forecast uses `piece:<id>` in `ref`. |
| `guesses` | An actor's prediction for `call_id`. |
| `five` | A prompt on a day. `kind` gives context for `ref`, `project` names the memory and `audio` can identify a recording. |
| `episodes` | A Night Shift episode with options and votes. `machine` and `thread_id` can locate the resulting work. |
| `blocks` | A consenting contributor's block. `heard` can name a message and the machine and thread can identify work. |
| `wishes` | A request for spare allowance. `via` attributes an agent's involvement when present. |
| `plan_readings` | Usage for a plan, window length and reset time. It has no task key. |
| `visits` | A Stranger run with its address, goal and report under a visit ID. |
| `repos` | A followed repository keyed by `id`, with polling status. |
| `gh_items` | An issue or pull request identified by `repo` and number `n`. |
| `gh_releases` | A release identified by repository and tag. |
| `gh_days` | Measurements for a repository on a day. |
| `site` | The single website configuration with repository name, branch and addresses. |
| `site_items` | A version of site content. `piece` and `piece_rev` can identify its source. `slug` names its public path component. |
| `model_tests` | A comparison with runs and votes. `heard` can name the request that prompted it. |
| `model_goes` | A model launch keyed by request ID. Match `machine` and `thread` to the corresponding task. |
| `packs` | Feedback for one app, with its repository name and ideas stored in the row. |

## Read an upgrade history

`src/main.ts` combines these lists in order. A step is a named SQL change run once and recorded in `migrations`. Opening unfamiliar data in an older writer risks losing fields or misreading decisions. The normal open path therefore refuses an unknown step before application work starts.

| Step | What changed |
| --- | --- |
| `bank-1` | Initial memory, source passages, indexes, history and access records. |
| `bank-2` | Alternative questions in `bank_facts.asks`. |
| `bank-3` | Owner matches between questions and facts in `bank_wordings`. |
| `bank-4` | Unanswered questions, reasons for decisions, numbered evidence and projects, compact search and revised receipts. |
| `connections-1` | Agent and bot connections. |
| `square-001` | Initial workspace including tasks, settings, sharing, the Loop and repository activity. |
| `square-002` | Website, site content and email on incoming messages. |
| `square-003` | Model comparisons, launch tracking and additional prediction fields. |
| `square-004` | Feedback packs. |
| `square-005` | Task checks and closing questions in `tried`, `tried_at` and `asks`. |
| `square-006` | Agent requests and attribution on ideas, finds, moves and wishes. |

`bank_passages` and `bank_tri` belong to older versions only. Reversing `bank-4` reconstructs the older representation. Reversing `square-006` can leave `decided` behind. Each row names a source table in `what`, a record `id` and who acted in `via`, with markers for matching the decision. The older app cannot distinguish an agent's choice from the owner's. The reverse step preserves attribution separately. On the way forward the migration restores applicable records, checks for intervening decisions and drops `decided`. See `src/square/schema.ts`.

## What grows and what disappears

* `src/bank/bank.ts` limits a request to 10,000 projects. This is a query limit. It does not bound the database size. `src/bank/gaps.ts` prunes unanswered questions older than 30 days and rows beyond the newest 400 during cleanup.
* `src/agents.ts` removes completed or inactive requests outside the newest 400 records while retaining requests still asking or doing. Approval lasts one day. It is unsafe to rely on this table as a permanent audit log.
* `src/square/files.ts` sets general media ceilings in decimal megabytes. WebM, MP4, MPEG and Ogg audio allow 40 MB, WAV 80 MB, MP4 and WebM video 150 MB, PNG and JPEG 20 MB and SVG 2 MB. Individual routes and format checks can impose tighter limits.

* `src/app.ts` caps feedback picture uploads at 12,000,000 bytes and test pictures at 8,000,000, subject to the upload limit. Media and old recovery copies can dominate disk use. Budget for the live files, a snapshot, a temporary archive and restored files. `src/backup.ts` rejects more than 60 billion bytes of archive body input.
* Forgetting in `src/bank/bank.ts` records fingerprints and queues text for `src/square/scrub.ts`. The scrubber checks references and matching words outside memory. Affected copies can include questions, drafts, predictions, episodes, site items, comparisons, feedback, wishes and Loop material. It clears the temporary text after cleanup. `src/backup.ts` maintains the erasure list for recovery.
* Old encrypted archives still contain their original bytes until removed. A remote repository, an agent's transcript and an offline device each have their own copies. Read [the limits of forgetting](../privacy.md) before sharing.
