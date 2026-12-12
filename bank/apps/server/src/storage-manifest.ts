// What every table holds, and how four privacy mechanisms treat it, in one place: record deletion (deletion.ts purge),
// redaction of stored credentials (maintenance.ts redactStored), restore (restore.ts finishRestore) and export
// (exporter.ts). Each mechanism keeps its own list of tables; this one says, for every table, which of them covers it
// and, where none does, why not.
//
// A new table must be added here with its four rules (test/storage-manifest.test.ts checks every table in a freshly
// migrated database is here, and nothing else). A rule that names code (`by`) is checked against that file's text, so
// handling removed from the code fails the test; tables the mechanisms name in their code must be declared as handled.
// `gap` marks a real hole (free text a mechanism ought to reach and doesn't); `partial` notes a hole in a table that is
// otherwise handled. Both are listed in the test, so a new one is a deliberate act. Neither is fixed here.
//
// sqlite-vec's vec_chunks (made when vectors are first built: vectors/store.ts) isn't in a fresh database: it holds only
// vectors, keyed by vector_chunks.chunk_no, and its rows go with vector_chunks' (trigger vector_chunks_delete).

/**
 * Record deletion. removed: the deleted record's rows go; scrubbed: they stay with its content cleared; tombstone: what
 * a deleted record leaves on purpose (no content). by: the file (under src) that does it.
 */
export type PurgeRule =
  | { kind: 'removed' | 'scrubbed' | 'tombstone'; by: string; partial?: string }
  | { kind: 'ids-only' | 'not-record-data' | 'gap'; why: string };

/** Redaction of stored credentials (maintenance.ts redactStored, run when the redaction rules change). */
export type RedactRule = { kind: 'scanned'; by: string; partial?: string } | { kind: 'no-free-text' | 'gap'; why: string };

/**
 * Restore. reconciled: taken from (or checked against) the earlier bank by these restore.ts functions (comma-separated);
 * from-backup: as the backup has it; rebuilt: recomputed during the restore.
 */
export type RestoreRule = { kind: 'reconciled'; by: string; partial?: string } | { kind: 'from-backup' | 'rebuilt'; why: string };

/** Export. by: the file that reads the table for the export. */
export type ExportRule = { kind: 'exported'; by: string } | { kind: 'not-exported'; why: string };

export interface StorageEntry {
  /** What the table stores, in a line. */
  holds: string;
  purge: PurgeRule;
  redact: RedactRule;
  restore: RestoreRule;
  export: ExportRule;
}

// Reasons shared by many tables, so the same treatment reads the same everywhere.
const NOT_RECORD_DATA = 'Settings, credentials or state of TensorBank itself; nothing taken from a record.';
const OWNER_WORDS = "The owner's own words, not taken from a record.";
const VOICE_OWN = 'Voice material, deleted on its own terms (voice.ts: deleting a profile or item, scrubCopies, forgetVoiceTexts), not by record deletion.';
const DERIVED_RECORD =
  'The result itself is a derived record: built on a deleted record, it goes stale and its derived_from edge keeps it from apps and bots (lineage).';
const NO_TEXT = 'Identifiers, hashes, numbers, times and fixed codes only.';
const AS_BACKUP = 'As the backup has it (a restore merges no other content).';
const REPURGED = 'As the backup has it; a record deleted since is deleted again (reconcileDeletions), and its rows here go with that purge.';
const VOICE_COPIES = `${REPURGED} Copies of voice material deleted since are scrubbed (reconcileVoice, through voice.ts scrubCopies).`;
const CREDENTIAL = 'Credentials, sessions, tokens and keys are never exported.';
const OPERATIONAL = 'Operational state and logs, not what the bank knows.';
const BOOKKEEPING = 'Bookkeeping for jobs that redo it from the records.';
const SETTINGS_NOT_EXPORTED = "The owner's settings for TensorBank; the export holds records and what is drawn from them.";

