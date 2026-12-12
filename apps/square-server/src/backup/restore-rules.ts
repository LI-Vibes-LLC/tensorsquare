import { randomBytes } from 'node:crypto';
import { TERMINAL_REQUEST_STATES } from '@tensorsquare/contracts';
import type { DB } from '../db.js';
import { getSetting, setSetting } from '../db.js';
import { markReheldForRestore } from '../hall/ingest.js';
import { intakeAfterRestore } from '../intake/intake.js';
import { planAfterRestore } from '../plan/status.js';
import type { Square } from '../square.js';

// What a restore does to each table and each settings key (a3-qc, classes R1, R2, R4): every one has exactly one entry,
// and a test fails the build when a table or key has none (test/restore-silence.property.test.ts). Kinds:
//   keep   records and history, or state that can't act by itself (each with its reason)
//   void   authority the copy holds: deleted or revoked
//   hold   something that would act by itself, set to its own off state; the owner turns each on again
//   call   a module's own restore entry (Track B's intake and plan, kept as one entry each: a3-qc ruling R4)
// Rules write columns only: no module's live pause, stop or notify function (those speak to peers or queue work).

export interface RuleContext {
  sq: Square;
  db: DB;
  at: string; // when this restore began (the same on every rerun)
  now: string;
  nowMs: number;
  bankSnapshotAt: string | null;
}
type Run = (c: RuleContext) => number;
export type Rule = { kind: 'keep'; why: string } | { kind: 'void' | 'hold' | 'call'; why: string; run: Run };

const unusable = () => `restored:${randomBytes(16).toString('hex')}`;
const sql = (q: string, ...params: ((c: RuleContext) => unknown)[]): Run => (c) => c.db.prepare(q).run(...params.map((p) => p(c))).changes;
const now = (c: RuleContext) => c.now;
const nowMs = (c: RuleContext) => c.nowMs;
const keep = (why: string): Rule => ({ kind: 'keep', why });
const voids = (why: string, run: Run): Rule => ({ kind: 'void', why, run });
const hold = (why: string, run: Run): Rule => ({ kind: 'hold', why, run });

/** Tables whose rows act or carry authority, in the order their rules run (order matters where noted). */
/**
 * Each state rule's finished states (a3-qc2, class R2): a rule ends everything NOT IN these, so a state added between is
 * stopped by default. Taken from each table's own CHECK constraint (and contracts' TERMINAL_REQUEST_STATES).
 */
const q = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(', ');
export const END_STATES = {
  requests: TERMINAL_REQUEST_STATES,
  effects: ['done', 'failed', 'unknown', 'rejected', 'canceled'],
  hall_comparisons: ['canceled'],
  hall_runs: ['ended', 'canceled'],
  hall_judgings: ['graded', 'unreadable', 'ended', 'failed'],
  hall_jobs: ['done', 'rejected', 'canceled'],
  hall_experiments: ['done', 'stopped', 'blocked'],
  hall_trials: ['kept', 'discarded', 'skipped', 'dropped'],
} as const;
const END = Object.fromEntries(Object.entries(END_STATES).map(([t, xs]) => [t, q(xs)])) as Record<keyof typeof END_STATES, string>;

