# TensorBank package format

A **package** is what TensorBank's export writes (Today → **Export everything**, or `tensorbank export <file.zip>`): the
owner's bank as a zip, readable without TensorBank, and importable into another bank. This page is the format, so
other tools (TensorSquare's combined export among them) can embed or read it.

The contract lives in `apps/server/src/package-format.ts`: for each table a package draws on, every column is either
carried or named as not carried with why (a test holds the tables to it), the schema each file's rows are checked
against on import, and the cleaners both export and import apply.

## Identity

`manifest.json` (written last, found by name):

```json
{
  "format": "tensorbank-package",
  "format_version": 2,
  "schema_version": 202,
  "exported_at": "2026-11-03T21:00:00.000Z",
  "originals": true,
  "counts": { "records": 120, "revisions": 340, "originals": 45, "jobs": 2 },
  "redacted_on_export": 0,
  "originals_withheld": 0,
  "rows_withheld": 0
}
```

- `format_version` changes only when a file below changes incompatibly. A reader refuses a version newer than it knows. Version 2 (4 Nov 2026) added tag exclusions, reading tasks, mention names and strict ISO times; a version-1 package (made only by the builds of 3 Nov 2026) is refused, since it lacks what keeps those restrictions: export it again.
- `schema_version` is the bank's schema it came from; an importer refuses one newer than its own.

## Files

Values are as the bank stores them: flags are 0 or 1, times UTC instants (a source's version times to nine fraction
digits); an importer normalises any other ISO 8601 time to that. Commitment ids are `cmt_…`, people `ent_…`, records
`rec_…` and versions `rev_…`.

| Path | Contents |
| --- | --- |
| `README.md` | What is in the package, for a person. |
| `records/<project>/<title>--<id>.md` | Each record as Markdown, a readable part of its metadata in YAML front matter. |
| `data/records.jsonl` | Each record as one JSON line: every carried column of `records` (id, kind, type, title, project, source, source_ref, original_sha256, body_md, origin_kind, review_state, lifecycle_state, owner_override, stale, pinned, importance, the source and freshness bookkeeping, lineage_blocked), with `tags` (`{tag, origin}`), `tag_exclusions` (tags the owner removed), `lineage_pending` (its holds: `{reason, sha256, since}`), `reading_tasks` (which tasks wrote it, such as `commitments`), `held_from_bots` and `written_by` (a connection's name, for reading only). |
| `data/revisions.jsonl` | Every version of every record: `id`, `record_id`, `seq` (1, 2, 3… per record), `title`, `body_md`, `original_sha256`, `origin_kind`, `note`, `applied`, `source_modified_at`, `created_at`. |
| `data/edges.jsonl` | Links from exported records: `src_id`, `dst_id` (`missing` for a record not in the package), `rel`, `created_at`, `origin`, `confidence`, `evidence`, `resolved_at`. |
| `data/commitments.jsonl` | Commitments and decisions: their words, `source_record_id`, `result_record_id` (the reading they came from, if in the package), `status`, `owner_set`, `fingerprint` (their identity across readings), the extracted values, `cites`, `private` and `held`. |
| `data/people/entities.jsonl` | People and organizations with their notes, other names (`aliases`), what the notes cite, and their private and held flags. |
| `data/people/mentions.jsonl` | Where each is mentioned, with the reading that found it and every name and quote the record used (`names`). |
| `data/review_events.jsonl` | Review history: `record_id`, `state`, `at`, in order. |
| `data/jobs.json` | Repeatable jobs: `name`, `kind`, and each version (`version`, `created_at`, `definition`; connections by name). Never a grant, run or schedule. |
| `data/projects.json` | Project aliases. |
| `data/connections.json` | The apps and bots that saved records: names and kinds only. |
| `originals/<sha256>.<ext>` | Stored originals, named by their checksum (with originals). |
| `data/originals.jsonl` | Each original's `sha256`, `mime`, `filename` and `created_at`. |
| `data/originals-missing.json` | Originals that couldn't be read, or were withheld. |
| `data/withheld.json` | Rows left out because a credential shows only across their fields. |

A large JSON-lines file continues in `name.1`, `name.2`, … (each part about 8 MB at most). Record ids are
`rec_` followed by a ULID; a record's text cites others as `[rec_…]`. Demo records and records being deleted are not
exported.

## Never in a package

- Credentials of any kind. Every value is redacted by the current rules as it is written (`redacted_on_export` counts
  them), and the fields shown together (a title and its text, a commitment's words, a person's name, note and other
  names, a job's words) are checked together: a row whose credential shows only across them is left out whole.
- An original that can't be shown clean: only UTF-8 text or JSON of a kind the rules read (plain text, Markdown, CSV,
  TSV, JSON, JSON Lines), with nothing found in it by the format-aware check, travels. Others are listed as withheld.
- Sign-ins, sessions, tokens, keys, connection and bot settings, settings, schedules, the work queue, AI work history
  and the audit log.

## Importing

**Import → A TensorBank package** previews a package, then imports it: into an **empty** bank (one with no records of
its own: a new install), or into a bank in use, **add-only**. Adding to a bank in use leaves out, and says so:

- a record this bank already has (by its id) or a source item it already collected: kept as it is here;
- a record deleted here (by its id, or its source item's tombstone): a package never brings back what you deleted,
  nor its original, its people (one named only in records left out) or what its readings found;
- a record this bank's source rules wouldn't take as it arrived (the source off or paused, a project it doesn't collect,
  too small), and a record with a version id this bank already holds;
- a commitment, decision or mention from a reading deleted or rejected here;
- a repeatable job with the name of one here, and every project alias (they could move this bank's records between
  projects: set them in Projects).

What does come in follows this bank's rules: its source's tags and privacy (owner-only, sensitive), its project names,
and its holds (a record built on one of this bank's records released from a hold is held as one written here would be).
Nothing already here is changed: its text, tags, links, review state and people stay. A link from a new record to a
record here is kept. A person or organization this bank knows (the same id, or one of its names) keeps its entry and
gets the new records' mentions, unless shown together they would hold a credential. The import does what its preview
showed: if planning it again gives anything else (a record arrived, was deleted or a rule changed meanwhile), it is
refused: upload the package again. Nothing more than
the manifest is read of a package that can't be imported here. Packages are bounded: 1.5 GB of data unpacked, 3 million rows, 64 MB per original
and 32 GB of originals.

Every row is checked against the contract's schema: a damaged one (a malformed field, two rows with one id, versions
not numbered 1, 2, 3… without a gap) refuses the package whole. Every row is cleaned again by today's rules (a package
made by an older build, or by hand), and each original is checked again before it is stored. The preview shows:

- what it holds;
- what is left out or changed (a record repeating another's source item, links to records not in it, rows or originals
  holding a credential, jobs without their connections);
- what is never in a package;
- what blocks it (not a package, a newer format or schema, too large, damaged).

Records keep their ids, with their versions, the owner's edits (a later collector update is held behind them), what is
stale, links, commitments and decisions (still matched across readings), people, review history, project aliases and
originals with their types. Restrictions come too, never loosened:

- a record built on one not in the package (being deleted, or withheld) is held from apps and bots (`lineage_blocked`);
- a record's lineage holds come with it;
- a record held from bots by what a package doesn't carry (a brief waiting for the owner, a lesson adopted for one bot)
  is owner-only;
- commitments and notes keep what they cite and their private and held flags, and what their words name is added to it;
- the records a record's text, versions and original name are made its dependencies again (one not here holds it until
  it is);
- tags the owner removed stay removed, and an earlier commitments reading stays known as one (rejecting it still hides
  what was carried from it).

A record whose versions don't end at what it shows gets one more version that does.

Repeatable jobs come with each version as it was (a job suspended because its project was removed stays suspended),
whole or not at all, with no grant. Originals are written first and registered in the same transaction as everything
else, so a failed import leaves nothing behind. Private context is worked out again from the records, and everything is
indexed afresh.

A package is not a backup. To bring back a whole bank as it was (connections, settings, history and all), restore a
backup (Restore from a backup, under Operations → Data care → Backups and restore).