export const STORAGE: Record<string, StorageEntry> = {
  admin_sessions: {
    holds: "The owner's admin sign-in sessions: token hashes, times, IP and browser.",
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'Token hashes, times, an IP address and the browser it came from.' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  agent_profiles: {
    holds: "A bot's profile: platform, the owner's description of its purpose and index brief, its connect window.",
    purge: { kind: 'not-record-data', why: OWNER_WORDS },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: {
      kind: 'reconciled',
      by: 'reconcileCredentials',
      partial: "When the earlier bank cannot be read, revokeAllCredentials leaves connect windows (connect_until) as the backup has them; reconcileCredentials clears them for bots only the backup has.",
    },
    export: { kind: 'not-exported', why: 'Connection settings; connections are exported by name only.' },
  },
  app_settings: {
    holds: "Owner settings by key: pauses, sidebar, saved graph views, the last restore's report.",
    purge: { kind: 'not-record-data', why: OWNER_WORDS },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: `${AS_BACKUP} finishRestore then pauses collection and AI work and writes the restore report (settings.ts setSetting).` },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  artifact_deletions: {
    holds: 'Original files queued for deletion, by storage path.',
    purge: { kind: 'ids-only', why: 'Storage paths made from content hashes, and when they were queued: the queue the purge adds to.' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: `${AS_BACKUP} Backups leave queued files out, so nothing it names comes back.` },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  artifacts: {
    holds: 'Stored originals (layer 1): hash, size, type, file name, storage path.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: `${REPURGED} The backup's original files are put in place with its database.` },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  audit_log: {
    holds: 'Security log: who did what, target, outcome, a detail object (searches, names, errors), IP.',
    // An app's search query or context task quoting a deleted record (three of its words in a row) loses its text.
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: `${AS_BACKUP} The restore itself is logged after (main.ts).` },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  backup_runs: {
    holds: 'Nightly backup runs: times, file, size, outcome, error, when a copy tool reported copying it.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  bot_indexes: {
    holds: "Indexes written for a bot (title and Markdown body naming records), the last five per bot.",
    // An index written from a deleted record, or citing it, goes with the purge (its text may quote it).
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Written for one bot and rebuilt by bot-index work.' },
  },
  brief_proposals: {
    holds: 'Briefs written for the owner to review, by record id: whether each is waiting, accepted, rejected or retired. A held one is kept from bots (agents.ts).',
    purge: { kind: 'ids-only', why: `A record id, a state and times; the row goes with its record (foreign key). ${DERIVED_RECORD}` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    // A brief held on the earlier bank stays held, whatever the backup says.
    restore: { kind: 'reconciled', by: 'reconcileBriefs' },
    export: { kind: 'exported', by: 'exporter.ts' }, // as a hold on its record (package-format.ts)
  },
  brief_review: {
    holds: "Projects whose briefs wait for the owner's review (folded project names), and since when.",
    purge: { kind: 'not-record-data', why: 'A project name and a time.' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    // A project that needed review on the earlier bank still does.
    restore: { kind: 'reconciled', by: 'reconcileBriefs' },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  briefs: {
    holds: "Each project's current brief: the project name, the brief record's id, a fingerprint; once the owner accepted one, a newer one waiting for review (its id and fingerprint), a rejected one's fingerprint, and when each changed.",
    purge: { kind: 'not-record-data', why: `A project name, ids, fingerprints and times. ${DERIVED_RECORD}` },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: `${BOOKKEEPING} The brief is a record and is exported as one.` },
  },
  calendar_events: {
    holds: 'Google Calendar events collected: key, calendar, record id, times, status.',
    purge: { kind: 'ids-only', why: `${NO_TEXT} The event's text is its record.` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileGrants, revokeAllCredentials' },
    export: { kind: 'not-exported', why: 'Sync state; the events are records and are exported as records.' },
  },
  calendars: {
    holds: 'Google calendars: name, project, collect and share switches, sync state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileGrants, revokeAllCredentials' },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  commitment_runs: {
    holds: 'Which reading of a record its commitments were last drawn from: ids and a fingerprint.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  commitments: {
    holds: 'Commitments and decisions drawn from records: text, who, due date, why, quote, status.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileLineage' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  conflict_checks: {
    holds: 'When a record was last checked for contradictions, with a fingerprint.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  conflict_due: {
    holds: 'Records due a contradiction check.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  conflict_pairs: {
    holds: 'Record pairs already compared for contradictions, with fingerprints.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  connection_tools: {
    holds: 'When each connection last listed the tools.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  corrections: {
    holds: "The owner's corrections of what AI and bots wrote (lessons.ts): the words they added (never what they removed), the record, who wrote it, a note.",
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Working material for lessons; what the owner adopts is a record, exported as one.' },
  },
  deletions: {
    holds: 'Deletion requests: record id, status, attempts, error.',
    purge: { kind: 'tombstone', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: 'Ids, times and statuses; errors pass through safeErrorText.' },
    restore: { kind: 'reconciled', by: 'reconcileDeletions' },
    export: { kind: 'not-exported', why: 'Deleted records are left out of exports.' },
  },
  device_pairings: {
    holds: "Pending PC pairings: code hash, the device's name and OS, expiry.",
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },

    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  devices: {
    holds: 'Paired PCs: name, OS, token hash, sources collected, last seen, counts.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },

    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  digest_parts: {
    holds: "Parts of a long record's digest: ids and slice fingerprints.",
    purge: { kind: 'ids-only', why: `${NO_TEXT} ${DERIVED_RECORD}` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: `${BOOKKEEPING} The parts are records and are exported as records.` },
  },
  digests: {
    holds: "Each record's current digest: the digest record's id and a fingerprint.",
    purge: { kind: 'ids-only', why: `${NO_TEXT} ${DERIVED_RECORD}` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: `${BOOKKEEPING} The digest is a record and is exported as one.` },
  },
  doc_press_runs: {
    holds: "Doc Press runs: the release (commit ids, tag or branch names), the records it made, the sections it changed, the owner's decision.",
    // The sections changed are headings of a version: cleared when any record of the run is deleted.
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Bookkeeping of a press; its versions, briefs and releases are records, exported as records.' },
  },
  doc_presses: {
    holds: "Doc Press presses: the owner's name for the document, the repository, branch, file path, patterns, and where it is up to.",
    purge: { kind: 'not-record-data', why: "The owner's settings and GitHub's names; the documents themselves are records." },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    // As the owner has them now: removed since, gone again; paused or narrowed since, kept so (QC375-1).
    restore: { kind: 'reconciled', by: 'reconcileDocPresses, revokeAllCredentials' },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  drive_files: {
    holds: 'Google Drive files seen: file and folder ids, modified time, record id, skip codes.',
    purge: { kind: 'ids-only', why: `${NO_TEXT} allowReimport (deletion.ts) removes a released file's row so it is read again.` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileDeletions' },
    export: { kind: 'not-exported', why: 'Sync state; the files are records and are exported as records.' },
  },
  drive_folders: {
    holds: 'Google Drive folders collected: name, project, switches, subfolder choices, sync state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileGrants, revokeAllCredentials' },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  duplicate_dismissals: {
    holds: 'Record pairs the owner said are not duplicates.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  edges: {
    holds: 'Links between records (cites, derived_from, relates_to...), who asserted them, confidence, evidence.',
    // Links from it go, and links to it that bound nothing; cites and derived_from into it stay (lineage), with no evidence.
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileLineage' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  enrichments: {
    holds: 'Which playbook, model and worker produced a result for a record.',
    purge: { kind: 'not-record-data', why: "Ids, versions, a playbook hash and the model's name; nothing of the record." },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    // Only which task wrote each exported record (a package's reading_tasks: QC401-11); nothing of the worker or model.
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  entities: {
    holds: "People and organisations: name, kind, the owner's note and what it cites.",
    // Gone when nothing mentions it any more; otherwise it keeps only names other records use (owner-edited ones are kept).
    purge: { kind: 'scrubbed', by: 'people.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileLineage' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  entity_aliases: {
    holds: 'Names an entity is known by, with their match keys.',
    purge: { kind: 'scrubbed', by: 'people.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  entity_mention_names: {
    holds: 'Each name a record used for an entity, with its quote.',
    purge: { kind: 'removed', by: 'people.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    // With each mention (a package's mentions.jsonl names: QC401-12).
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  entity_mentions: {
    holds: 'Where an entity is mentioned: record, reading, role, organisation, quote, name.',
    purge: { kind: 'removed', by: 'people.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  entity_not_duplicates: {
    holds: 'Entity pairs the owner said are different.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  eval_cases: {
    holds: 'Evaluation cases: name, task, input records, parameters, expectation.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: VOICE_COPIES },
    export: { kind: 'not-exported', why: 'Playbook testing, not what the bank knows.' },
  },
  eval_outputs: {
    holds: 'Outputs written for an evaluation run, current playbook against candidate.',
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: VOICE_COPIES },
    export: { kind: 'not-exported', why: 'Playbook testing, not what the bank knows.' },
  },
  eval_runs: {
    holds: 'Evaluation runs: task, candidate, versions, status.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: 'Playbook testing, not what the bank knows.' },
  },
  eval_verdicts: {
    holds: "The owner's pick between two outputs, with a note.",
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Playbook testing, not what the bank knows.' },
  },
  event_subscriptions: {
    holds: 'MCP event subscriptions: who holds each, the event and its arguments, the sealed callback address and signing secrets, time granted, watermarks, last send.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  event_verifications: {
    holds: 'Callback addresses that answered the challenge (a hash of connection and address) and when.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  github_connection: {
    holds: 'The GitHub connection: sealed token, login, sync state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'A sealed token, the GitHub login and sync errors.' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  github_repos: {
    holds: 'GitHub repositories collected: switches, project, cursors, scan state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    // project is remapped with the records' projects, so new items land under the stand-in.
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileGrants, revokeAllCredentials' },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  github_skipped: {
    holds: 'GitHub issues and pull requests skipped: repo and number.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  gmail_labels: {
    holds: 'Gmail labels: name, the tag its threads get, collect and share switches, backfill state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    // tag is remapped with the records' tags, and the label sync keeps a stand-in once set (gmail.ts).
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileGrants, revokeAllCredentials' },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  gmail_thread_labels: {
    holds: 'Which labels each Gmail thread has.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileGrants' },
    export: { kind: 'not-exported', why: 'Sync state; the threads are records and are exported as records.' },
  },
  gmail_threads: {
    holds: 'Gmail threads collected: thread and history ids, record id, whether current.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileGrants, revokeAllCredentials' },
    export: { kind: 'not-exported', why: 'Sync state; the threads are records and are exported as records.' },
  },
  google_connection: {
    holds: 'The Google connection: sealed client and token, account, sync state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'Sealed client and token, account identifiers and sync errors.' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  graph_health_dismissals: {
    holds: 'Graph health findings the owner dismissed, by kind and key.',
    purge: { kind: 'not-record-data', why: 'Keys made of record and entity ids, hashes and project names (graphhealth.ts).' },
    // A dismissal keyed by a name holding a credential is removed (the finding shows again under the cleaned names).
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  graph_positions: {
    holds: 'Where records sit in the graph view (x, y, z, pinned).',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  handoffs: {
    holds: 'Work handed from one agent (or the owner) to another: who, the goal and open questions (the sender’s words), project, the records named and the version each was handed over at, status.',
    // A goal or question quoting a deleted record (three of its words in a row) loses those words, as in the audit log;
    // its id stays in the lists (ids only: the pack never shows a record the receiver can't read).
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  job_runs: {
    holds: "Each run of a repeatable job: the version it ran, the work it queued, whether it met its criteria, and a line of detail.",
    purge: { kind: 'not-record-data', why: 'Ids, states, times and fixed wording.' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  job_versions: {
    holds: "Every version of a repeatable job's definition: its question (the owner's words), project, parameters, connections and criteria.",
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    // In the package's data/jobs.json, through exportJob.
    export: { kind: 'exported', by: 'jobs.ts' },
  },
  jobs: {
    holds: "Repeatable jobs: name, kind, current version and definition, their schedule, where they came from, and the owner's standing grant (runs left, until).",
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    // A standing grant is never more than either bank gave.
    restore: { kind: 'reconciled', by: 'reconcileJobs' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  lab_outputs: {
    holds: "Model Lab trial results (another model's work on a finished item), what they took, and the owner's verdict and note.",
    // Withdrawn when the result in use it is compared with, or a record it was written from, is deleted: output, verdict
    // and note cleared.
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Model testing, not what the bank knows.' },
  },
  lab_trials: {
    holds: "Model Lab trials: task, the model or connection tried, the owner's label, status and last error.",
    purge: { kind: 'not-record-data', why: "The owner's label and TensorBank's own settings and errors; nothing taken from a record." },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: 'Model testing, not what the bank knows.' },
  },
  lesson_mutes: {
    holds: 'Connections and bots whose corrected work the owner chose not to learn from.',
    purge: { kind: 'not-record-data', why: 'Principal ids and times.' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  lesson_scopes: {
    holds: 'Adopted lessons scoped to one bot: the record and the bot that alone, of all bots, reads it (agents.ts).',
    purge: { kind: 'ids-only', why: `A record id and a principal id; the row goes with its record (foreign key). ${DERIVED_RECORD}` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    // A lesson scoped on the earlier bank stays scoped.
    restore: { kind: 'reconciled', by: 'reconcileLessons' },
    export: { kind: 'exported', by: 'exporter.ts' }, // as a hold on its record (package-format.ts)
  },
  librarian_access: {
    holds: 'Which bots the owner lets ask the Librarian for briefs, and since when.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    // A permission: as it is now (one withdrawn since stays withdrawn).
    restore: { kind: 'reconciled', by: 'reconcileCredentials' },
    export: { kind: 'not-exported', why: 'Connection settings; connections are exported by name only.' },
  },
  librarian_requests: {
    holds: "A bot's requests for a brief (its topic and project, the records it is written from) and the brief written for it (title and Markdown naming records), read only by that bot.",
    // A brief written from a deleted record, or citing it, loses its text (its text may quote it); a topic quoting it
    // loses those words, as a handoff's goal does.
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Written for one bot, and asked for again.' },
  },
  lineage_pending: {
    holds: 'Records held from apps until what they depend on is known (reason, hash).',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileLineage' },
    export: { kind: 'exported', by: 'exporter.ts' }, // as a hold on its record (package-format.ts)
  },
  lineage_releases: {
    holds: 'When records were released from lineage holds.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileReleases' },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  memory_proposals: {
    holds: "Lessons ChatGPT proposed from the owner's corrections: kind, text, scope, evidence record ids, how often proposed, and the owner's decision.",
    // One adopted stays: it is the owner's record it became, citing its evidence (lineage keeps it from apps and bots).
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Proposals; what the owner adopts is a record, exported as one.' },
  },
  metadata_proposals: {
    holds: "Bots' proposed tags, project, links and notes for a record.",
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Proposals; what the owner accepted is in the records.' },
  },
  node_members: {
    holds: 'Records in each topic.',
    purge: { kind: 'ids-only', why: `${NO_TEXT} The topic goes stale (records_deleted trigger).` },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: "The owner's topics are not in the export today." },
  },
  nodes: {
    holds: 'Topics the owner made in the graph: title, synthesis record, stale flag.',
    purge: { kind: 'not-record-data', why: `${OWNER_WORDS} (The title is typed by the owner: admin/graph.ts.) ${DERIVED_RECORD}` },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: "The owner's topics are not in the export today." },
  },
  oauth_clients: {
    holds: 'Registered OAuth apps: name, redirect URIs, metadata, secret hash, keys.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    // A client registered with an address holding a credential has the address cleaned and its tokens and codes revoked.
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  oauth_codes: {
    holds: 'OAuth authorisation codes (hashed), short-lived.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    // redirect_uri is the app's callback as sent: a code bound to one holding a credential is deleted, not rebound.
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  oauth_tokens: {
    holds: 'OAuth access and refresh tokens (hashed).',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: "Hashes, scopes and times; redactStored revokes a disabled bot's tokens (maintenance.ts), but there is no text to clean." },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  openrouter: {
    holds: 'OpenRouter settings: sealed key, models, monthly cap, state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'A sealed key, model names, numbers and the last API error.' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  openrouter_calls: {
    holds: 'OpenRouter spending ledger: task, model, cost, tokens, outcome, error.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'Ids, model names, costs and API error messages.' },
    // When the earlier bank cannot be read the backup's ledger stays, but revokeAllCredentials sets the monthly cap to $0
    // until the owner sets it again, so spending since the backup can't be spent twice.
    restore: { kind: 'reconciled', by: 'reconcileCredentials' },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  ops_checks: {
    holds: 'Integrity checks and restore drills: times, outcome, detail.',
    purge: { kind: 'not-record-data', why: "Counts and problems found by the checks (TensorBank's own messages)." },
    redact: { kind: 'no-free-text', why: "Counts and TensorBank's own error messages from the checks." },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  original_citation_scans: {
    holds: 'Which originals were scanned for the records they name.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  owner: {
    holds: "The owner's sign-in: username, password hash, authenticator secret, lockout.",
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'The sign-in itself: credentials by design, never shown.' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  playbook_candidates: {
    holds: 'Candidate playbooks under evaluation: text and note.',
    purge: { kind: 'not-record-data', why: `${OWNER_WORDS} (Instructions for workers: evals.ts.)` },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  playbook_overrides: {
    holds: 'Promoted playbooks replacing the shipped ones.',
    purge: { kind: 'not-record-data', why: OWNER_WORDS },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: `${AS_BACKUP} A playbook promoted since is lost; one replaced since comes back.` },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  principals: {
    holds: 'Connections (apps and bots): name, kind, team, status, policy, limits, source label.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: {
      kind: 'reconciled',
      by: 'reconcileCredentials',
      partial:
        "When the earlier bank cannot be read, revokeAllCredentials revokes every token but leaves connections as the backup has them: one removed since is back, and a policy narrowed since is the backup's broader one when the app is authorised again.",
    },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  project_aliases: {
    holds: 'Project names and what they map to.',
    purge: { kind: 'not-record-data', why: 'Project names (labels), not text from a record.' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  project_reviews: {
    holds: "The owner's decisions on new project names (kept or merged).",
    purge: { kind: 'not-record-data', why: 'Project names (labels), not text from a record.' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  proposal_deps: {
    holds: 'The records each proposed lesson rests on (every record of the batch it was learned from), by id.',
    // Ids only; a proposal resting on a deleted record goes with it (its rows here too), or keeps nothing of its words.
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  provided_calls: {
    holds: 'Each search, fetch and context pack an app or bot made: when, who, through which connection, the tool, its query or task (redacted), how many records.',
    // A query or task quoting a deleted record (three of its words in a row) loses its text, as in the audit log.
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  provided_items: {
    holds: 'Which records each of those calls returned, in order.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  reading_provenance: {
    holds: 'Which task wrote a record that came in a package (its AI work history stays behind): commitments.ts tells earlier readings by it.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  record_neighbors: {
    holds: "Each record's nearest records by vector similarity.",
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'Derived from the vectors and rebuilt.' },
  },
  record_tag_exclusions: {
    holds: "Tags the owner removed from a record (so rules don't add them back).",
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileRecordAccess' },
    // With each record (a package's tag_exclusions: QC401-5), so a collector can't add a removed tag back after an import.
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  record_tags: {
    holds: 'Tags on records, with where each came from.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileRecordAccess, reconcileLineage' },
    // exporter.ts reads them through getTags.
    export: { kind: 'exported', by: 'records.ts' },
  },
  records: {
    holds: 'Every record: title, Markdown body, metadata, states, source reference.',
    purge: {
      kind: 'tombstone',
      by: 'deletion.ts',
      partial:
        "Derived records built on it (digests, briefs, readings, answers) keep their text until rewritten, and a digest of a deleted record never is: lineage keeps them from apps and bots, but exporter.ts filters records by lifecycle only, so the owner's export includes them.",
    },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileDeletions, reconcileRecordAccess' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  recovery_codes: {
    holds: "The owner's recovery codes (hashed).",
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  reimport_allowed: {
    holds: 'Deleted records whose source may send them again: source and source reference.',
    // What a tombstone lets go of when the owner allows a re-import (deletion.ts allowReimport).
    purge: { kind: 'tombstone', by: 'deletion.ts' },
    // source and source_ref are cleaned as the records' are (the source's stand-in, the reference's hash).
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileCredentials' },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  retention_actions: {
    holds: 'What retention rules did to which records, and when.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  retention_exempt: {
    holds: 'Records the owner exempted from retention.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  retention_rules: {
    holds: "The owner's retention rules: field, value, days, action.",
    purge: { kind: 'not-record-data', why: OWNER_WORDS },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: `${AS_BACKUP} A rule removed since comes back and acts again.` },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  review_events: {
    holds: 'Review-state changes with their times.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileCredentials' },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  revisions: {
    holds: 'Every version of every record: title, body, original, note.',
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'exported', by: 'exporter.ts' },
  },
  saved_filters: {
    holds: "The owner's saved searches: name and filters.",
    purge: { kind: 'not-record-data', why: `${OWNER_WORDS} (A saved search's words are the owner's query.)` },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  schedule_run_items: {
    holds: 'Which work items each scheduled run handed out, and when.',
    purge: { kind: 'ids-only', why: 'Run and work-item ids and a time; the work items themselves are handled with the record.' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  schedule_runs: {
    holds: "Each run of a schedule: when it fell due and began, its state, the connection woken, counts and TensorBank's own line of detail.",
    purge: { kind: 'not-record-data', why: "Times, states, counts and TensorBank's own messages; nothing taken from a record." },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  schedules: {
    holds: "The schedules (built-in and the owner's wakes): name, rule, time zone, limits, connection, wake route, next and last run, lease.",
    purge: { kind: 'not-record-data', why: OWNER_WORDS },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  schema_migrations: {
    holds: 'Which migrations have run.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'Version numbers and migration names from the code.' },
    restore: { kind: 'from-backup', why: `${AS_BACKUP} Migrations newer than the backup then run on it.` },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  screen_log: {
    holds: 'What the work screens skipped or audited (counts by task).',
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  search_docs: {
    holds: "The keyword index's row for each record: doc number, indexed hash.",
    purge: { kind: 'removed', by: 'search/indexer.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'rebuilt', why: 'Restored with the records it indexes; every record the reconciliation changes or deletes is indexed again there and then (indexRecord).' },
    export: { kind: 'not-exported', why: 'The search index, rebuilt from the records.' },
  },
  search_evals: {
    holds: 'Search evaluation reports on the built-in test corpus.',
    purge: { kind: 'not-record-data', why: "Results on the fictional test corpus only (search/eval-store.ts), never the owner's records." },
    redact: { kind: 'no-free-text', why: "The fictional test corpus's queries and numbers only." },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  search_fts: {
    holds: 'The keyword index (FTS5): title, headings, tags and body text of records.',
    // Out at the request (indexRecord), and its words merged out of the index's segments (dropDeletedWords).
    purge: { kind: 'removed', by: 'search/indexer.ts' },
    // Rebuilt from the cleaned text after a redaction.
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'rebuilt', why: 'Restored with the records it indexes; every record the reconciliation changes or deletes is indexed again there and then (indexRecord).' },
    export: { kind: 'not-exported', why: 'The search index, rebuilt from the records.' },
  },
  source_rules: {
    holds: 'Per-source rules: mode, schedule, include/exclude patterns, project, tags, privacy.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    // default_project and tags are remapped with the records; include and exclude patterns holding a credential are
    // cleaned and the source paused until the owner fixes them.
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    // When the earlier bank cannot be read, revokeAllCredentials pauses every source (one turned off since stays off).
    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  spot_checks: {
    holds: "The owner's spot checks of AI results: verdicts.",
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  vector_chunks: {
    holds: "Vector index chunks: record, offsets, model (the vectors are in sqlite-vec's vec_chunks).",
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: 'Offsets and model names; the vectors are numbers.' },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'The vector index, rebuilt from the records.' },
  },
  vector_state: {
    holds: 'Which version of each record the vector index holds.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: 'The vector index, rebuilt from the records.' },
  },
  voice_access: {
    holds: 'Which connections may read or record each voice profile.',
    purge: { kind: 'not-record-data', why: VOICE_OWN },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'reconciled', by: 'reconcileVoice, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  voice_guides: {
    holds: 'Voice guides: Markdown, rules, exemplars, changelog, status.',
    purge: { kind: 'not-record-data', why: VOICE_OWN },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileVoice' },
    export: { kind: 'not-exported', why: 'Voice profiles are not in the export today.' },
  },
  voice_items: {
    holds: 'Voice drafts, posts, pairs and rejections: texts, channel, notes, marks.',
    purge: { kind: 'not-record-data', why: VOICE_OWN },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileVoice' },
    export: { kind: 'not-exported', why: 'Voice profiles are not in the export today.' },
  },
  voice_profiles: {
    holds: 'Voice profiles: name, description, channels, settings.',
    purge: { kind: 'not-record-data', why: VOICE_OWN },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'reconciled', by: 'reconcileVoice, revokeAllCredentials' },
    export: { kind: 'not-exported', why: 'Voice profiles are not in the export today.' },
  },
  wake_deliveries: {
    holds: 'Every attempt to wake an agent: route, connection, attempt, status, outcome, the error in fixed words, and the wake itself (counts and names, no record content) for retrying.',
    purge: { kind: 'not-record-data', why: "Counts, names, statuses and TensorBank's own messages; a wake never carries record content." },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  watch_hits: {
    holds: 'Records found for a watched question.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  watch_pending: {
    holds: 'Records waiting to be checked against watches.',
    purge: { kind: 'removed', by: 'deletion.ts' },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: REPURGED },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  watch_seq: {
    holds: 'A counter ordering watch hits.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: BOOKKEEPING },
  },
  watches: {
    holds: "The owner's watched questions, with project.",
    purge: { kind: 'not-record-data', why: OWNER_WORDS },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: "The owner's watches are not in the export today." },
  },
  work_handouts: {
    holds: 'When each pending work item was last handed to each connection, and how many characters it was given.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  work_holds: {
    holds: 'Work items set aside: code, worker, time.',
    purge: { kind: 'ids-only', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  work_items: {
    holds: 'AI work: task, input records, parameters, status, hold reason.',
    // Parameters copied from the record (title, project, commitments, catalogs, a previous index) and hold reasons go.
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: VOICE_COPIES },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  work_metrics: {
    holds: 'Per accepted result: the model and effort its worker reported, seconds taken, characters in and out, rejections first.',
    purge: { kind: 'not-record-data', why: 'Model names, a fixed effort word, times and counts; nothing taken from a record.' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  work_routing: {
    holds: 'Which workers may do each task.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'no-free-text', why: 'Task names, worker ids and numbers.' },
    restore: {
      kind: 'reconciled',
      by: 'reconcileCredentials',
      partial:
        "When the earlier bank cannot be read, revokeAllCredentials leaves the backup's routing (a task restricted since may go to a worker the route allowed then); every connection is revoked, so none works until the owner reconnects it.",
    },
    export: { kind: 'not-exported', why: SETTINGS_NOT_EXPORTED },
  },
  work_submissions: {
    holds: 'Results submitted for work items: outcome and validation errors.',
    purge: { kind: 'not-record-data', why: 'Fixed validation messages naming fields, record ids and kinds of credential found, never the submitted text (work.ts).' },
    redact: { kind: 'no-free-text', why: 'Fixed validation messages; they name kinds of credential, never one.' },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  work_triggers: {
    holds: 'Webhooks that start workers: name, sealed URL and secret, host, state.',
    purge: { kind: 'not-record-data', why: NOT_RECORD_DATA },
    redact: { kind: 'scanned', by: 'maintenance.ts' },

    restore: { kind: 'reconciled', by: 'reconcileCredentials, revokeAllCredentials' },
    export: { kind: 'not-exported', why: CREDENTIAL },
  },
  worker_notes: {
    holds: "A worker's own account of a run, with the records it worked from.",
    // Notes written while the record existed are cleared (their counts stay).
    purge: { kind: 'scrubbed', by: 'deletion.ts' },
    redact: { kind: 'scanned', by: 'maintenance.ts' },

    restore: { kind: 'from-backup', why: VOICE_COPIES },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
  worker_usage: {
    holds: "Token use a PC or server worker reported for a run of Claude Code or Codex (Model Lab): times and counts.",
    purge: { kind: 'not-record-data', why: NO_TEXT },
    redact: { kind: 'no-free-text', why: NO_TEXT },
    restore: { kind: 'from-backup', why: AS_BACKUP },
    export: { kind: 'not-exported', why: OPERATIONAL },
  },
};