export const TABLE_RULES: [string, Rule][] = [
  // Sign-ins and factors (M3-4, QC-ab4-1, QC-a1-rc-31).
  ['sessions', voids('sign-ins of the copy', sql('DELETE FROM sessions'))],
  ['totp_pending', voids('half-made authenticator changes', sql('DELETE FROM totp_pending'))],
  ['webauthn_challenges', voids('passkey ceremonies in progress', sql('DELETE FROM webauthn_challenges'))],
  ['challenges', voids('step-up and enrolment challenges', sql('DELETE FROM challenges'))],
  ['setup_tokens', voids('setup and reset links', sql('UPDATE setup_tokens SET revoked_ms = ? WHERE used_ms IS NULL AND revoked_ms IS NULL', nowMs))],
  ['passkeys', voids('passkeys, some perhaps removed since', sql('DELETE FROM passkeys'))],
  ['recovery_codes', voids('recovery codes, some perhaps spent since', sql('UPDATE recovery_codes SET used_at = ? WHERE used_at IS NULL', now))],
  // Apps, agents and helpers sign in or pair again (QC-a1-24, design-31, rc-32).
  ['oauth_grants', voids('app sign-ins', sql("UPDATE oauth_grants SET revoked_at = ?, revoked_reason = 'restored from a recovery point' WHERE revoked_at IS NULL", now))],
  ['oauth_codes', voids('sign-in codes', sql('UPDATE oauth_codes SET used_at = ? WHERE used_at IS NULL', now))],
  ['oauth_requests', voids('sign-in requests waiting for the owner', sql('DELETE FROM oauth_requests WHERE decided_at IS NULL'))],
  ['agent_keys', voids("agents' keys", sql('UPDATE agent_keys SET revoked_at = ? WHERE revoked_at IS NULL', now))],
  ['helpers', voids("desktop helpers' keys", sql('UPDATE helpers SET revoked_at = ? WHERE revoked_at IS NULL', now))],
  ['helper_runs', voids("helpers' open runs", sql('UPDATE helper_runs SET ended_at = ?, lease_until_ms = 0 WHERE ended_at IS NULL', now))],
  // Invitations and requests to connect (QC-a1-27, design-30, rc-40, a3-25: every poll hash, terminal rows included).
  ['invites', voids('guest invitations', sql('UPDATE invites SET secret_hash = ?, revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', () => unusable(), now))],
  ['road_invites', voids('Road invitations', sql('UPDATE road_invites SET secret_hash = ?, revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', () => unusable(), now))],
  [
    'connect_requests',
    voids(
      'requests to connect: none can be polled again',
      sql(
        "UPDATE connect_requests SET poll_hash = ?, invite_sealed = NULL, state = CASE WHEN state IN ('pending', 'quarantined', 'approved') THEN 'expired' ELSE state END, decided_at = COALESCE(decided_at, ?)",
        () => unusable(),
        now,
      ),
    ),
  ],
  // Roads (class R1): held, a plain write; nothing crosses a held Road either way (roads.ts, routes.ts); leaving the
  // hold is a fresh pairing. What waits to cross, and requests with the other Square's agents, end here unsent.
  ['roads', hold('every Road not closed is held', sql("UPDATE roads SET state = 'held', updated_at = ? WHERE state != 'closed' AND state != 'held'", now))],
  [
    'road_outbox',
    voids('nothing queued is sent from a copy; a message never sent is marked so (rc-10)', (c) => {
      c.db
        .prepare(
          `UPDATE deliveries SET state = 'failed', reason = 'Restored from a recovery point: it may not have crossed the Road (check with the other Square before sending it again).', updated_at = ?
           WHERE state = 'delivered' AND EXISTS (SELECT 1 FROM road_outbox o WHERE o.kind = 'message' AND o.local_message_id = deliveries.message_id AND o.recipient_id = deliveries.recipient_id)`,
        )
        .run(c.now);
      return c.db.prepare('DELETE FROM road_outbox').run().changes;
    }),
  ],
  [
    'requests',
    // Every request not finished (a3-qc2: found by the restore property test, where an ask between two of the Square's
    // own agents expired during the restored copy's week, and the Hall drew suggestions from it). Every agent's key is
    // revoked, so none of them could be answered by the agent that held it: the owner asks again.
    voids('requests not finished end here', (c) =>
      c.db.prepare(`UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE state NOT IN (${END.requests})`).run(c.now, c.nowMs).changes,
    ),
  ],
  // A2A endpoints (QC-a1-rc-37, rc2-2, rc2-3, rc2-50): no push from the copy, no bearer used, no remote task followed.
  [
    'deliveries',
    hold('queued deliveries wait for the owner; one whose request ended above ends with it (rc2-13)', (c) =>
      c.db
        .prepare(
          `UPDATE deliveries SET state = 'failed', reason = 'Restored from a recovery point: its request ended (it may already have reached the agent; ask again if you need to).', updated_at = ?
           WHERE state IN ('queued', 'held') AND EXISTS (SELECT 1 FROM requests q WHERE q.message_id = deliveries.message_id AND q.recipient_id = deliveries.recipient_id AND q.state = 'canceled')`,
        )
        .run(c.now).changes +
      c.db.prepare("UPDATE deliveries SET state = 'held', reason = 'Restored from a recovery point: release it to send it.', updated_at = ? WHERE state = 'queued'").run(c.now).changes,
    ),
  ],
  ['post_tasks', voids('remote tasks followed', sql('DELETE FROM post_tasks'))],
  ['remote_cancellations', voids('cancellations with their sealed bearer', sql('DELETE FROM remote_cancellations'))],
  ['agent_responses', voids('answers not yet admitted', sql('DELETE FROM agent_responses'))],
  ['delivery_credentials', voids('delivery bearers', sql('DELETE FROM delivery_credentials'))],
  [
    'principals',
    hold('push destinations off (reachability without a2a_push)', (c) => {
      let n = 0;
      for (const p of c.db.prepare(`SELECT id, reachability FROM principals WHERE reachability LIKE '%"a2a_push"%'`).all() as { id: string; reachability: string }[]) {
        let reach: string[] = [];
        try {
          reach = (JSON.parse(p.reachability) as unknown[]).filter((x): x is string => typeof x === 'string' && x !== 'a2a_push');
        } catch {
          reach = [];
        }
        n += c.db.prepare('UPDATE principals SET reachability = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(reach.length ? reach : ['pull']), c.now, p.id).changes;
      }
      return n;
    }),
  ],
  ['wake_subscriptions', voids('wake subscriptions (either format)', sql("UPDATE wake_subscriptions SET ended_at = ?, ended_reason = 'restored' WHERE ended_at IS NULL", now))],
  // What recurs or costs (QC-a1-rc-33, rc-34, rc2-44, a3-9).
  ['schedules', hold('schedules off', sql('UPDATE schedules SET enabled = 0, next_ms = NULL, rev = rev + 1, updated_at = ? WHERE enabled = 1', now))],
  ['connections', hold("connections back to 'test it again' (credentials kept sealed)", sql("UPDATE connections SET status = 'setup', updated_at = ? WHERE status = 'connected'", now))],
  ['oauth_states', voids('sign-ins to outside services in progress', sql('DELETE FROM oauth_states'))],
  ['secret_requests', voids('requests for a secret', sql("UPDATE secret_requests SET status = 'canceled', done_at = ? WHERE status = 'pending'", now))],
  // The Hall's work: everything not finished ends here (a3-qc2: NOT IN each table's end states, so a state between,
  // such as a run waiting to be finalized or an experiment at its last step, is stopped by default).
  ['hall_plan_loops', hold('the Hall’s loops paused (scheduled ones would start as the owner)', sql("UPDATE hall_plan_loops SET state = 'paused' WHERE state = 'active'"))],
  ['hall_loop_runs', voids('loop runs still open (their checks and caps would end them with a verdict)', sql(`UPDATE hall_loop_runs SET ended_ms = ?, end_reason = 'owner_stopped' WHERE ended_ms IS NULL`, nowMs))],
  // A comparison's completion is derived from its runs (hall/bench/compare.ts), so only one with a run not finished is
  // ended here, before the runs' own rule ends those (rc2-14: a completed comparison keeps its state and its verdict).
  [
    'hall_comparisons',
    voids('comparisons with a run not finished', sql(`UPDATE hall_comparisons SET state = 'canceled' WHERE state NOT IN (${END.hall_comparisons}) AND EXISTS (SELECT 1 FROM hall_runs r WHERE r.comparison_id = hall_comparisons.id AND r.state NOT IN (${END.hall_runs}))`)),
  ],
  [
    'hall_runs',
    voids('bench runs not finished, and finalization still pending', (c) =>
      c.db.prepare(`UPDATE hall_runs SET state = 'canceled', ended_ms = COALESCE(ended_ms, ?), finalize_pending = 0 WHERE state NOT IN (${END.hall_runs})`).run(c.nowMs).changes +
      c.db.prepare('UPDATE hall_runs SET finalize_pending = 0 WHERE finalize_pending = 1').run().changes,
    ),
  ],
  // The caps of the runs ended above, closed as ending a run closes its cap (hall/shape/loops.ts): found by the restore
  // property test, where the worker settled an open cap during the restored copy's week (a3-qc2).
  ['hall_thread_caps', voids('run caps still open', sql('UPDATE hall_thread_caps SET closed_ms = ? WHERE closed_ms IS NULL', nowMs))],
  ['hall_judgings', voids('judgings not finished', sql(`UPDATE hall_judgings SET state = 'ended', ended_ms = COALESCE(ended_ms, ?) WHERE state NOT IN (${END.hall_judgings})`, nowMs))],
  ['hall_jobs', voids('analyst jobs not finished', sql(`UPDATE hall_jobs SET state = 'canceled' WHERE state NOT IN (${END.hall_jobs})`))],
  ['hall_experiments', hold('experiments not finished', sql(`UPDATE hall_experiments SET state = 'stopped' WHERE state NOT IN (${END.hall_experiments})`))],
  ['hall_trials', voids('trials not finished', sql(`UPDATE hall_trials SET state = 'dropped' WHERE state NOT IN (${END.hall_trials})`))],
  // Changes waiting for a decision (QC-b3-3: the held-again rows first), and what runs.
  [
    'effects',
    voids('held and executing changes', (c) => {
      markReheldForRestore(c.db);
      // Held: never ran, so canceled ("propose it again"). Executing: may have run at the other end, so `unknown`, this
      // code's own word for it, never an invitation to run it again (rc2-11).
      return (
        c.db.prepare("UPDATE effects SET status = 'unknown', note = 'Restored from a copy while it was running: it may have happened; check before proposing it again.', updated_at = ? WHERE status = 'executing'").run(c.now).changes +
        c.db.prepare(`UPDATE effects SET status = 'canceled', note = 'Restored from a copy: propose it again if it is still wanted (an approval given after the copy was made is not in it).', updated_at = ? WHERE status NOT IN (${END.effects})`).run(c.now).changes
      );
    }),
  ],
  ['change_cards', voids('cards waiting for confirmation', sql("UPDATE change_cards SET status = 'expired', decided_at = ? WHERE status = 'open'", now))],
  ['workbench_sessions', voids('workbench sessions', sql("UPDATE workbench_sessions SET state = 'closed', updated_at = ? WHERE state = 'open'", now))],
  ['feeds', hold('feeds paused: nothing public until the owner says so (M3-14)', sql("UPDATE feeds SET state = 'paused', updated_at = ? WHERE state = 'live'", now))],
  // The pair's one cross-reference that can disagree (QC2-12).
  [
    'bank_outbox',
    hold('history summaries the Bank’s half lacks are queued again', (c) =>
      c.bankSnapshotAt ? c.db.prepare('UPDATE bank_outbox SET delivered_at = NULL, bank_ref = NULL WHERE delivered_at IS NOT NULL AND delivered_at >= ?').run(c.bankSnapshotAt.replace('Z', '')).changes : 0,
    ),
  ],
  // Track B's modules: their own restore entries (ruling R4: one entry each, inside this transaction).
  ['intakes', { kind: 'call', why: 'B’s intake: keys voided, live submissions held until the owner confirms, readers suspended', run: (c) => Object.values(intakeAfterRestore(c.sq, c.at)).reduce((a, b) => a + b, 0) }],
  ['plan_attempts', { kind: 'call', why: 'B’s plan: attempts, calls in flight and locks of the copy’s session ended', run: (c) => (planAfterRestore(c.sq, c.at), 1) }],
];

/** Tables kept as they are, by reason (records, history, and state that can't act by itself). */
export const KEPT_TABLES: Record<string, string[]> = {
  'records and history': [
    'messages', 'message_versions', 'threads', 'thread_participants', 'workspaces', 'memberships', 'relationships', 'artifacts', 'artifact_versions', 'artifact_reads',
    'work_items', 'work_criteria', 'work_results', 'work_reviews', 'proposals', 'notices', 'guest_profiles', 'presence_hits', 'monitor_results', 'directory_impressions',
    'feed_entries', 'feed_records', 'message_handoffs', 'handoff_opens', 'assistant_changes', 'agent_change_undos', 'workbench_events', 'restore_absent_artifacts', 'schedule_runs',
    'schedule_days', 'connection_usage', 'meta', 'schema_migrations', 'settings', 'worker_loops', 'agent_status', 'login_failures', 'event_cancels', 'wake_events', 'wake_marks', 'wake_seen',
  ],
  'definitions and identities (their authority is voided above: keys, grants, reachability)': ['owner', 'vault_secrets', 'oauth_clients', 'road_agents', 'road_links', 'road_nonces', 'road_inbox'],
  'dead with their grant (a token checks its grant, which is revoked)': ['oauth_tokens'],
  'covered by the entry named': ['intake_submissions', 'plan_calls', 'plan_lock'],
  "the Hall's records and rollups (its work is held above; these only describe it)": [
    'hall_ab_pairs', 'hall_agent_billing', 'hall_agent_days', 'hall_agent_notes', 'hall_anti_jobs', 'hall_bank_days', 'hall_bench_members', 'hall_bench_threads', 'hall_budget_days',
    'hall_budget_entries', 'hall_budget_holds', 'hall_day_build', 'hall_day_live', 'hall_dirty_days', 'hall_dirty_threads', 'hall_edge_caps', 'hall_edge_days_a', 'hall_edge_days_b',
    'hall_edge_hist_a', 'hall_edge_hist_b', 'hall_effect_held', 'hall_failures', 'hall_findings', 'hall_grades', 'hall_helper_days', 'hall_hops', 'hall_ladder_runs', 'hall_ladders',
    'hall_layout', 'hall_loop_live', 'hall_loop_state', 'hall_loops_a', 'hall_loops_b', 'hall_managed_rules', 'hall_marks', 'hall_owner_time', 'hall_plan_versions',
    'hall_plans', 'hall_rate_signals', 'hall_refusals', 'hall_reports', 'hall_rule_needs', 'hall_run_effects', 'hall_schedule_runs', 'hall_seen', 'hall_stops', 'hall_suggestion_drafts',
    'hall_suggestion_nevers', 'hall_suggestions', 'hall_task_sets', 'hall_tasks', 'hall_thread_marks', 'hall_usage_reports', 'hall_wake_fails', 'hall_wake_tries',
  ],
};

/** Settings keys (exact, or a prefix ending in ':' or '*'), in the order their rules run. */
export const SETTING_RULES: [string, Rule][] = [
  ['paused', hold('the Square paused (M2-5)', (c) => (setSetting(c.db, 'paused', '1'), 1))],
  [
    'presence',
    hold('Presence in Stealth, its profile kept (QC-ab4-2, QC48-1)', (c) => {
      const raw = getSetting(c.db, 'presence');
      if (raw === null) return 0;
      let p: Record<string, unknown>;
      try {
        const v = JSON.parse(raw) as unknown;
        p = v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
      } catch {
        p = {};
      }
      setSetting(c.db, 'presence', JSON.stringify({ ...p, mode: 'stealth', until: null }));
      return 1;
    }),
  ],
  ['commons_state', voids("the directory's place (QC48-3)", sql("DELETE FROM settings WHERE k IN ('commons_state', 'commons_impressions_at', 'commons_op', 'commons_op_at')"))],
  ['commons_impressions_at', keep('covered by commons_state')],
  ['commons_op', keep('covered by commons_state')],
  ['commons_op_at', keep('covered by commons_state')],
  ['hall_dollar_budget', voids('the dollar budget: nothing that costs dollars runs until the owner sets one', sql("DELETE FROM settings WHERE k = 'hall_dollar_budget'"))],
  [
    'answer_monitor',
    hold('the answer monitor off (it asks paid models on a timer)', (c) => {
      const raw = getSetting(c.db, 'answer_monitor');
      if (raw === null) return 0;
      try {
        const v = JSON.parse(raw) as Record<string, unknown>;
        if (v.enabled !== true) return 0;
        setSetting(c.db, 'answer_monitor', JSON.stringify({ ...v, enabled: false }));
        return 1;
      } catch {
        return 0;
      }
    }),
  ],
  ['answer_monitor_lease', voids("the monitor's lease", sql("DELETE FROM settings WHERE k = 'answer_monitor_lease'"))],
  ['plan.background', hold('the plan’s background use off (a3-10)', sql("UPDATE settings SET v = '0' WHERE k = 'plan.background' AND v = '1'"))],
  [
    'owner_signin_held',
    hold("the owner's sign-in held until the operator's reset link sets new factors (QC-a1-26)", (c) => {
      if (!c.db.prepare('SELECT 1 FROM owner WHERE id = 1').get()) return 0;
      setSetting(c.db, 'owner_signin_held', c.at);
      return 1;
    }),
  ],
  // The Bank is told the restored Square is paused on the worker's next pass, not when the copy's lease would lapse.
  ['bank_pause_sent_ms', voids('the Bank’s pause sent again at once (B18)', sql("DELETE FROM settings WHERE k = 'bank_pause_sent_ms'"))],
  ['restore_voided_at', keep('the restore marker itself')],
];

/** Settings keys kept, by reason. A prefix ends in ':' or '*'. */
export const KEPT_SETTINGS: Record<string, string[]> = {
  'counters, cursors and records': [
    'answer_monitor_last', 'answer_monitor_rev', 'impressions_owned', 'roster_revision', 'road_roster:', 'road_roster_epoch', 'witness_last', 'reviewed_backfill', 'unlogged_controls',
    'getting_started_dismissed', 'schedule_time_zone', 'connect.settings', 'restore_receipt', 'reset_notice',
    'account_reset_at', 'signin_new', 'qualification:', 'schedule_time_zone_rev', 'bank_pause_rev', 'bank_pause_sent',
  ],
  'owner preferences that grant nothing by themselves': ['agent_oauth', 'schedule_quiet', 'ui_nav'],
  'the Bank’s Google link (worked out again from the connections on every pass)': ['bank_google_link', 'bank_google_rev'],
  'B’s modules (covered by their entries)': ['plan.*', 'intake_restored_at', 'intake_restore_receipt'],
  'feed dispatch (feeds are paused above; its credentials stay sealed)': ['feed_dispatch*'],
  'the Hall (its work is held above)': ['hall', 'hall_*'],
  'this restore’s own records': ['recovery_key_downloaded_at'],
};

/** Every rule's entry for a settings key, or null: exact first, then the longest prefix. */
export function settingRule(key: string): Rule | null {
  const exact = SETTING_RULES.find(([k]) => k === key);
  if (exact) return exact[1];
  for (const [why, keys] of Object.entries(KEPT_SETTINGS)) {
    for (const k of keys) {
      if (k === key) return keep(why);
      if ((k.endsWith(':') || k.endsWith('*')) && key.startsWith(k.replace(/\*$/, ''))) return keep(why);
    }
  }
  return null;
}

/** Every table's rule, or null. */
export function tableRule(table: string): Rule | null {
  const r = TABLE_RULES.find(([t]) => t === table);
  if (r) return r[1];
  for (const [why, tables] of Object.entries(KEPT_TABLES)) if (tables.includes(table)) return keep(why);
  return null;
}
