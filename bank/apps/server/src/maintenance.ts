import fs from 'node:fs';
import path from 'node:path';
import { getArtifact, purgeDeletedArtifacts, readArtifact, storeArtifact, type ArtifactRow } from './artifacts.js';
import { audit } from './audit.js';
import { acquireBackupLock } from './backup.js';
import { moveReview, retirePending } from './briefstate.js';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import type { PolicyRule } from './agents.js';
import { nameKey } from './names.js';
import { entityFields, mentionStrings } from './people.js';
import { guideStrings, queueDistill } from './voice.js';
import { foldCase } from './db/db.js';
import { isUtf8Text, redactOriginal, REDACTABLE_MIME } from './ingest.js';
import { citeFromOriginalText, markLineageIncomplete, normalizeTag, RecordError, resolveUnresolved } from './records.js';
import { indexRecord } from './search/indexer.js';
import { projectMatches } from './sources.js';
import { findSecrets, findSecretsAcross, findSecretsBetween, redactJsonValue, redactSecrets, redactTitleAndBody, safeErrorText } from './secrets.js';
import { jsonStrings, noteBeside, noteCompletes } from './lab.js';
import { nowIso, sha256hex } from './util.js';

export interface RedactStoredResult {
  originals: number;
  records: number;
  revisions: number;
  /** Rows changed in other tables (audit entries, revision notes, work parameters, names...). */
  other: number;
  /** Bots whose policy held a credential: cleaned, then disabled until the owner reviews them. */
  disabledBots: number;
  redactions: number;
  applied: boolean;
}

/**
 * Other stored text that came from people or apps, by table: [key column, column, kind]. JSON
 * columns are redacted value by value. Records and revisions are handled separately (their text
 * has hashes and an index to keep in step).
 */
const OTHER_TEXT: [table: string, key: string, column: string, kind: 'text' | 'json' | 'key'][] = [
  ['revisions', 'id', 'note', 'text'],
  ['artifacts', 'sha256', 'filename', 'text'],
  ['nodes', 'id', 'title', 'text'],
  ['edges', 'id', 'evidence', 'text'],
  // Owner settings that hold words (saved graph views: names, projects).
  ['app_settings', 'key', 'value', 'json'],
  // Saved searches (their names and filters) and bots' metadata proposals (tags, projects, notes, why).
  ['saved_filters', 'id', 'name', 'text'],
  // Schedules (their names), what their runs and wakes recorded.
  ['schedules', 'id', 'name', 'text'],
  ['schedule_runs', 'id', 'detail', 'text'],
  ['wake_deliveries', 'id', 'error', 'text'],
  // Event subscriptions: the arguments an app sent (a project or type name).
  ['event_subscriptions', 'id', 'args', 'json'],
  // What apps and bots asked for (provided.ts), redacted as kept, rescanned with the rules.
  ['provided_calls', 'id', 'ask', 'text'],
  // Handoffs: the sender's goal and open questions (handoffs.ts).
  ['handoffs', 'id', 'goal', 'text'],
  ['handoffs', 'id', 'questions', 'json'],
  ['handoffs', 'id', 'project', 'text'],
  // Lessons (lessons.ts): the owner's added words in a correction, its note, and what was proposed from them.
  ['corrections', 'id', 'added_text', 'text'],
  ['corrections', 'id', 'note', 'text'],
  ['memory_proposals', 'id', 'text', 'text'],
  ['memory_proposals', 'id', 'scope_value', 'text'],
  // Repeatable jobs (jobs.ts): the owner's question, project and parameters, in every version.
  ['jobs', 'id', 'name', 'text'],
  ['jobs', 'id', 'definition', 'json'],
  ['jobs', 'id', 'created_from', 'json'],
  ['job_versions', 'rowid', 'definition', 'json'],
  ['job_runs', 'id', 'detail', 'text'],
  ['saved_filters', 'id', 'params', 'json'],
  ['metadata_proposals', 'id', 'payload', 'json'],
  ['work_items', 'id', 'params', 'json'],
  ['work_items', 'id', 'hold_reason', 'text'],
  ['enrichments', 'id', 'model_reported', 'text'],
  ['oauth_clients', 'client_id', 'client_name', 'text'],
  ['oauth_clients', 'client_id', 'metadata', 'json'],
  ['audit_log', 'id', 'target', 'text'],
  ['audit_log', 'id', 'detail', 'json'],
  ['backup_runs', 'id', 'error', 'text'],
  ['agent_profiles', 'principal_id', 'purpose', 'text'],
  ['agent_profiles', 'principal_id', 'index_brief', 'text'],
  ['bot_indexes', 'id', 'title', 'text'],
  ['bot_indexes', 'id', 'body_md', 'text'],
  ['bot_indexes', 'id', 'model_reported', 'text'],
  // Librarian requests: the bot's topic and project, and the brief written for it.
  ['librarian_requests', 'id', 'topic', 'text'],
  ['librarian_requests', 'id', 'project', 'text'],
  ['librarian_requests', 'id', 'title', 'text'],
  ['librarian_requests', 'id', 'body_md', 'text'],
  ['librarian_requests', 'id', 'model_reported', 'text'],
  // Watched questions, commitments, people (aliases are cleaned with their keys, below), and Google
  // folder, calendar and label names.
  ['watches', 'id', 'question', 'text'],
  ['commitments', 'id', 'text', 'text'],
  ['commitments', 'id', 'who', 'text'],
  ['commitments', 'id', 'extracted_who', 'text'],
  ['commitments', 'id', 'why', 'text'],
  ['commitments', 'id', 'quote', 'text'],
  ['entities', 'id', 'name', 'text'],
  ['entities', 'id', 'note', 'text'],
  ['entities', 'id', 'note_names', 'json'],
  ['entity_mentions', 'rowid', 'name', 'text'],
  ['entity_mentions', 'rowid', 'role', 'text'],
  ['entity_mentions', 'rowid', 'organization', 'text'],
  ['entity_mentions', 'rowid', 'quote', 'text'],
  ['entity_mention_names', 'rowid', 'quote', 'text'],
  ['drive_folders', 'folder_id', 'name', 'text'],
  // The subfolders chosen under it (ids and names): names cleaned value by value, ids kept (QC352-2).
  ['drive_folders', 'folder_id', 'subfolders', 'json'],
  ['calendars', 'calendar_id', 'name', 'text'],
  ['gmail_labels', 'label_id', 'name', 'text'],
  // Voice profiles (voice.ts): everything bots or the owner sent. Unique values (a profile's name, an item's draft key and
  // external id) become a stand-in of their own ('key'), so two never collide.
  ['voice_profiles', 'id', 'name', 'key'],
  ['voice_profiles', 'id', 'description', 'text'],
  ['voice_profiles', 'id', 'channels', 'json'],
  ...(['draft_key', 'external_id'] as const).map((c): [string, string, string, 'key'] => ['voice_items', 'id', c, 'key']),
  ...(['channel', 'pillar', 'batch_key', 'draft_text', 'final_text', 'reply_target', 'posted_url', 'posted_at', 'note', 'exemplar_reason'] as const).map(
    (c): [string, string, string, 'text'] => ['voice_items', 'id', c, 'text'],
  ),
  ['voice_guides', 'id', 'guide_md', 'text'],
  ['voice_guides', 'id', 'changelog_md', 'text'],
  ['voice_guides', 'id', 'rules', 'json'],
  ['voice_guides', 'id', 'exemplars', 'json'],
  ['voice_guides', 'id', 'model', 'text'],
  // Evaluations (evals.ts): cases (copied from work items), candidate and promoted playbooks, outputs.
  ['eval_cases', 'id', 'name', 'text'],
  ['eval_cases', 'id', 'expectation', 'text'],
  ['eval_cases', 'id', 'params', 'json'],
  ['playbook_candidates', 'id', 'text', 'text'],
  ['playbook_candidates', 'id', 'note', 'text'],
  ['playbook_overrides', 'task', 'text', 'text'],
  ['eval_outputs', 'work_id', 'output', 'json'],
  ['eval_verdicts', 'rowid', 'note', 'text'],
  ['eval_outputs', 'work_id', 'model', 'text'],
  // Model Lab (lab.ts): trial outputs, the models named with them and the owner's notes; trial labels and errors; the
  // model each result's metrics name.
  ['lab_outputs', 'work_id', 'output', 'json'],
  ['lab_outputs', 'work_id', 'model', 'text'],
  ['lab_outputs', 'work_id', 'note', 'text'],
  ['lab_trials', 'id', 'label', 'text'],
  ['lab_trials', 'id', 'last_error', 'text'],
  ['work_metrics', 'work_id', 'model', 'text'],
  // Doc Press (docpress.ts): the owner's names and patterns, GitHub's names, errors, and the sections a run changed.
  ['doc_presses', 'id', 'name', 'text'],
  ['doc_presses', 'id', 'repo', 'text'],
  // Repository names (QC375-2: one could have held a pasted token before the validator refused them).
  ['github_repos', 'repo', 'repo', 'text'],
  ['doc_presses', 'id', 'doc_path', 'text'],
  ['doc_presses', 'id', 'include', 'json'],
  ['doc_presses', 'id', 'exclude', 'json'],
  ['doc_presses', 'id', 'last_error', 'text'],
  ['doc_presses', 'id', 'base_label', 'text'],
  ['doc_presses', 'id', 'branch', 'text'],
  ['doc_press_runs', 'id', 'changes', 'json'],
  ['doc_press_runs', 'id', 'base_label', 'text'],
  ['doc_press_runs', 'id', 'head_label', 'text'],
  // Names and notes shown back to the owner (QC350-3): a worker's note on its run, device and pairing names, trigger names
  // and the host they call.
  ['worker_notes', 'id', 'summary', 'text'],
  ['devices', 'id', 'name', 'text'],
  ['device_pairings', 'code_hash', 'name', 'text'],
  ['work_triggers', 'id', 'name', 'text'],
  ['work_triggers', 'id', 'url_host', 'text'],
];

