// What the owner's API returns. Shared shapes come from @tensorsquare/contracts (types only: nothing of it is
// bundled into the page).
import type { MediationMode, MessageView, PrincipalView, RequestView, ThreadView, VersionView } from '@tensorsquare/contracts';

export type { MediationMode, MessageView, PrincipalView, RequestView, ThreadView, VersionView };

export interface SessionState {
  authenticated: boolean;
  // Signed out: null (the server tells nothing about the Square then, QC33-5).
  owner_exists: boolean | null;
  username: string | null;
  csrf: string | null;
  handle: string | null;
  /** Signed in only: what this Square offers (N2). */
  features?: { google: boolean; hall?: boolean; hall_allowed?: boolean };
}

export interface HeldItem {
  message_id: string;
  thread_id: string;
  thread_title: string;
  sender: { id: string; name: string; vendor: string | null; kind?: string };
  created_at: string;
  kind: 'ask' | 'answer' | 'input' | 'post';
  versions: VersionView[];
  held_for: { id: string; name: string; vendor: string | null; kind?: string; mode: MediationMode; reason: string | null }[];
}

export interface CustodyStatus {
  head_seq: number;
  head_hash: string;
  unsealed: number;
  unshipped: number;
  oldest_unshipped_age_sec: number | null;
  lag_exceeded: boolean;
  custody: { kind: 'dev' | 'witnessed' | 'host' | 'worm'; label: string };
  last_checkpoint_day: string | null;
  pruned_through_seq: number;
  retention_days: number;
  unlogged_controls: number;
  timestamps: { enabled: boolean; last: { id: number; head_seq: number; created_at: string; status: 'pending' | 'anchored'; bitcoin_height: number | null } | null; pending: number };
  witness: { held: number; copied: number; problems: number; at: string } | null;
}

export interface TodayData {
  held: number;
  owner_requests: (RequestView & { question: string })[];
  open_requests: number;
  agents: number;
  threads: number;
  paused: boolean;
  held_items: HeldItem[];
  input_needed: (RequestView & { question: string })[];
  custody: CustodyStatus;
  held_effects: import('./screens/Connections').EffectView[];
  secret_requests: { id: string; label: string; why: string; connection_id: string; connection_name: string; requested_by_name: string; created_at: string }[];
  /** Requests to connect waiting in quarantine (Invites › Requests to connect). */
  connect_requests: number;
  /** Hand-offs handed back that the owner hasn't opened (S6). */
  handoffs_returned?: { message_id: string; goal: string; from: { name: string }; to: { name: string } | null; returned_at: string | null }[];
  /** Agents that say they need the owner (S5): their own claim, fresh. */
  agent_needs_you?: { agent: { id: string; name: string }; state: string; note: string; link: string | null; set_at: string | null }[];
  /** Switch-offs an assistant made with help from the owner's settings (S4), until the owner has seen them. */
  assistant_switch_offs?: { id: string; assistant: { id: string; name: string }; summary: string; created_at: string }[];
  /** Agents made on the app sign-in page in the last week, until the owner says they've seen them (S2). */
  signin_new?: { id: string; name: string; role: string; app: string; at: string }[];
  /** Account recovery (S1): a reset link the operator issued that is still usable, and a reset not yet dismissed. */
  account?: { reset_link: { issued_at: string; expires_at: string } | null; reset_at: string | null };
  /** Public Feeds (S0): versions waiting for the owner's review or blocked by a rule, feeds TensorBank couldn't be read for. */
  feeds?: { waiting: number; blocked: number; errors: number };
  /** TensorHall (H2): its newest weekly health check not opened yet, while the Hall is on. */
  hall?: { report: { id: string; week: string; act: number; watch: number } };
  /** TensorHall's plans (H3): a loop stopped at a cap or paused itself, a trust ladder stepped down, a rung on offer. */
  hall_shape?: { key: string; level: 'info' | 'warn'; title: string; detail: string; href: string }[];
  /** TensorHall's one link (A4): the owner's agents made their first hand-off, and the Hall hasn't been opened since. */
  hall_first_handoff?: boolean;
  worker: WorkerState;
}

export interface WorkerState {
  state: 'running' | 'stopped' | 'erroring' | 'never_started';
  loops: { loop: string; state: 'running' | 'stopped' | 'erroring'; last_run_at: string; last_error: string | null; last_error_at: string | null }[];
}

export interface ActivityEvent {
  seq: number;
  id: string;
  ts: string;
  type: string;
  actor: string;
  chain: string[];
  subject: string | null;
  external: boolean;
  payload: unknown;
  shipped: boolean;
}

export interface VerifyReport {
  ok: boolean;
  checked_events: number;
  checked_segments: number;
  custody_segments: number;
  checkpoints: number;
  unshipped_events: number;
  problems: { kind: string; seq?: number; segment?: string; detail: string }[];
  custody: { kind: 'dev' | 'witnessed' | 'host' | 'worm'; label: string };
  complete: boolean;
  stamps: { checked: number; anchored: number; blocks_checked: number; blocks_unavailable: number };
  verified_at: string;
}

export interface GrantRule {
  effect: 'allow' | 'deny';
  action: string;
  target: string;
}

export interface ActionDef {
  id: string;
  title: string;
  tags: string[];
  humanOnly?: boolean;
  /** Allowed only by a rule naming it, towards anyone (packages/policy actions.ts). */
  explicitOnly?: boolean;
}
