// Shapes returned by the admin API (apps/server/src/admin/api.ts).

export type Kind = 'source' | 'derived';
export type ReviewState = 'unreviewed' | 'suggested' | 'confirmed' | 'disputed' | 'rejected';
export type LifecycleState = 'active' | 'superseded' | 'archived' | 'deletion_pending' | 'deleted';

export interface SessionState {
  authenticated: boolean;
  owner_exists: boolean;
  username: string | null;
  expires_at: number | null;
  version: string;
}

export interface RecordRow {
  id: string;
  kind: Kind;
  type: string;
  title: string;
  project: string | null;
  source: string;
  source_ref: string | null;
  original_sha256: string | null;
  body_md: string;
  body_sha256: string;
  current_revision_id: string | null;
  revision_count: number;
  origin_kind: string;
  origin_principal_id: string | null;
  processing_state: string;
  review_state: ReviewState;
  lifecycle_state: LifecycleState;
  owner_override: 0 | 1;
  stale: 0 | 1;
  pinned: 0 | 1;
  importance: number;
  is_fixture: 0 | 1;
  source_created_at: string | null;
  source_modified_at: string | null;
  observed_at: string | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SearchHit {
  id: string;
  title: string;
  type: string;
  kind: Kind;
  project: string | null;
  source: string;
  origin_kind: string;
  review_state: ReviewState;
  lifecycle_state: LifecycleState;
  is_fixture: 0 | 1;
  stale: 0 | 1;
  pinned: 0 | 1;
  revision_count: number;
  current_revision_id: string | null;
  source_created_at: string | null;
  created_at: string;
  updated_at: string;
  snippet: string;
  title_hl: string | null;
  matched: string[];
  rank: number | null;
  similarity: number | null;
}

export interface Facet {
  value: string;
  count: number;
}

export interface SearchResult {
  total: number;
  items: SearchHit[];
  facets: Record<'project' | 'type' | 'source' | 'kind' | 'review' | 'tag', Facet[]>;
  query: { match: string | null; terms: string[]; mode: 'keyword' | 'hybrid' | 'list' };
}

export interface Revision {
  id: string;
  seq: number;
  title: string;
  origin_kind: string;
  actor: string;
  actor_name: string;
  note: string | null;
  applied: 0 | 1;
  body_sha256: string;
  chars: number;
  created_at: string;
  current: boolean;
}

export interface EdgeRef {
  rel: string;
  id: string;
  title: string;
  kind: Kind;
  type: string;
  lifecycle_state: LifecycleState;
  edge_id: string;
  /** Who asserted the link: owner, source (the record's text), ai, agent (a bot or app) or system (TensorBank). */
  origin: string;
  principal_name: string | null;
  confidence: number | null;
  /** Why, in the asserter's words. */
  evidence: string | null;
  /** A contradiction the owner settled as both standing. */
  resolved_at: string | null;
  linked_at: string;
}

export interface RecordDetail {
  record: RecordRow;
  tags: { tag: string; origin: string }[];
  revisions: Revision[];
  edges: { out: EdgeRef[]; in: EdgeRef[] };
  enrichment: {
    task: string;
    playbook_version: number;
    playbook_sha256: string;
    model_reported: string;
    principal_id: string;
    principal_name: string;
    work_item_id: string;
    created_at: string;
  } | null;
  origin_principal: { id: string; name: string; kind: string } | null;
  artifact: { sha256: string; size: number; mime: string; filename: string | null; created_at: string } | null;
  index: { indexed_at: string; indexed_sha256: string; current: boolean } | null;
  work_items: { id: string; task: string; status: string; result_record_id: string | null; created_at: string }[];
}

export interface AuditEvent {
  id: number;
  at: string;
  actor: string;
  actor_name: string;
  action: string;
  target: string | null;
  outcome: string;
  detail?: unknown;
  ip?: string | null;
}

export interface AttentionItem {
  level: 'error' | 'warn' | 'info';
  title: string;
  detail: string;
  href: string;
}

export interface Overview {
  owner: { username: string | null; recovery_codes_left: number };
  records: {
    total: number;
    source: number;
    derived: number;
    needs_review: number;
    stale: number;
    fixtures: number;
    archived: number;
    owner_edited: number;
    held_updates: number;
  };
  by_source: { source: string; count: number; last_ingested_at: string; last_observed_at: string | null }[];
  work: { pending: number; done: number; oldest_pending_at: string | null; overdue: number; accepted_7d: number; rejected_7d: number };
  connections: { active: number; disabled: number; last_used_at: string | null };
  storage: { db_bytes: number; artifacts: number; artifact_bytes: number };
  backups: { configured: boolean; last_at: string | null; last_bytes: number | null; pulled_at: string | null };
  vectors: VectorStatus | null;
  attention: AttentionItem[];
  recent: AuditEvent[];
  fixtures_present: boolean;
}

export interface Project {
  project: string | null;
  records: number;
  sources: number;
  derived: number;
  needs_review: number;
  stale: number;
  fixtures: number;
  latest_at: string;
  earliest_at: string;
  source_names: string[];
  recent: { id: string; title: string; kind: Kind; type: string; origin_kind: string; review_state: ReviewState; at: string }[];
  /** The project's current-state brief, once ChatGPT has written one. */
  brief: { id: string; title: string; updated_at: string } | null;
}

export interface ProjectAlias {
  alias: string;
  canonical: string | null;
  created_at: string;
}

export interface Connection {
  id: string;
  kind: string;
  name: string;
  team: string | null;
  status: 'active' | 'disabled';
  created_at: string;
  active_grants: number;
  clients: { client_name: string; client_id: string; registration: string }[];
  last_used_at: string | null;
  submissions: { accepted: number; rejected: number };
  scopes: string[];
  memories_saved: number;
  /** Your apps: deny rules (JSON) capping what it may read. */
  read_limits?: string | null;
  /** Whether it has read TensorBank's tools since they last changed (a ChatGPT connector needs a Refresh). */
  tools?: { changed_at: string | null; listed_at: string | null; outdated: boolean };
}

export interface WorkItem {
  id: string;
  task: string;
  status: 'pending' | 'done' | 'cancelled';
  is_fixture: 0 | 1;
  result_record_id: string | null;
  result_title: string | null;
  rejected_submissions: number;
  created_at: string;
  completed_at: string | null;
  input_count: number;
}

export interface Submission {
  id: string;
  work_item_id: string;
  principal_id: string;
  principal_name: string;
  outcome: 'accepted' | 'rejected' | 'duplicate';
  errors: string[];
  created_at: string;
}

export interface PlaybookInfo {
  task: string;
  ok: boolean;
  error?: string;
  version?: number;
  title?: string;
  models?: string[];
  effort?: string;
  token_budget?: number;
  max_items?: number;
  sha256?: string;
  instructions?: string;
  /** A version promoted from an evaluation, in place of the file. */
  promoted?: boolean;
  /** Whether it can be evaluated (Evaluations). */
  evaluable?: boolean;
}

export interface SystemInfo {
  version: string;
  schema_version: number;
  public_url: string | null; // TensorSquare fork (docs/fork-ledger.md): null inside a Square without its address
  mcp_resource: string;
  admin: string;
  sqlite: string;
  node: string;
  uptime_sec: number;
  memory_rss: number;
  search: { engine: string; vectors: VectorStatus | null; min_similarity: number };
  backups: BackupStatus & { keep: number; schedule: string };
  checks: { integrity: OpsCheck | null; drill: OpsCheck | null; disk: { free: number; total: number } | null };
}

/** An operations check (the daily integrity check, the monthly restore drill). */
export interface OpsCheck {
  id: number;
  kind: 'integrity' | 'drill';
  started_at: string;
  finished_at: string | null;
  outcome: 'running' | 'ok' | 'error';
  detail: Record<string, unknown> | null;
}

export interface VectorStatus {
  state: 'off' | 'loading' | 'ready' | 'error';
  model: string | null;
  error: string | null;
  records: number;
  chunks: number;
  pending: number;
}

export interface BackupRun {
  id: number;
  started_at: string;
  finished_at: string | null;
  file: string | null;
  bytes: number | null;
  outcome: 'running' | 'ok' | 'error';
  error: string | null;
  pulled_at: string | null;
}

export interface BackupStatus {
  last_ok: { finished_at: string; file: string; bytes: number; pulled_at: string | null } | null;
  last_error: { finished_at: string; error: string } | null;
  last_pulled_at: string | null;
  runs: BackupRun[];
}

export interface AskEvidence {
  id: string;
  title: string;
  type: string;
  kind: Kind;
  project: string | null;
  source: string;
  origin_kind: string;
  review_state: ReviewState;
  lifecycle_state: LifecycleState;
}

export interface AskItem {
  id: string;
  question: string;
  project: string | null;
  status: 'pending' | 'done' | 'cancelled';
  fixture: boolean;
  rejected_submissions: number;
  created_at: string;
  completed_at: string | null;
  evidence: AskEvidence[];
  answer: { id: string; title: string; body_md: string; review_state: ReviewState; stale: 0 | 1; created_at: string; model_reported: string | null; playbook_version: number | null } | null;
  chatgpt_prompt: string;
}

export type RuleField = 'project' | 'tag' | 'source' | 'type' | 'record';

export interface AgentPolicy {
  read: { everything?: boolean; team: boolean; allow: { field: RuleField; value: string }[]; deny: { field: RuleField; value: string }[] };
  write: { project: string; perHour: number; projects?: string[] };
}

export type Platform = 'chatgpt-dot' | 'grok-bot' | 'hermes' | 'other';
export type PolicyPreset = 'personal' | 'outreach' | 'team';

export interface AgentProfile {
  platform: Platform;
  purpose: string | null;
  index_brief: string | null;
  connecting_until: string | null;
  connected_at: string | null;
}

export interface AgentIndexStatus {
  state: 'none' | 'ready' | 'stale' | 'withheld';
  pending_work_id: string | null;
  built_at: string | null;
  inputs: number;
  model: string | null;
}

export interface MemoryImport {
  work_id: string;
  status: 'pending' | 'done' | 'cancelled';
  project: string | null;
  guidance: string | null;
  saved: number;
  created_at: string;
  completed_at: string | null;
}

export interface PolicyPreview {
  readable: number;
  total: number;
  sample: { id: string; title: string }[];
}

export interface Agent {
  id: string;
  name: string;
  team: string | null;
  status: 'active' | 'disabled';
  /** A sub-bot: the primary bot it works under (it uses that bot's connection). */
  parent_id: string | null;
  created_at: string;
  policy: AgentPolicy;
  custom_policy: boolean;
  /** The stored policy's hash, sent back with a save (stale edits are refused). */
  policy_rev: string;
  writes: number;
  searches_7d: number;
  reads_7d: number;
  last_used_at: string | null;
  active_grants: number;
  /** A ChatGPT dot: when it last called TensorBank as itself through the owner's ChatGPT connection. */
  via_chatgpt_at: string | null;
  preview: PolicyPreview;
  profile: AgentProfile | null;
  index: AgentIndexStatus;
}

export interface TodayItem {
  id: string;
  title: string;
  kind: string;
  type: string;
  project: string | null;
  source: string;
  review_state: string;
  change: 'new' | 'updated';
  at: string;
}

export interface CalendarEvent {
  record_id: string;
  title: string;
  start_at: string;
  end_at: string | null;
  all_day: number;
  calendar: string;
}

export interface TodayData {
  since: string;
  events: CalendarEvent[];
  new: { total: number; by_source: { source: string; n: number }[]; items: TodayItem[] };
  results: { total: number; items: TodayItem[] };
  review: { total: number; items: TodayItem[] };
  stale: { total: number; items: TodayItem[] };
  pinned: TodayItem[];
  bots: { id: string; name: string; searches: number; reads: number; saves: number; last_at: string | null }[];
  commitments: { counts: CommitmentCounts; due: Commitment[]; decisions: Commitment[] };
  watches: Watch[];
  briefings: { morning: { id: string; title: string; body_md: string; created_at: string; review_state: string } | null; weekly: { id: string; title: string; created_at: string } | null; pending: boolean };
  attention: Overview['attention'];
  work: Overview['work'];
  owner: Overview['owner'];
}
export interface Commitment {
  id: string;
  kind: 'commitment' | 'decision';
  text: string;
  who: string | null;
  due_date: string | null;
  why: string | null;
  quote: string;
  source_record_id: string;
  result_record_id: string | null;
  project: string | null;
  status: 'open' | 'done' | 'dropped';
  owner_set: 0 | 1;
  created_at: string;
  updated_at: string;
  done_at: string | null;
  source_title: string | null;
  source_type: string | null;
  /** 1: held from the owner's apps until reviewed (a record it cites was released from a hold). */
  held?: number;
}

export interface CommitmentCounts {
  open: number;
  overdue: number;
  due_week: number;
  decisions_week: number;
}
export interface EntitySummary {
  id: string;
  kind: 'person' | 'organization';
  name: string;
  mentions: number;
  last_seen: string | null;
  roles: string | null;
}

export interface EntityDetail {
  id: string;
  kind: 'person' | 'organization';
  name: string;
  note: string | null;
  /** 1: the note is held from the owner's apps until reviewed (restored unmatched, or what it cites was released from a hold). */
  note_held?: number;
  updated_at: string;
  owner_set: 0 | 1;
  aliases: string[];
  mentions: { record_id: string; title: string; type: string; project: string | null; role: string | null; organization: string | null; quote: string; at: string }[];
  projects: { project: string; n: number }[];
  related: { id: string; name: string; kind: 'person' | 'organization'; shared: number }[];
  commitments: Commitment[];
}
export interface Watch {
  id: string;
  question: string;
  project: string | null;
  active: 0 | 1;
  created_at: string;
  checked_at: string | null;
  seen_at: string | null;
  unseen: number;
  /** seq: the order hits were found in; Seen sends the newest one listed, so hits beyond the list stay new. */
  hits: { record_id: string; title: string; type: string; project: string | null; found_at: string; seq: number; seen: boolean }[];
  answer: { id: string; title: string; created_at: string } | null;
  pending_answer: boolean;
}
export interface BriefComparison {
  added: { name: string; text: string }[];
  removed: { name: string; text: string }[];
  changed: { name: string; lines: { op: ' ' | '-' | '+'; line: string }[] | null; before?: string; after?: string }[];
  unchanged: number;
}

export interface BriefStatus {
  newest_input_at: string | null;
  inputs: number;
  up_to_date: boolean;
  written_at: string | null;
  last_work: { status: string; at: string; cancel_reason: string | null } | null;
  accepted_at: string | null;
  pending_record_id: string | null;
  open_contradictions: { id: string; title: string }[];
  bots_read: 'accepted' | 'newest';
}

export interface ProjectHub {
  project: string;
  counts: { records: number; sources: number; derived: number; needs_review: number; earliest_at: string | null; latest_at: string | null };
  brief: { id: string; title: string; body_md: string; updated_at: string; stale: number; revision_id: string | null; accepted: boolean } | null;
  /** A newer brief waiting for the owner (J), compared with the current one. */
  pending_brief: { id: string; title: string; body_md: string; created_at: string; stale: number; revision_id: string | null; comparison: BriefComparison | null } | null;
  brief_status: BriefStatus;
  open: Commitment[];
  decisions: Commitment[];
  people: { id: string; name: string; kind: 'person' | 'organization'; mentions: number; roles: string | null }[];
  watches: Watch[];
  sources: { source: string; n: number }[];
  timeline: { id: string; title: string; kind: string; type: string; source: string; review_state: string; at: string }[];
}