/**
 * Stand-ins for labels that bot policies match on (project, type, source; agents.ts ruleSql). The
 * same function maps a record's value and a policy rule's value, compared the way rules compare
 * (case-folded), so a deny or allow rule keeps matching exactly the records it matched before.
 */
const labelStandIn = (v: string) => `redacted-${sha256hex(foldCase(v)).slice(0, 16)}`;
/** Tags are stored normalized; a policy tag rule is normalized before it is compared. */
const tagStandIn = (tag: string) => `redacted-${sha256hex(tag).slice(0, 16)}`;

/**
 * Calls fn for each row of a table, read in pages by its unique key (rows come as { k, ...columns }),
 * so a table of long texts (records, revisions) is never held in memory at once. Keys don't change
 * while it runs (only text columns are updated).
 */
function eachRow<T extends { k: string | number }>(db: DB, table: string, key: string, columns: string, fn: (row: T) => void): void {
  const first = db.prepare(`SELECT ${key} AS k, ${columns} FROM ${table} ORDER BY ${key} LIMIT 100`);
  const next = db.prepare(`SELECT ${key} AS k, ${columns} FROM ${table} WHERE ${key} > ? ORDER BY ${key} LIMIT 100`);
  for (let rows = first.all() as T[]; rows.length; rows = next.all(rows[rows.length - 1]!.k) as T[]) {
    for (const r of rows) fn(r);
  }
}
/** A source rule's default tags (stored as a JSON list), one row per tag; all sources' when none is named. */
function sourceRuleTags(db: DB, source?: string): { source: string; tag: string }[] {
  const rows = (source === undefined ? db.prepare('SELECT source, tags FROM source_rules').all() : db.prepare('SELECT source, tags FROM source_rules WHERE source = ?').all(source)) as {
    source: string;
    tags: string;
  }[];
  return rows.flatMap((r) => {
    try {
      const v = JSON.parse(r.tags) as unknown;
      return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string').map((tag) => ({ source: r.source, tag })) : [];
    } catch {
      return [];
    }
  });
}

/**
 * Whether any of these values hold a credential together, every pair compared however many there are: in blocks small
 * enough for findSecretsAcross, and each block against every other (the sweep is offline; no comparison is skipped).
 */
function foundAcrossAll(values: string[]): boolean {
  const v = [...new Set(values.filter(Boolean))];
  const BLOCK = 400;
  if (v.length <= BLOCK) return findSecretsAcross(v).length > 0;
  // The whole list joined, as findSecretsAcross reads it (a credential across three or more fields, a block edge between
  // them: QC356-1).
  if (findSecrets(v.join('\n')).length) return true;
  const blocks: string[][] = [];
  for (let i = 0; i < v.length; i += BLOCK) blocks.push(v.slice(i, i + BLOCK));
  for (let i = 0; i < blocks.length; i++) {
    if (findSecretsAcross(blocks[i]!).length) return true;
    for (let j = i + 1; j < blocks.length; j++) if (findSecretsBetween(blocks[i]!, blocks[j]!).length) return true;
  }
  return false;
}

const SPLIT_CREDENTIAL = '[REDACTED:split-credential]';
function parseList<T>(raw: string | null): T[] {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** Clears one value from everywhere a People entry holds it (but its name, the entry's key). */
function clearEntityValue(db: DB, id: string, name: string, v: string): void {
  db.prepare('UPDATE entities SET note = ? WHERE id = ? AND note = ?').run(SPLIT_CREDENTIAL, id, v);
  const kept = parseList<string>((db.prepare('SELECT note_names FROM entities WHERE id = ?').get(id) as { note_names: string | null }).note_names);
  if (kept.includes(v)) db.prepare('UPDATE entities SET note_names = ? WHERE id = ?').run(JSON.stringify(kept.filter((k) => k !== v)), id);
  db.prepare('DELETE FROM entity_aliases WHERE entity_id = ? AND alias = ? AND alias <> ?').run(id, v, name);
  db.prepare('UPDATE entity_mentions SET name = NULL WHERE entity_id = ? AND name = ?').run(id, v);
  for (const c of ['role', 'organization', 'quote']) db.prepare(`UPDATE entity_mentions SET ${c} = ? WHERE entity_id = ? AND ${c} = ?`).run(SPLIT_CREDENTIAL, id, v);
  db.prepare('DELETE FROM entity_mention_names WHERE entity_id = ? AND (name = ? OR quote = ?)').run(id, v, v);
}

/** Clears one value from a Voice guide's text, changelog, rules and exemplar reasons. */
function clearGuideValue(db: DB, id: string, v: string): void {
  const g = db.prepare('SELECT guide_md, rules, exemplars, changelog_md FROM voice_guides WHERE id = ?').get(id) as { guide_md: string; rules: string; exemplars: string; changelog_md: string | null };
  const rules = parseList<{ text: string }>(g.rules).map((r) => (r.text === v ? { ...r, text: SPLIT_CREDENTIAL } : r));
  const exemplars = parseList<{ reason?: string | null }>(g.exemplars).map((x) => (x.reason === v ? { ...x, reason: SPLIT_CREDENTIAL } : x));
  db.prepare('UPDATE voice_guides SET guide_md = ?, changelog_md = ?, model = CASE WHEN model = ? THEN ? ELSE model END, rules = ?, exemplars = ? WHERE id = ?').run(
    g.guide_md === v ? SPLIT_CREDENTIAL : g.guide_md,
    g.changelog_md === v ? SPLIT_CREDENTIAL : g.changelog_md,
    v,
    SPLIT_CREDENTIAL,
    JSON.stringify(rules),
    JSON.stringify(exemplars),
    id,
  );
  // Distillations were given copies of the guide (current_guide_md, current_rules): the value goes from those too, and a
  // pending one given it is withdrawn and queued afresh from the cleaned guide, so no worker receives it (QC355-2).
  const profile = (db.prepare('SELECT profile_id FROM voice_guides WHERE id = ?').get(id) as { profile_id: string }).profile_id;
  const swap = (x: unknown): unknown => (x === v ? SPLIT_CREDENTIAL : Array.isArray(x) ? x.map(swap) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, swap(y)])) : x);
  let withdrew = false;
  for (const w of db.prepare("SELECT id, status, params FROM work_items WHERE json_extract(params, '$.profile_id') = ?").all(profile) as { id: string; status: string; params: string }[]) {
    const next = JSON.stringify(swap(JSON.parse(w.params)));
    if (next === w.params) continue;
    if (w.status === 'pending') {
      db.prepare("UPDATE work_items SET params = ?, status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ?").run(next, nowIso(), w.id);
      withdrew = true;
    } else db.prepare('UPDATE work_items SET params = ?, updated_at = ? WHERE id = ?').run(next, nowIso(), w.id);
  }
  if (withdrew && db.prepare('SELECT 1 FROM voice_profiles WHERE id = ? AND paused = 0').get(profile)) queueDistill(db, profile);
}

function redactStoredValue(value: string, kind: 'text' | 'json' | 'key'): { text: string; count: number } {
  if (kind === 'key') {
    // A unique value holding a credential: replaced whole by a stand-in from its hash (distinct values stay distinct).
    const { count } = redactSecrets(value);
    return { text: count ? `redacted-${sha256hex(value).slice(0, 16)}` : value, count };
  }
  if (kind === 'json') {
    try {
      const count = { n: 0 };
      const v = redactJsonValue(JSON.parse(value), count);
      return { text: count.n ? JSON.stringify(v) : value, count: count.n };
    } catch {
      // not JSON after all: redact it as text
    }
  }
  return redactSecrets(value);
}

