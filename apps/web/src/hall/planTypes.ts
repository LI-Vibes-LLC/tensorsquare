// The Hall's plans as the owner API returns them (apps/square-server/src/hall/shape/*). The document is hall.plan/1.

export type Stop = 1 | 2 | 3 | 4;
export type CheckedBy = 'nobody' | 'owner_after' | 'reviewer' | 'check';
export type LoopStop = 'reviewer_accepts' | 'check_passes' | 'owner_done' | 'round_cap';

export interface PlanNode {
  id: string;
  who: { kind: 'owner' } | { kind: 'agent'; agent_id: string } | { kind: 'role'; role: string };
  x?: number;
  y?: number;
}
export interface PlanEdge {
  id: string;
  from: string;
  to: string;
  kind: 'transfer' | 'consult';
  context: { thread: 'none' | 'summary' | 'all'; projects: string[] };
  autonomy: number;
  checked_by: CheckedBy;
  expected_minutes: number | null;
  daily_cap: number | null;
}
/** What a loop that ends on an automatic check checks: the Square verifies it from its own records (QC-b5-9). */
export type LoopCheck = { kind: 'answered' } | { kind: 'handoff_returned'; node: string };
export interface PlanLoop {
  id: string;
  label: string;
  brief: string;
  members: string[];
  writer: string;
  reviewer: string;
  stop: LoopStop;
  round_cap: number;
  minutes_cap: number;
  daily_cap: number;
  wake: 'run_now' | 'schedule' | 'event';
  wake_at: string | null;
  step_down: boolean;
  /** Which automatic check ends it, when it ends on one (QC-b5-9). */
  check?: LoopCheck | null;
}
export interface PlanDoc {
  schema: 'hall.plan/1';
  name: string;
  notes: string;
  template: string;
  nodes: PlanNode[];
  edges: PlanEdge[];
  loops: PlanLoop[];
  ladders: { node: string }[];
}

export interface PlanSummary {
  id: string;
  name: string;
  template: string;
  template_name: string;
  state: 'draft' | 'active' | 'retired';
  version: number;
  /** Every save moves it on; a save names the one its edits began from (QC-h3-10). */
  rev: number;
  active_version: number | null;
  changed_since_applied: boolean;
  updated_ms: number;
  agents: string[];
  roles_unfilled: number;
  loops: number;
}
export interface TemplateInfo {
  id: string;
  name: string;
  says: string;
  rank: number;
}
export interface RosterAgent {
  id: string;
  name: string;
  vendor: string | null;
  kind: string;
  role: string | null;
  status: string;
  outside: boolean;
}
export interface PlansData {
  plans: PlanSummary[];
  templates: TemplateInfo[];
  from_map: boolean;
  roster: RosterAgent[];
}
export interface PickData {
  recommend: string;
  why: string;
  gives_up: string;
  outgrow: { id: string; name: string; when: string }[];
}
export interface ChangeView {
  kind: string;
  subject: string;
  before: string;
  after: string;
  widens: boolean;
}
export interface PreviewData {
  plan_id: string;
  version: number;
  changes: ChangeView[];
  widens: boolean;
  digest: string;
  warnings: string[];
}
export interface UndoData {
  version: number;
  restored: ChangeView[];
  left: (ChangeView & { why: string })[];
  blocked: string | null;
  widens: boolean;
}
export interface DriftItem {
  kind: 'unplanned_edge' | 'mode_changed' | 'wrong_kind' | 'quiet_edge' | 'outside_project';
  says: string;
  from: string;
  to: string;
  count?: number;
}
export interface RunView {
  id: string;
  thread_id: string;
  title: string | null;
  started_by: 'owner' | 'schedule' | 'event';
  started_ms: number;
  ended_ms: number | null;
  end_reason: string | null;
  verdict: 'good' | 'failed' | null;
  turns_used: number | null;
  turns_allowed: number | null;
  deadline_ms: number | null;
  /** As the run began (QC-h3-2). */
  writer?: { id: string; name: string };
  reviewer?: { id: string; name: string };
}
export interface LoopView {
  id: string;
  label: string;
  writer: { id: string; name: string };
  reviewer: { id: string; name: string };
  members: { id: string; name: string }[];
  stop: LoopStop;
  round_cap: number;
  minutes_cap: number;
  daily_cap: number;
  runs_today: number;
  wake: 'run_now' | 'schedule' | 'event';
  wake_at: string | null;
  next_ms: number | null;
  step_down: boolean;
  state: 'active' | 'paused';
  paused_ms: number | null;
  runs: RunView[];
  runs_next: string | null;
}
export interface LadderData {
  agent: { id: string; name: string };
  plan_id: string;
  rung: number;
  open_limit: number;
  runs: { ref: string; verified: boolean; source: string; at: number }[];
  in_a_row: number;
  offer: { to: number; open_limit: number } | null;
  waiting_for: string | null;
  stepped_down_at: number | null;
  threads: { thread_id: string; title: string; asked: number; last_at: number; verified: boolean | null }[];
}
export interface TodayLine {
  key: string;
  level: 'info' | 'warn';
  title: string;
  detail: string;
  href: string;
}
export interface PlanDetail {
  plan: PlanSummary;
  doc: PlanDoc;
  active_doc: PlanDoc | null;
  versions: { version: number; saved_ms: number; applied_ms: number | null; undone_ms: number | null }[];
  check: { errors: string[]; warnings: string[] };
  preview: PreviewData | null;
  preview_error: string | null;
  undo: UndoData | null;
  drift: DriftItem[];
  drift_unread: boolean;
  loops: LoopView[];
  ladders: LadderData[];
  rung_limits: number[];
  loop_defaults: { round_cap: number; minutes_cap: number; daily_cap: number };
  roster: RosterAgent[];
  live_stops: Record<string, number>;
  today: TodayLine[];
}

export const STOP_WORDS: Record<number, string> = { 1: 'I edit it first', 2: 'I approve it', 3: 'It goes through with secrets removed', 4: 'It goes straight through' };
export const CHECKED_WORDS: Record<CheckedBy, string> = { nobody: 'Nobody', owner_after: 'You, afterwards', reviewer: 'A reviewer who isn’t the writer', check: 'An automatic check' };
export const CAP_BY_CHECK: Record<CheckedBy, Stop> = { nobody: 2, owner_after: 3, reviewer: 4, check: 4 };
export const STOP_WHEN: Record<LoopStop, string> = { reviewer_accepts: 'the reviewer accepts', check_passes: 'an automatic check passes', owner_done: 'you say it is done', round_cap: 'the round cap is reached' };
export const END_WORDS: Record<string, string> = {
  accepted: 'the reviewer accepted',
  check: 'a check passed',
  owner_done: 'you marked it done',
  owner_stopped: 'you stopped it',
  round_cap: 'it reached its round cap',
  time_cap: 'its time ran out',
  plan_changed: 'its plan changed',
};