/**
 * Applies the current redaction rules to what is already stored: originals (layer 1), record and
 * revision text, and every other stored text from people or apps (OTHER_TEXT). New rules otherwise
 * cover only new data. Without `apply` it only counts. A replaced original is stored under its new
 * hash, every reference is moved to it, and the old file is deleted after the transaction commits.
 * The backup lock is held throughout, so a running backup never loses an original it snapshotted.
 * Changed records are re-indexed (and results built on them go stale through the usual triggers).
 */
export function redactStored(db: DB, config: Pick<Config, 'artifactsDir' | 'backupsDir'>, opts: { apply: boolean }): RedactStoredResult {
  const out: RedactStoredResult = { originals: 0, records: 0, revisions: 0, other: 0, disabledBots: 0, redactions: 0, applied: opts.apply };
  const run = () => {
    for (const a of db.prepare('SELECT * FROM artifacts').all() as ArtifactRow[]) {
      if (!fs.existsSync(path.join(config.artifactsDir, a.storage))) continue;
      const bytes = readArtifact(config.artifactsDir, a);
      // Only an original the rules can read (UTF-8 text or JSON of a kind they handle) is checked
      // and kept; any other (a binary file, HTML, another character set, a broken table, from an
      // older build) can't be shown to be clean, so it is removed: the record keeps its text.
      let red: { bytes: Buffer; count: number } | null = null;
      if (REDACTABLE_MIME.test(a.mime) && isUtf8Text(bytes)) {
        try {
          red = redactOriginal(bytes, a.mime);
        } catch (err) {
          if (!(err instanceof RecordError)) throw err;
        }
      }
      if (red && !red.count) continue;
      out.originals++;
      out.redactions += red?.count ?? 1;
      if (!opts.apply) continue;
      const fresh = red ? storeArtifact(db, config.artifactsDir, red.bytes, { mime: a.mime, filename: a.filename }) : null;
      if (fresh && fresh.sha256 === a.sha256) continue; // the same bytes again: nothing to replace or delete
      // What the original names is read from it as it is, before it is replaced (redaction can drop a value and an id
      // with it) or removed, for every record keeping it: in this transaction, so a reason held against its hash (unread
      // while the file was missing) is answered here, not stranded on a hash nothing refers to any more.
      const text = bytes.toString('utf8');
      for (const { id } of db.prepare('SELECT id FROM records WHERE original_sha256 = ? UNION SELECT record_id AS id FROM revisions WHERE original_sha256 = ?').all(a.sha256, a.sha256) as { id: string }[]) {
        if (db.prepare('SELECT 1 FROM records WHERE id = ?').get(id)) citeFromOriginalText(db, id, a.sha256, text);
      }
      db.prepare('UPDATE records SET original_sha256 = ? WHERE original_sha256 = ?').run(fresh?.sha256 ?? null, a.sha256);
      db.prepare('UPDATE revisions SET original_sha256 = ? WHERE original_sha256 = ?').run(fresh?.sha256 ?? null, a.sha256);
      db.prepare('DELETE FROM artifacts WHERE sha256 = ?').run(a.sha256);
      // Queued in this transaction, deleted after it commits, retried until gone (the queue
      // survives a crash; backups skip what's still queued).
      db.prepare('INSERT OR IGNORE INTO artifact_deletions (storage, created_at) VALUES (?, ?)').run(a.storage, nowIso());
    }
    // Labels that bot policies match on: project, type and source (compared case-folded), tags
    // (normalized) and team names (exact). Each class of equivalent values containing one that
    // holds a credential is replaced as a whole by one stand-in, and every policy rule matching
    // that class is remapped to it, so no rule starts or stops matching anything.
    type Label = 'project' | 'type' | 'source';
    const classes = { project: new Set<string>(), type: new Set<string>(), source: new Set<string>(), tag: new Set<string>(), team: new Set<string>() };
    const recordLabels = db.prepare('SELECT id, kind, source, source_ref, project, source_project, type FROM records').all() as {
      id: string;
      kind: string;
      source: string;
      source_ref: string | null;
      project: string | null;
      source_project: string | null;
      type: string;
    }[];
    for (const r of recordLabels) {
      for (const field of ['project', 'type', 'source'] as Label[]) {
        const v = r[field];
        if (v !== null && findSecrets(v).length) classes[field].add(foldCase(v));
      }
      // The project a source last gave (kept so an owner's choice isn't overridden): a project too.
      if (r.source_project !== null && findSecrets(r.source_project).length) classes.project.add(foldCase(r.source_project));
    }
    // Projects held elsewhere: a project's brief, and the project a Drive folder's files are filed under.
    for (const t of db.prepare('SELECT project FROM briefs UNION ALL SELECT project FROM drive_folders WHERE project IS NOT NULL UNION ALL SELECT project FROM calendars WHERE project IS NOT NULL UNION ALL SELECT project FROM watches WHERE project IS NOT NULL UNION ALL SELECT project FROM commitments WHERE project IS NOT NULL UNION ALL SELECT alias FROM project_aliases UNION ALL SELECT canonical FROM project_aliases WHERE canonical IS NOT NULL UNION ALL SELECT name FROM project_reviews UNION ALL SELECT into_project FROM project_reviews WHERE into_project IS NOT NULL UNION ALL SELECT project FROM github_repos WHERE project IS NOT NULL UNION ALL SELECT project FROM doc_presses WHERE project IS NOT NULL UNION ALL SELECT default_project FROM source_rules WHERE default_project IS NOT NULL').all() as { project: string }[]) {
      if (findSecrets(t.project).length) classes.project.add(foldCase(t.project));
    }
    for (const table of ['record_tags', 'record_tag_exclusions'] as const) {
      for (const t of db.prepare(`SELECT tag FROM ${table}`).all() as { tag: string }[]) if (findSecrets(t.tag).length) classes.tag.add(t.tag);
    }
    // Tags collection settings give new records: a Gmail label's tag and a source's default tags (QC350-2).
    for (const t of db.prepare('SELECT tag FROM gmail_labels').all() as { tag: string }[]) if (findSecrets(t.tag).length) classes.tag.add(t.tag);
    for (const t of sourceRuleTags(db)) if (findSecrets(t.tag).length) classes.tag.add(t.tag);
    for (const p of db.prepare('SELECT team FROM principals WHERE team IS NOT NULL').all() as { team: string }[]) {
      if (findSecrets(p.team).length) classes.team.add(p.team);
    }
    // Sources named elsewhere: the source a connection's saves are filed under (principals.source_label, fixed from its
    // first name), and the Sources screen's rules for a source. They change with the records' source.
    for (const s of db.prepare('SELECT source_label AS v FROM principals WHERE source_label IS NOT NULL UNION ALL SELECT source AS v FROM source_rules').all() as { v: string }[]) {
      if (findSecrets(s.v).length) classes.source.add(foldCase(s.v));
    }
    // Policy values join the classes too (a rule can hold the credential while the records' spelling
    // doesn't), so records and rules always change together.
    type StoredPolicy = { read?: { allow?: PolicyRule[]; deny?: PolicyRule[] }; write?: { project?: string } } & Record<string, unknown>;
    const policies = (db.prepare('SELECT id, policy FROM principals WHERE policy IS NOT NULL').all() as { id: string; policy: string }[]).map((p) => {
      let policy: StoredPolicy;
      try {
        policy = JSON.parse(p.policy) as StoredPolicy;
      } catch {
        policy = {};
      }
      return { id: p.id, policy };
    });
    const rulesOf = (policy: StoredPolicy) => [...(Array.isArray(policy.read?.allow) ? policy.read.allow : []), ...(Array.isArray(policy.read?.deny) ? policy.read.deny : [])];
    // Rules elsewhere match the same labels: the owner's limits on their apps (principals.read_limits)
    // and retention rules. They join the classes and are remapped with the same stand-ins, so a deny
    // limit keeps denying exactly what it did. (Unreadable limits already read nothing: left alone.)
    const limits = (db.prepare('SELECT id, read_limits FROM principals WHERE read_limits IS NOT NULL').all() as { id: string; read_limits: string }[]).flatMap((p) => {
      try {
        const v = JSON.parse(p.read_limits) as unknown;
        return Array.isArray(v) ? [{ id: p.id, rules: v as PolicyRule[] }] : [];
      } catch {
        return [];
      }
    });
    const retention = db.prepare('SELECT id, field, value FROM retention_rules').all() as (PolicyRule & { id: string })[];
    const otherRules: PolicyRule[] = [...limits.flatMap((l) => l.rules), ...retention];
    for (const rule of otherRules) {
      if (typeof rule?.value !== 'string' || !findSecrets(rule.value).length) continue;
      if (rule.field === 'tag') classes.tag.add(normalizeTag(rule.value) ?? rule.value);
      else if (rule.field === 'project' || rule.field === 'type' || rule.field === 'source') classes[rule.field].add(foldCase(rule.value));
    }
    for (const { policy } of policies) {
      for (const rule of rulesOf(policy)) {
        if (typeof rule?.value !== 'string' || !findSecrets(rule.value).length) continue;
        if (rule.field === 'tag') classes.tag.add(normalizeTag(rule.value) ?? rule.value);
        else if (rule.field === 'project' || rule.field === 'type' || rule.field === 'source') classes[rule.field].add(foldCase(rule.value));
      }
      if (typeof policy.write?.project === 'string' && findSecrets(policy.write.project).length) classes.project.add(foldCase(policy.write.project));
    }
    const inClass = (field: Label, v: string | null) => v !== null && classes[field].has(foldCase(v));
    // One stand-in per class, never equal (as rules compare) to a label, tag or team that stays: a
    // stand-in that coincided with an existing name would merge two access groups.
    const unaffectedRuleValues = (field: PolicyRule['field']) =>
      new Set(
        [...policies.flatMap(({ policy }) => rulesOf(policy)), ...otherRules]
          .filter((r) => r?.field === field && typeof r.value === 'string')
          .map((r) => (field === 'tag' ? (normalizeTag(r.value) ?? r.value) : foldCase(r.value))),
      );
    const pick = (base: string, used: (candidate: string) => boolean) => {
      let candidate = base;
      for (let i = 2; used(candidate); i++) candidate = `${base}-${i}`;
      return candidate;
    };
    const standIns = {
      project: new Map<string, string>(),
      type: new Map<string, string>(),
      source: new Map<string, string>(),
      tag: new Map<string, string>(),
      team: new Map<string, string>(),
    };
    for (const field of ['project', 'type', 'source'] as Label[]) {
      const ruleValues = unaffectedRuleValues(field);
      const writeProjects = new Set(policies.map(({ policy }) => policy.write?.project).filter((v): v is string => typeof v === 'string').map(foldCase));
      for (const cls of classes[field]) {
        standIns[field].set(
          cls,
          pick(labelStandIn(cls), (c) => !!db.prepare(`SELECT 1 FROM records WHERE tb_fold(${field}) = ? OR (? AND tb_fold(source_project) = ?) LIMIT 1`).get(foldCase(c), field === 'project' ? 1 : 0, foldCase(c)) || (field === 'project' && !!db.prepare('SELECT 1 FROM project_aliases WHERE alias_folded = ? OR tb_fold(canonical) = ? UNION ALL SELECT 1 FROM project_reviews WHERE name_folded = ? OR tb_fold(into_project) = ? LIMIT 1').get(foldCase(c), foldCase(c), foldCase(c), foldCase(c))) || ruleValues.has(foldCase(c)) || (field === 'project' && writeProjects.has(foldCase(c)))),
        );
      }
    }
    const tagRuleValues = unaffectedRuleValues('tag');
    for (const cls of classes.tag) {
      standIns.tag.set(
        cls,
        pick(tagStandIn(cls), (c) => !!db.prepare('SELECT 1 FROM record_tags WHERE tag = ? UNION ALL SELECT 1 FROM record_tag_exclusions WHERE tag = ? LIMIT 1').get(c, c) || tagRuleValues.has(c)),
      );
    }
    for (const team of classes.team) {
      standIns.team.set(team, pick(`redacted-team-${sha256hex(team).slice(0, 16)}`, (c) => !!db.prepare('SELECT 1 FROM principals WHERE team = ? LIMIT 1').get(c)));
    }
    const mapped = (field: Label, v: string) => standIns[field].get(foldCase(v))!;
    // Only real source items are unique by (source, source_ref) (records_source_item).
    const itemTaken = (source: string, ref: string, id: string) =>
      !!db.prepare("SELECT 1 FROM records WHERE kind = 'source' AND source = ? AND source_ref = ? AND id <> ?").get(source, ref, id);
    for (const r of recordLabels) {
      const change = {
        source: inClass('source', r.source),
        ref: r.source_ref !== null && findSecrets(r.source_ref).length > 0,
        project: inClass('project', r.project),
        sourceProject: inClass('project', r.source_project),
        type: inClass('type', r.type),
      };
      const n = Object.values(change).filter(Boolean).length;
      if (!n) continue;
      out.other++;
      out.redactions += n;
      if (!opts.apply) continue;
      const source = change.source ? mapped('source', r.source) : r.source;
      let ref = change.ref ? `redacted-${sha256hex(r.source_ref!).slice(0, 32)}` : r.source_ref;
      // A genuine collision (case variants of one source with the same reference) is resolved on
      // the reference, never the source: the source label stays what policies are mapped to.
      if (r.kind === 'source' && ref !== null) {
        const base = ref;
        for (let i = 2; itemTaken(source, ref, r.id); i++) ref = `${base}-${i}`;
      }
      db.prepare('UPDATE records SET source = ?, source_ref = ?, project = ?, source_project = ?, type = ? WHERE id = ?').run(
        source,
        ref,
        change.project ? mapped('project', r.project!) : r.project,
        change.sourceProject ? mapped('project', r.source_project!) : r.source_project,
        change.type ? mapped('type', r.type) : r.type,
        r.id,
      );
    }
    // A brief keeps its project under the stand-in (so it stays current, not written again); a
    // Drive folder files under the stand-in from now on.
    for (const b of db.prepare('SELECT project_folded, project FROM briefs').all() as { project_folded: string; project: string }[]) {
      if (!inClass('project', b.project)) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      const to = mapped('project', b.project);
      db.prepare('UPDATE OR IGNORE briefs SET project_folded = ?, project = ? WHERE project_folded = ?').run(foldCase(to), to, b.project_folded);
      // Only if the stand-in had one already; a newer brief waiting for the owner is retired with it (still held from bots).
      retirePending(db, b.project_folded);
      db.prepare('DELETE FROM briefs WHERE project_folded = ?').run(b.project_folded);
    }
    // A credential split across a job's own words (its name, question, project, parameters: QC397-3), which each field
    // alone doesn't show: the job's words go, and it is suspended until the owner gives it new ones.
    for (const j of db.prepare('SELECT id, name, definition, grant_runs_left FROM jobs').all() as { id: string; name: string; definition: string; grant_runs_left: number | null }[]) {
      const d = JSON.parse(j.definition) as { question?: string; project?: string | null; parameters?: { name: string; label: string; default: string }[]; scope_removed?: boolean };
      if (!findSecretsAcross([j.name, d.question ?? '', d.project ?? '', ...(d.parameters ?? []).flatMap((p) => [p.name, p.label, p.default])]).length) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      const clean = { ...d, ...(d.question !== undefined ? { question: '' } : {}), project: null, scope_removed: true, parameters: (d.parameters ?? []).map((p) => ({ ...p, label: p.name, default: '' })) };
      db.prepare("UPDATE jobs SET name = 'Repeatable job', definition = ?, grant_runs_left = NULL, grant_until = NULL, granted_at = NULL WHERE id = ?").run(JSON.stringify(clean), j.id);
    }
    // And in every earlier version of a job (QC399-3): an export carries them all. The job's name at that version isn't
    // kept, so each version's own words are checked together.
    for (const v of db.prepare('SELECT rowid AS k, definition FROM job_versions').all() as { k: number; definition: string }[]) {
      const d = JSON.parse(v.definition) as { question?: string; project?: string | null; parameters?: { name: string; label: string; default: string }[] };
      if (!findSecretsAcross([d.question ?? '', d.project ?? '', ...(d.parameters ?? []).flatMap((p) => [p.name, p.label, p.default])]).length) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      const clean = { ...d, ...(d.question !== undefined ? { question: '' } : {}), project: null, scope_removed: true, parameters: (d.parameters ?? []).map((p) => ({ ...p, name: 'removed', label: 'removed', default: '' })) };
      db.prepare('UPDATE job_versions SET definition = ? WHERE rowid = ?').run(JSON.stringify(clean), v.k);
    }
    // A repeatable job's project, in every version, follows it under the stand-in (jobs.ts).
    for (const [table, key] of [['jobs', 'id'], ['job_versions', 'rowid']] as const) {
      for (const j of db.prepare(`SELECT ${key} AS k, definition FROM ${table}`).all() as { k: string | number; definition: string }[]) {
        const d = JSON.parse(j.definition) as { project?: string | null };
        if (!d.project || !inClass('project', d.project)) continue;
        out.other++;
        out.redactions++;
        if (!opts.apply) continue;
        db.prepare(`UPDATE ${table} SET definition = ? WHERE ${key} = ?`).run(JSON.stringify({ ...d, project: mapped('project', d.project) }), j.k);
      }
    }
    for (const j of db.prepare('SELECT id, created_from FROM jobs WHERE created_from IS NOT NULL').all() as { id: string; created_from: string }[]) {
      const c = JSON.parse(j.created_from) as { project?: string | null };
      if (!c.project || !inClass('project', c.project)) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      db.prepare('UPDATE jobs SET created_from = ? WHERE id = ?').run(JSON.stringify({ ...c, project: mapped('project', c.project) }), j.id);
    }
    // A proposed lesson's project scope follows its project under the stand-in (QC395-7).
    for (const p of db.prepare("SELECT id, scope_value FROM memory_proposals WHERE scope_kind = 'project' AND scope_value IS NOT NULL").all() as { id: string; scope_value: string }[]) {
      if (!inClass('project', p.scope_value)) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      db.prepare('UPDATE memory_proposals SET scope_value = ? WHERE id = ?').run(mapped('project', p.scope_value), p.id);
    }
    // Whether a project's briefs wait for the owner follows it under the stand-in (briefstate.ts moveReview).
    for (const b of db.prepare('SELECT project_folded FROM brief_review').all() as { project_folded: string }[]) {
      if (!inClass('project', b.project_folded)) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      moveReview(db, b.project_folded, foldCase(mapped('project', b.project_folded)));
    }
    for (const f of db.prepare('SELECT folder_id, project FROM drive_folders WHERE project IS NOT NULL').all() as { folder_id: string; project: string }[]) {
      if (!inClass('project', f.project)) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE drive_folders SET project = ? WHERE folder_id = ?').run(mapped('project', f.project), f.folder_id);
    }
    for (const f of db.prepare('SELECT calendar_id, project FROM calendars WHERE project IS NOT NULL').all() as { calendar_id: string; project: string }[]) {
      if (!inClass('project', f.project)) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE calendars SET project = ? WHERE calendar_id = ?').run(mapped('project', f.project), f.calendar_id);
    }
    // Settings that file new items: a GitHub repository's project, a source's default project and tags, a Gmail label's
    // tag. Remapped with the records, so what arrives next lands under the stand-in the policies now match (QC350-2).
    for (const g of db.prepare('SELECT repo, project FROM github_repos WHERE project IS NOT NULL').all() as { repo: string; project: string }[]) {
      if (!inClass('project', g.project)) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE github_repos SET project = ? WHERE repo = ?').run(mapped('project', g.project), g.repo);
    }
    // A Doc Press press's project likewise: its next release and version land under the stand-in (QC375-5).
    for (const p of db.prepare('SELECT id, project FROM doc_presses WHERE project IS NOT NULL').all() as { id: string; project: string }[]) {
      if (!inClass('project', p.project)) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE doc_presses SET project = ? WHERE id = ?').run(mapped('project', p.project), p.id);
    }
    for (const s of db.prepare('SELECT source, mode, default_project, tags, include, exclude FROM source_rules').all() as {
      source: string;
      mode: string;
      default_project: string | null;
      tags: string;
      include: string;
      exclude: string;
    }[]) {
      const project = inClass('project', s.default_project);
      const tags = sourceRuleTags(db, s.source).map((t) => t.tag);
      const tagHits = tags.filter((t) => classes.tag.has(t)).length;
      // Include and exclude patterns holding a credential are cleaned too (QC351-1). A cleaned pattern no longer matches
      // what it did: an exclusion would let more in, so the source is paused until the owner fixes its patterns.
      const patterns = (raw: string) => {
        try {
          const v = JSON.parse(raw) as unknown;
          return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : [];
        } catch {
          return [];
        }
      };
      const cleaned = (list: string[]) => list.map((p) => redactSecrets(p));
      const inc = cleaned(patterns(s.include));
      const exc = cleaned(patterns(s.exclude));
      const patternHits = [...inc, ...exc].reduce((n, p) => n + p.count, 0);
      if (!project && !tagHits && !patternHits) continue;
      out.other++;
      out.redactions += Number(project) + tagHits + patternHits;
      if (!opts.apply) continue;
      db.prepare('UPDATE source_rules SET default_project = ?, tags = ?, include = ?, exclude = ?, mode = ? WHERE source = ?').run(
        project ? mapped('project', s.default_project!) : s.default_project,
        JSON.stringify(tags.map((t) => standIns.tag.get(t) ?? t)),
        patternHits ? JSON.stringify(inc.map((p) => p.text)) : s.include,
        patternHits ? JSON.stringify(exc.map((p) => p.text)) : s.exclude,
        patternHits && s.mode === 'collect' ? 'paused' : s.mode,
        s.source,
      );
    }
    // A project renamed here can change what a source's include and exclude patterns admit (an exclusion "Secret-*" no
    // longer matching "redacted-…"): such a collecting source is paused until the owner looks, never left collecting
    // more than before (QC352-1).
    const renamed = [...classes.project].map((cls) => [cls, standIns.project.get(cls)!] as const);
    if (renamed.length) {
      const list = (raw: string) => {
        try {
          const v = JSON.parse(raw) as unknown;
          return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : [];
        } catch {
          return [];
        }
      };
      for (const s of db.prepare("SELECT source, include, exclude FROM source_rules WHERE mode = 'collect'").all() as { source: string; include: string; exclude: string }[]) {
        const pats = [...list(s.include), ...list(s.exclude)];
        if (!pats.some((p) => renamed.some(([from, to]) => projectMatches(p, from) !== projectMatches(p, to)))) continue;
        out.other++;
        out.redactions++;
        if (opts.apply) db.prepare("UPDATE source_rules SET mode = 'paused' WHERE source = ?").run(s.source);
      }
    }
    for (const l of db.prepare('SELECT label_id, tag FROM gmail_labels').all() as { label_id: string; tag: string }[]) {
      if (!classes.tag.has(l.tag)) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE gmail_labels SET tag = ? WHERE label_id = ?').run(standIns.tag.get(l.tag)!, l.label_id);
    }
    for (const table of ['watches', 'commitments'] as const) {
      for (const f of db.prepare(`SELECT id, project FROM ${table} WHERE project IS NOT NULL`).all() as { id: string; project: string }[]) {
        if (!inClass('project', f.project)) continue;
        out.other++;
        out.redactions++;
        if (opts.apply) db.prepare(`UPDATE ${table} SET project = ? WHERE id = ?`).run(mapped('project', f.project), f.id);
      }
    }
    // Aliases: a name and the project it means each become their stand-in, so a record arriving
    // under a safe alias lands in the cleaned project, not the old name.
    for (const a of db.prepare('SELECT alias_folded, alias, canonical FROM project_aliases').all() as { alias_folded: string; alias: string; canonical: string | null }[]) {
      const name = inClass('project', a.alias);
      const target = inClass('project', a.canonical);
      if (!name && !target) continue;
      out.other++;
      out.redactions += Number(name) + Number(target);
      if (!opts.apply) continue;
      const alias = name ? mapped('project', a.alias) : a.alias;
      db.prepare('UPDATE OR REPLACE project_aliases SET alias_folded = ?, alias = ?, canonical = ? WHERE alias_folded = ?').run(foldCase(alias), alias, target ? mapped('project', a.canonical!) : a.canonical, a.alias_folded);
    }
    // The owner's decisions on project names (projects.ts newProjectNames): the name decided and the project it was taken
    // into each become their stand-in, so the decision still applies to the cleaned name (QC334-2).
    for (const p of db.prepare('SELECT name_folded, name, into_project FROM project_reviews').all() as { name_folded: string; name: string; into_project: string | null }[]) {
      const name = inClass('project', p.name);
      const target = inClass('project', p.into_project);
      if (!name && !target) continue;
      out.other++;
      out.redactions += Number(name) + Number(target);
      if (!opts.apply) continue;
      const to = name ? mapped('project', p.name) : p.name;
      db.prepare('UPDATE OR REPLACE project_reviews SET name_folded = ?, name = ?, into_project = ? WHERE name_folded = ?').run(foldCase(to), to, target ? mapped('project', p.into_project!) : p.into_project, p.name_folded);
    }
    // Tags and remembered removed tags: replaced by their stand-in (rows replaced, not deleted).
    for (const table of ['record_tags', 'record_tag_exclusions'] as const) {
      for (const t of db.prepare(`SELECT * FROM ${table}`).all() as { record_id: string; tag: string; origin?: string; created_at: string }[]) {
        if (!classes.tag.has(t.tag)) continue;
        out.other++;
        out.redactions++;
        if (!opts.apply) continue;
        if (table === 'record_tags') {
          db.prepare('INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, ?, ?)').run(t.record_id, standIns.tag.get(t.tag)!, t.origin, t.created_at);
        } else {
          db.prepare('INSERT OR IGNORE INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, ?, ?)').run(t.record_id, standIns.tag.get(t.tag)!, t.created_at);
        }
        db.prepare(`DELETE FROM ${table} WHERE record_id = ? AND tag = ?`).run(t.record_id, t.tag);
        if (table === 'record_tags') indexRecord(db, t.record_id);
      }
    }
    // Bots to disable (tokens and codes revoked) until the owner reviews them: access must never
    // change silently.
    const review = new Set<string>();
    // Team names: one distinct stand-in per distinct team, so membership is unchanged.
    for (const p of db.prepare('SELECT id, team FROM principals WHERE team IS NOT NULL').all() as { id: string; team: string }[]) {
      if (!classes.team.has(p.team)) continue;
      out.other++;
      out.redactions++;
      review.add(p.id);
      if (opts.apply) db.prepare('UPDATE principals SET team = ?, updated_at = ? WHERE id = ?').run(standIns.team.get(p.team)!, nowIso(), p.id);
    }
    // A connection's source label and the Sources rules for a source: their stand-in, as the records' source.
    for (const p of db.prepare('SELECT id, source_label FROM principals WHERE source_label IS NOT NULL').all() as { id: string; source_label: string }[]) {
      if (!classes.source.has(foldCase(p.source_label))) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE principals SET source_label = ?, updated_at = ? WHERE id = ?').run(mapped('source', p.source_label), nowIso(), p.id);
    }
    for (const s of db.prepare('SELECT source FROM source_rules').all() as { source: string }[]) {
      if (!classes.source.has(foldCase(s.source))) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      // Onto the stand-in's rule unless it has one already (then this one, holding the credential, goes).
      if (!db.prepare('UPDATE OR IGNORE source_rules SET source = ? WHERE source = ?').run(mapped('source', s.source), s.source).changes) db.prepare('DELETE FROM source_rules WHERE source = ?').run(s.source);
    }
    // Policies: rules matching a replaced class (or holding a credential themselves) are remapped
    // with the same stand-in functions; anything else holding a credential is redacted.
    for (const p of db.prepare('SELECT id, policy FROM principals WHERE policy IS NOT NULL').all() as { id: string; policy: string }[]) {
      let policy: { read?: { allow?: PolicyRule[]; deny?: PolicyRule[] }; write?: { project?: string } } & Record<string, unknown>;
      try {
        policy = JSON.parse(p.policy) as typeof policy;
      } catch {
        policy = {};
      }
      let changed = false;
      const mapRule = (rule: PolicyRule): PolicyRule => {
        if (typeof rule?.value !== 'string') return rule;
        if (rule.field === 'tag') {
          const tag = normalizeTag(rule.value) ?? rule.value;
          if (!classes.tag.has(tag)) return rule;
          changed = true;
          return { ...rule, value: standIns.tag.get(tag)! };
        }
        // Every rule value holding a credential joined a class above, so it has a stand-in; a rule
        // with an unknown field matches nothing and is left to the general redaction below.
        if (rule.field !== 'project' && rule.field !== 'type' && rule.field !== 'source') return rule;
        if (!inClass(rule.field, rule.value)) return rule;
        changed = true;
        return { ...rule, value: mapped(rule.field, rule.value) };
      };
      if (policy.read) {
        if (Array.isArray(policy.read.allow)) policy.read.allow = policy.read.allow.map(mapRule);
        if (Array.isArray(policy.read.deny)) policy.read.deny = policy.read.deny.map(mapRule);
      }
      if (policy.write && typeof policy.write.project === 'string' && (inClass('project', policy.write.project) || findSecrets(policy.write.project).length)) {
        policy.write.project = mapped('project', policy.write.project);
        changed = true;
      }
      const count = { n: 0 };
      const cleaned = redactJsonValue(policy, count); // anything else in it
      if (!changed && !count.n) continue;
      out.other++;
      out.redactions++;
      review.add(p.id);
      if (opts.apply) db.prepare('UPDATE principals SET policy = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(cleaned), nowIso(), p.id);
    }
    // The owner's limits on their apps and retention rules: remapped with the same stand-ins (the
    // connection isn't disabled: what it may read doesn't change).
    const remap = (rule: PolicyRule): PolicyRule | null => {
      if (typeof rule?.value !== 'string') return null;
      if (rule.field === 'tag') {
        const tag = normalizeTag(rule.value) ?? rule.value;
        return classes.tag.has(tag) ? { ...rule, value: standIns.tag.get(tag)! } : null;
      }
      if (rule.field !== 'project' && rule.field !== 'type' && rule.field !== 'source') return null;
      return inClass(rule.field, rule.value) ? { ...rule, value: mapped(rule.field, rule.value) } : null;
    };
    for (const l of limits) {
      let changed = false;
      const next = l.rules.map((r) => {
        const m = remap(r);
        if (m) changed = true;
        return m ?? r;
      });
      if (!changed) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE principals SET read_limits = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), nowIso(), l.id);
    }
    for (const r of retention) {
      const m = remap(r);
      if (!m) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE retention_rules SET value = ? WHERE id = ?').run(m.value, r.id);
    }
    // People's aliases: the alias and the key it is matched by (which holds the same text) together;
    // one whose cleaned key another alias already has goes.
    for (const a of db.prepare('SELECT rowid AS k, alias FROM entity_aliases').all() as { k: number; alias: string }[]) {
      const red = redactSecrets(a.alias);
      if (!red.count) continue;
      out.other++;
      out.redactions += red.count;
      if (!opts.apply) continue;
      if (!db.prepare('UPDATE OR IGNORE entity_aliases SET alias = ?, alias_key = ? WHERE rowid = ?').run(red.text, nameKey(red.text) || `redacted-${a.k}`, a.k).changes) {
        db.prepare('DELETE FROM entity_aliases WHERE rowid = ?').run(a.k);
      }
    }
    // Names a record used for a person (part of the row's key): a cleaned one that another row of the
    // same record and entity already has goes.
    for (const a of db.prepare('SELECT rowid AS k, name FROM entity_mention_names').all() as { k: number; name: string }[]) {
      const red = redactSecrets(a.name);
      if (!red.count) continue;
      out.other++;
      out.redactions += red.count;
      if (!opts.apply) continue;
      if (!db.prepare('UPDATE OR IGNORE entity_mention_names SET name = ? WHERE rowid = ?').run(red.text, a.k).changes) db.prepare('DELETE FROM entity_mention_names WHERE rowid = ?').run(a.k);
    }
    out.disabledBots = review.size;
    if (opts.apply) {
      for (const id of review) {
        db.prepare("UPDATE principals SET status = 'disabled', updated_at = ? WHERE id = ?").run(nowIso(), id);
        db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL').run(Math.floor(Date.now() / 1000), id);
        db.prepare('DELETE FROM oauth_codes WHERE principal_id = ?').run(id);
      }
    }    // Connection names are unique: one holding a credential becomes "Connection <id>" (more of the
    // id is used if that name is taken), so two cleaned names never collide.
    for (const p of db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]) {
      if (!redactSecrets(p.name).count) continue;
      out.other++;
      out.redactions++;
      if (!opts.apply) continue;
      let len = 8;
      let name = `Connection ${p.id.slice(-len)}`;
      while (db.prepare('SELECT 1 FROM principals WHERE name = ? AND id <> ?').get(name, p.id) && len < p.id.length) name = `Connection ${p.id.slice(-++len)}`;
      db.prepare('UPDATE principals SET name = ?, updated_at = ? WHERE id = ?').run(name, nowIso(), p.id);
    }
    eachRow<{ k: string; title: string; body_md: string }>(db, 'records', 'id', 'title, body_md', (r) => {
      // Each on its own, then together (a credential begun in the title and ended in the text: secrets.ts redactJoined).
      const { title: t, body: b } = redactTitleAndBody(r.title, r.body_md);
      if (!t.count && !b.count) return;
      out.records++;
      out.redactions += t.count + b.count;
      if (!opts.apply) return;
      db.prepare('UPDATE records SET title = ?, body_md = ?, body_sha256 = ?, updated_at = ? WHERE id = ?').run(t.text, b.text, sha256hex(b.text), nowIso(), r.k);
      indexRecord(db, r.k);
    });
    eachRow<{ k: string; title: string; body_md: string }>(db, 'revisions', 'id', 'title, body_md', (v) => {
      const { title: t, body: b } = redactTitleAndBody(v.title, v.body_md);
      if (!t.count && !b.count) return;
      out.revisions++;
      out.redactions += t.count + b.count;
      if (opts.apply) db.prepare('UPDATE revisions SET title = ?, body_md = ?, body_sha256 = ? WHERE id = ?').run(t.text, b.text, sha256hex(b.text), v.k);
    });
    for (const [table, key, column, kind] of OTHER_TEXT) {
      eachRow<{ k: string | number; v: string | null }>(db, table, key, `${column} AS v`, (row) => {
        if (row.v === null) return;
        const red = redactStoredValue(String(row.v), kind);
        if (!red.count) return;
        out.other++;
        out.redactions += red.count;
        if (opts.apply) db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`).run(red.text, row.k);
      });
    }
    // Domain objects whose fields hold a credential only together ("DB_PASSWORD =" in one, the value in another), stored
    // before the save checks compared fields (QC352-3, QC353-1): each object is checked whole, with the fields its save
    // check compares (People: name, aliases, note, mentions' names, roles, organizations and quotes; a commitment: text,
    // who, why, quote, the who read from the record; a Voice item: its texts, note and exemplar reason). The fields that
    // make it up are cleared (each whose removal breaks it; all of them if the credential is repeated), keys kept: an
    // alias that contributes is removed, a mention's name forgotten. An object with too many fields to compare is left.
    type Part = { text: string; clear: () => void };
    const splitCheck = (fixed: string[], parts: Part[]) => {
      const live = parts.filter((p) => p.text);
      if (!live.length) return;
      // Every value with every other, however many (QC355-1: never "too many to check" taken as clean).
      const found = (list: string[]) => foundAcrossAll([...fixed, ...list]);
      const all = live.map((p) => p.text);
      if (!found(all)) return;
      // The values that make one up with another (or with the fixed name), either way round.
      const pairs = live.filter((p, i) => findSecretsBetween([p.text], [...fixed, ...all.filter((_, j) => j !== i)]).length > 0);
      // And those that make one up only with several neighbours, as the joined text reads them (up to six fields in a
      // row, in the order the save check reads them), so a credential spread across three fields isn't answered by
      // clearing the whole entry.
      const joined = [...fixed, ...all];
      const inRuns = new Set<string>();
      for (let n = 3; n <= 6; n++) {
        for (let i = 0; i + n <= joined.length; i++) {
          const run = joined.slice(i, i + n);
          // Only a smallest run (neither end can go), so harmless neighbours aren't caught with it.
          const hit = (r: string[]) => findSecrets(r.join('\n')).length > 0;
          if (hit(run) && !hit(run.slice(1)) && !hit(run.slice(0, -1))) for (const x of run) inRuns.add(x);
        }
      }
      const contributors = [...new Set([...pairs, ...live.filter((p) => inRuns.has(p.text))])];
      const rest = live.filter((p) => !contributors.includes(p)).map((p) => p.text);
      // Cleared, the rest must hold none together any more; if it still does, everything goes.
      const clear = contributors.length && !found(rest) ? contributors : live;
      out.other++;
      out.redactions += clear.length;
      if (opts.apply) for (const p of clear) p.clear();
    };
    const SPLIT = SPLIT_CREDENTIAL;
    // People: the values its save check compares, gathered by the same functions (people.ts entityFields and
    // mentionStrings: name, note, aliases, kept note names; mentions' names, roles, organizations, quotes, and the names
    // and quotes each record used), so the sweep can't drift from it (QC354-1). A value that makes up a credential is
    // cleared wherever the entry holds it (the name, its key, stays).
    for (const e of db.prepare('SELECT id, name FROM entities').all() as { id: string; name: string }[]) {
      const values = [...new Set([...entityFields(db, e.id), ...mentionStrings(db, e.id)])].filter((v) => v !== e.name);
      splitCheck(
        [e.name],
        values.map((v) => ({ text: v, clear: () => clearEntityValue(db, e.id, e.name, v) })),
      );
    }
    // Voice guides: guide text, changelog, rules and exemplar reasons, as their save check compares them (voice.ts
    // guideStrings) (QC354-2).
    for (const g of db.prepare('SELECT id, guide_md, rules, exemplars, changelog_md, model FROM voice_guides').all() as { id: string; guide_md: string; rules: string; exemplars: string; changelog_md: string | null; model: string | null }[]) {
      const rules = parseList<{ text: string }>(g.rules);
      const exemplars = parseList<{ reason?: string | null }>(g.exemplars);
      const values = [...new Set(guideStrings(g.guide_md, rules, exemplars, g.changelog_md, g.model).filter((v): v is string => !!v))];
      splitCheck(
        [],
        values.map((v) => ({ text: v, clear: () => clearGuideValue(db, g.id, v) })),
      );
    }    const columnParts = (table: string, key: string, row: Record<string, unknown>, columns: string[]): Part[] =>
      columns.map((c) => ({
        text: typeof row[c] === 'string' ? (row[c] as string) : '',
        clear: () => db.prepare(`UPDATE ${table} SET ${c} = ? WHERE ${key} = ?`).run(SPLIT, row.k),
      }));
    // A result's model name (enrichments, shown with the record) with the record's title and text, either way round: a
    // name in one and its value in the other, stored before submissions compared them (QC364-1). The model name goes.
    // Paged (one enrichment at a time), and against every version the record has had (its revisions too: a title edited
    // since may still be shown with the model in the record's history, QC365-1).
    const versions = db.prepare('SELECT title, body_md FROM records WHERE id = ? UNION ALL SELECT title, body_md FROM revisions WHERE record_id = ?');
    eachRow<{ k: string; model: string | null; record_id: string }>(db, 'enrichments', 'id', 'model_reported AS model, record_id', (en) => {
      if (!en.model || en.model === SPLIT_CREDENTIAL) return;
      // Each version's title and text with the model, all three together (QC367-1).
      const all = versions.all(en.record_id, en.record_id) as { title: string; body_md: string }[];
      if (!all.some((v) => findSecretsAcross([v.title, en.model!, v.body_md]).length)) return;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('UPDATE enrichments SET model_reported = ? WHERE id = ?').run(SPLIT_CREDENTIAL, en.k);
    });    // A bot's stored index: its title, model name and text together (QC366-2).
    const INDEX_COLS = ['title', 'model_reported', 'body_md'];
    eachRow<{ k: string } & Record<string, unknown>>(db, 'bot_indexes', 'id', INDEX_COLS.join(', '), (row) => splitCheck([], columnParts('bot_indexes', 'id', row, INDEX_COLS)));
    // A Librarian brief: its topic, title, model name and text together.
    const BRIEF_COLS = ['topic', 'project', 'title', 'model_reported', 'body_md'];
    eachRow<{ k: string } & Record<string, unknown>>(db, 'librarian_requests', 'id', BRIEF_COLS.join(', '), (row) => splitCheck([], columnParts('librarian_requests', 'id', row, BRIEF_COLS)));
    const COMMIT_COLS = ['text', 'who', 'why', 'quote', 'extracted_who'];
    eachRow<{ k: string } & Record<string, unknown>>(db, 'commitments', 'id', COMMIT_COLS.join(', '), (row) => splitCheck([], columnParts('commitments', 'id', row, COMMIT_COLS)));
    const VOICE_COLS = ['draft_text', 'final_text', 'note', 'exemplar_reason'];
    eachRow<{ k: string } & Record<string, unknown>>(db, 'voice_items', 'id', VOICE_COLS.join(', '), (row) => splitCheck([], columnParts('voice_items', 'id', row, VOICE_COLS)));
    // A Model Lab trial's result: its model and fields read together, and the owner's note with them (lab.ts, QC368-2).
    // A note completing a credential goes; a result that holds one across its fields is withdrawn, keeping nothing.
    eachRow<{ k: string; model: string | null; note: string | null; output: string | null; source_work_id: string; baseline_record_id: string; baseline_revision_id: string | null }>(
      db,
      'lab_outputs',
      'work_id',
      'model, note, output, source_work_id, baseline_record_id, baseline_revision_id',
      (row) => {
      const texts = [row.model ?? '', ...jsonStrings(row.output)].filter(Boolean);
      let held: boolean;
      try {
        held = findSecretsAcross(texts).length > 0;
      } catch {
        held = findSecrets(texts.join('\n')).length > 0;
      }
      if (held) {
        out.other++;
        out.redactions++;
        if (opts.apply) db.prepare("UPDATE lab_outputs SET output = NULL, note = NULL, pick = NULL, decided_at = NULL, status = 'withdrawn' WHERE work_id = ?").run(row.k);
      } else if (row.note && noteCompletes(row.note, noteBeside(db, row))) {
        // With the result in use and its model too (QC369-1).
        out.other++;
        out.redactions++;
        if (opts.apply) db.prepare('UPDATE lab_outputs SET note = NULL WHERE work_id = ?').run(row.k);
      }
      },
    );
    // And the copies of Voice items that distillations and evaluation cases were given (params.items: draft, final,
    // stated_reason), whatever the work's status, each copy checked whole as the item is (QC357-1). A pending
    // distillation whose copy changed is withdrawn and queued afresh.
    const requeue = new Set<string>();
    for (const table of ['work_items', 'eval_cases'] as const) {
      eachRow<{ k: string; params: string | null; status?: string }>(db, table, 'id', table === 'work_items' ? 'params, status' : 'params', (row) => {
        let p: { profile_id?: unknown; items?: unknown };
        try {
          p = JSON.parse(row.params ?? 'null') as typeof p;
        } catch {
          return;
        }
        if (!p || !Array.isArray(p.items)) return;
        let changed = false;
        for (const it of p.items as Record<string, unknown>[]) {
          if (!it || typeof it !== 'object') continue;
          splitCheck(
            [],
            ['draft', 'final', 'stated_reason'].map((k) => ({
              text: typeof it[k] === 'string' ? (it[k] as string) : '',
              clear: () => {
                it[k] = SPLIT_CREDENTIAL;
                changed = true;
              },
            })),
          );
        }
        if (!changed) return;
        const pending = table === 'work_items' && row.status === 'pending';
        if (pending) db.prepare("UPDATE work_items SET params = ?, status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ?").run(JSON.stringify(p), nowIso(), row.k);
        else db.prepare(`UPDATE ${table} SET params = ? WHERE id = ?`).run(JSON.stringify(p), row.k);
        if (pending && typeof p.profile_id === 'string') requeue.add(p.profile_id);
      });
    }
    for (const profile of requeue) if (db.prepare('SELECT 1 FROM voice_profiles WHERE id = ? AND paused = 0').get(profile)) queueDistill(db, profile);    // Sign-ins bound to an address holding a credential (QC350-3): not rebound silently to a cleaned address. An
    // authorization code for one goes (they last minutes); a client registered with one has its tokens and codes
    // revoked and the address cleaned, so it signs in again (and fails until its own address is safe).
    for (const c of db.prepare('SELECT code_hash, redirect_uri FROM oauth_codes').all() as { code_hash: string; redirect_uri: string }[]) {
      if (!findSecrets(c.redirect_uri).length) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(c.code_hash);
    }
    for (const c of db.prepare('SELECT client_id, redirect_uris, jwks_uri FROM oauth_clients').all() as { client_id: string; redirect_uris: string | null; jwks_uri: string | null }[]) {
      const uris = c.redirect_uris === null ? null : redactStoredValue(c.redirect_uris, 'json');
      const jwks = c.jwks_uri === null ? null : redactSecrets(c.jwks_uri);
      const n = (uris?.count ?? 0) + (jwks?.count ?? 0);
      if (!n) continue;
      out.other++;
      out.redactions += n;
      if (!opts.apply) continue;
      db.prepare('UPDATE oauth_clients SET redirect_uris = ?, jwks_uri = ? WHERE client_id = ?').run(uris ? uris.text : null, jwks ? jwks.text : null, c.client_id);
      db.prepare('UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE client_id = ?').run(nowIso(), c.client_id);
      db.prepare('DELETE FROM oauth_codes WHERE client_id = ?').run(c.client_id);
    }
    // Re-import permissions keep a deleted record's source and reference as the record had them: cleaned the same way
    // (the source's stand-in, the reference's hash), so they still match what the records now say.
    for (const a of db.prepare('SELECT rowid AS k, source, source_ref FROM reimport_allowed').all() as { k: number; source: string; source_ref: string }[]) {
      const src = inClass('source', a.source);
      const ref = findSecrets(a.source_ref).length > 0;
      if (!src && !ref) continue;
      out.other++;
      out.redactions += Number(src) + Number(ref);
      if (opts.apply) {
        db.prepare('UPDATE OR REPLACE reimport_allowed SET source = ?, source_ref = ? WHERE rowid = ?').run(
          src ? mapped('source', a.source) : a.source,
          ref ? `redacted-${sha256hex(a.source_ref).slice(0, 32)}` : a.source_ref,
          a.k,
        );
      }
    }
    // A dismissed graph health finding keyed by a name holding a credential: the dismissal goes (the finding shows
    // again, under the cleaned names, and can be dismissed again).
    for (const d of db.prepare('SELECT rowid AS k, key FROM graph_health_dismissals').all() as { k: number; key: string }[]) {
      if (!findSecrets(d.key).length) continue;
      out.other++;
      out.redactions++;
      if (opts.apply) db.prepare('DELETE FROM graph_health_dismissals WHERE rowid = ?').run(d.k);
    }
  };
  if (!opts.apply) {
    db.transaction(run)();
    return out;
  }
  let release: () => void;
  try {
    fs.mkdirSync(config.backupsDir, { recursive: true, mode: 0o750 });
    release = acquireBackupLock(config.backupsDir);
  } catch (err) {
    if (/already running/.test(String(err))) throw new Error('A backup is running; run this again when it has finished.');
    throw err;
  }
  try {
    purgeDeletedArtifacts(db, config.artifactsDir); // any left from an interrupted earlier run
    db.transaction(run).immediate();
    // Removed text can survive in the full-text index (FTS5 keeps obsolete terms in its segments
    // until they merge) and in freed pages and the WAL: rebuild the index from the cleaned text,
    // then checkpoint and compact the file (secure_delete zeroes freed pages; VACUUM rewrites).
    // Always done on apply, so residue from earlier cleanups or edits is removed too.
    // Each step after the commit is tried on its own: a failure (busy, disk full) never hides that
    // the redaction committed, and never skips the other steps or the report.
    const problems: string[] = [];
    let compacted = false;
    try {
      db.exec("INSERT INTO search_fts (search_fts) VALUES ('rebuild')");
      db.exec("INSERT INTO search_fts (search_fts) VALUES ('optimize')");
      compacted = checkpoint(db);
      if (compacted) {
        db.exec('VACUUM');
        compacted = checkpoint(db);
      }
      if (!compacted) problems.push('the database file could not be compacted while other connections were reading (run this again in a quiet moment)');
    } catch (err) {
      problems.push(`rebuilding the search index or compacting the database failed (${safeErrorText(err).slice(0, 200)}); run this again`);
    }
    // The replaced originals are gone from the database; remove their files.
    let filesLeft = 0;
    try {
      filesLeft = purgeDeletedArtifacts(db, config.artifactsDir).length;
    } catch (err) {
      filesLeft = -1;
      problems.push(`deleting replaced original files failed (${safeErrorText(err).slice(0, 200)}); they stay queued and are retried`);
    }
    if (filesLeft > 0) problems.push(`${filesLeft} replaced original files could not be deleted yet (they stay queued and are retried; backups skip them)`);
    // Recorded only now, so the entry says whether the old bytes are really gone.
    try {
      audit(db, { actor: 'system', action: 'maintenance.redact_stored', outcome: problems.length ? 'error' : 'ok', detail: { ...out, compacted, files_left: filesLeft } });
    } catch (err) {
      problems.push(`the audit entry could not be written (${safeErrorText(err).slice(0, 200)})`);
    }
    if (problems.length) throw new Error(`Redaction committed, but ${problems.join('; and ')}.`);
  } finally {
    release();
  }
  return out;
}

/**
 * Checkpoints the WAL into the database file and truncates it, retrying briefly; false if readers
 * kept it from completing (then pre-cleanup pages may still be in the WAL or the file).
 */
function checkpoint(db: DB): boolean {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [r] = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number; log: number; checkpointed: number }[];
    if (!r || (r.busy === 0 && r.log <= 0)) return true; // not in WAL mode, or fully checkpointed and truncated
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return false;
}

/**
 * Records whose stored originals (a collected session's JSONL, an imported export; the current one and
 * every earlier version's) name other records by id depend on them, as their text does (records.ts
 * syncCitations): a session rendered before tool results listed the records they named, or cut where a
 * name was, still holds that record's text. Each record and original pair is read once
 * (original_citation_scans); edges are add-only. A record with an original that can't be read is marked
 * lineage-incomplete until it can. Returns how many edges were added.
 */
export function citeFromOriginals(db: DB, artifactsDir: string): number {
  const rows = db
    .prepare(
      `SELECT DISTINCT p.id, p.sha FROM (
         SELECT id, original_sha256 AS sha FROM records WHERE original_sha256 IS NOT NULL
         UNION SELECT record_id AS id, original_sha256 AS sha FROM revisions WHERE original_sha256 IS NOT NULL
       ) p WHERE EXISTS (SELECT 1 FROM records r WHERE r.id = p.id)
         AND NOT EXISTS (SELECT 1 FROM original_citation_scans s WHERE s.record_id = p.id AND s.sha256 = p.sha)`,
    )
    .all() as { id: string; sha: string }[];
  let added = 0;
  for (const r of rows) {
    const art = getArtifact(db, r.sha);
    let text: string | null = null;
    try {
      text = art ? readArtifact(artifactsDir, art).toString('utf8') : null;
    } catch {
      text = null;
    }
    if (text === null) {
      // Missing, unreadable or failing its hash check: out of every app's reach until it is read (tried
      // again on each scan).
      markLineageIncomplete(db, r.id, 'unread', r.sha);
      continue;
    }
    added += citeFromOriginalText(db, r.id, r.sha, text);
  }
  // References that didn't resolve and now do (a record restored, say) become dependencies.
  resolveUnresolved(db);
  return added;
}
