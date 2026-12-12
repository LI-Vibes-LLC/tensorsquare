import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { DAY_MS } from '../src/hall/ingest.js';
import { HALL_TABLES } from '../src/hall/schema.js';
import type { FindingRow } from '../src/hall/health/findings.js';
import { applyFindings } from '../src/hall/health/findings.js';
import { cardFor } from '../src/hall/improve/kinds.js';
import { planChanger, registerBench, registerPlanChanger, type PlanTarget } from '../src/hall/improve/seams.js';
import { PLAN_BY_HAND } from '../src/hall/joins.js';
import { makeSuggestions, proposeSuggestion, watchApplied } from '../src/hall/improve/suggestions.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H6 (Improve): each finding gets a card at the strongest layer that can fix it (AC-H33); Apply
// makes exactly the change shown, refuses if anything changed since, asks a fresh confirmation to raise anything, and no
// agent can apply (AC-H34); "did it work" after a week or 10 events, Undo offered on "worse", a lesson to TensorBank
// (AC-H35); Never stops that kind for that subject (AC-H36); the seams to plans, the bench and the analyst; export.

let h: Harness;
afterEach(async () => {
  registerPlanChanger(null);
  registerBench(null);
  await h?.close();
});

const MIN = 60_000;
const HOUR = 3_600_000;
const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
let fid = 0;
function finding(detector: string, subject_kind: string, subject_id: string, evidence: Record<string, unknown>): FindingRow {
  const id = `hfd_${String(++fid).padStart(9, '0')}${'0'.repeat(16)}`;
  return { id, key: `${detector}|${subject_kind}|${subject_id}`, detector, severity: 'watch', subject_kind, subject_id, evidence, first_ms: 0, last_ms: 0, state: 'open', snooze_until_ms: null, state_ms: 0, suggestion_id: null };
}
async function setup() {
  found = [];
  h = await harness({ env: { TS_HALL: 'on' } });
  const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
  const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
  const c = (await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] })).id;
  const sched = (await h.api('POST', '/api/v1/schedules', { agent_id: a, name: 'Morning digest', prompt: 'Summarise the night.', rule: { type: 'daily', at: '07:30' } })).body as { id?: string; schedule?: { id: string } };
  const schedule = sched.schedule?.id ?? sched.id!;
  return { a, b, c, schedule };
}
const names = (id: string) => getPrincipal(h.sq.db, id)?.name ?? 'x';
const suggestions = (state = 'new') => h.sq.db.prepare('SELECT id, kind, layer, subject_id, state FROM hall_suggestions WHERE state = ? ORDER BY created_ms').all(state) as { id: string; kind: string; layer: number; subject_id: string; state: string }[];
const act = (id: string, a: string, opts?: Parameters<Harness['api']>[3]) => h.api('POST', `/api/v1/hall/suggestions/${id}`, { act: a }, opts);

describe('AC-H33: each finding offers a card at the strongest layer that can fix it', () => {
  it('per detector: the kind and layer', async () => {
    const { a, b, c, schedule } = await setup();
    const expect_: [FindingRow, string, number][] = [
      [finding('ping_pong', 'pair', `${a}~${b}`, { a, b, turns: 6 }), 'autonomy', 3],
      [finding('debate', 'pair', `${a}~${c}`, { a, b: c, exchanges: 3 }), 'autonomy', 3],
      [finding('irreversible', 'agent', a, { agent: a, actions: ['message.share_outside'] }), 'deny_rule', 3],
      [finding('bottleneck', 'edge', `${a}>${c}`, { from: a, to: c, items: 12, wait_share: 70, unchanged: 12 }), 'autonomy', 3],
      [finding('idle_routine', 'schedule', schedule, { schedule, agent: a, unread_runs: 3 }), 'schedule_pause', 1],
      [finding('stale_routine', 'schedule', schedule, { schedule, agent: a, why: 'disabled' }), 'schedule_pause', 1],
      [finding('runs_too_often', 'schedule', schedule, { schedule, agent: a, per_day: 30, most_in_a_day: 30, threshold: 24 }), 'schedule_slow', 5],
      [finding('retry_storm', 'agent', c, { agent: c, failures: 6 }), 'wake_route', 5],
      [finding('slow_pickup', 'agent', c, { agent: c, median_ms: 2 * HOUR }), 'wake_route', 5],
      [finding('unproven', 'agent', c, { agent: c, test: 'never' }), 'wake_route', 5],
      [finding('ready_to_graduate', 'schedule', schedule, { schedule, agent: a, runs: 20, ran_share: 100, days_unchanged: 40 }), 'graduate', 2],
      [finding('quiet', 'agent', c, { agent: c, days: 30 }), 'disable_agent', 1],
      [finding('self_grading', 'work', 'wrk_1', { work: 'wrk_1', agent: a }), 'add_reviewer', 4],
      [finding('same_vendor_review', 'work', 'wrk_2', { work: 'wrk_2', writer: a, reviewer: b }), 'add_reviewer', 4],
      [finding('rework', 'work', 'wrk_3', { work: 'wrk_3', agent: a, sent_back: 3 }), 'swap_agent', 6],
      [finding('fan_out', 'agent', a, { agent: a, open: 5 }), 'plan_change', 4],
      [finding('drift', 'edge', `${a}>${b}`, { from: a, to: b, why: 'not_in_plan', hops: 3 }), 'plan_change', 4],
      [finding('anti_job_at_risk', 'anti_job', 'haj_1', { anti_job: 'haj_1', agents: [a] }), 'note', 8],
    ];
    for (const [f, kind, layer] of expect_) {
      const p = cardFor(h.sq, f, names);
      expect([f.detector, p?.kind, p?.layer]).toEqual([f.detector, kind, layer]);
      // The five parts, every time.
      expect(p!.card.saw.length && p!.card.suggest.length && p!.card.why.length && p!.card.measure.words.length, f.detector).toBeTruthy();
      expect(p!.card.changes.length > 0 || !!p!.card.instruction, f.detector).toBe(true);
    }
  });

  it('cards come from open findings, one per kind and subject, linked from the finding', async () => {
    const { a, b } = await setup();
    const f = finding('ping_pong', 'pair', `${a}~${b}`, { a, b, turns: 6 });
    applyFindings(h.sq.db, h.sq.now(), [{ detector: 'ping_pong', severity: 'act', subject_kind: 'pair', subject_id: f.subject_id, evidence: f.evidence }]);
    expect(makeSuggestions(h.sq)).toBe(1);
    expect(makeSuggestions(h.sq)).toBe(0);
    const [s] = suggestions();
    expect(s).toMatchObject({ kind: 'autonomy', layer: 3 });
    expect(h.sq.db.prepare('SELECT suggestion_id FROM hall_findings').get()).toEqual({ suggestion_id: s!.id });
    // Its finding gone before it was used: the card goes too.
    applyFindings(h.sq.db, h.sq.now() + 1, []);
    makeSuggestions(h.sq);
    expect(suggestions('gone')).toHaveLength(1);
  });
});

/** The findings so far in this test (a run reports all that are still there: one left out would count as gone). */
let found: Parameters<typeof applyFindings>[2] = [];
function card(kind: 'ping_pong' | 'bottleneck' | 'irreversible' | 'idle_routine' | 'runs_too_often', subject: string, evidence: Record<string, unknown>) {
  const kinds: Record<string, 'pair' | 'edge' | 'agent' | 'schedule'> = { ping_pong: 'pair', bottleneck: 'edge', irreversible: 'agent', idle_routine: 'schedule', runs_too_often: 'schedule' };
  found = [...found, { detector: kind, severity: 'act', subject_kind: kinds[kind]!, subject_id: subject, evidence }];
  applyFindings(h.sq.db, h.sq.now(), found);
  makeSuggestions(h.sq);
  const kindOf: Record<string, string> = { ping_pong: 'autonomy', bottleneck: 'autonomy', irreversible: 'deny_rule', idle_routine: 'schedule_pause', runs_too_often: 'schedule_slow' };
  return suggestions().find((s) => s.subject_id === subject && s.kind === kindOf[kind])!;
}

describe('AC-H34: Apply makes exactly the change shown; nothing changed since; no agent applies', () => {
  it('a pair held both ways, a deny rule, a routine paused and capped: exactly, and in history', async () => {
    const { a, b, c, schedule } = await setup();
    const rels = () => h.sq.db.prepare('SELECT from_id, to_id, mode FROM relationships ORDER BY from_id, to_id').all();
    const pp = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    // An agent's key: refused outright, nothing changed.
    expect((await fetch(`${h.base}/api/v1/hall/suggestions/${pp.id}`, { method: 'POST', headers: { cookie: h.cookie, authorization: 'Bearer tsk_x', 'content-type': 'application/json' }, body: '{"act":"apply"}' })).status).toBe(403);
    expect((await act(pp.id, 'apply', { csrf: null })).status).toBe(403);
    expect(rels()).toEqual([]);
    expect((await act(pp.id, 'apply')).status).toBe(200);
    expect(rels()).toEqual(
      [
        { from_id: a, to_id: b, mode: 'hold' },
        { from_id: b, to_id: a, mode: 'hold' },
      ].sort((x, y) => x.from_id.localeCompare(y.from_id)),
    );
    expect((await act(pp.id, 'apply')).status).toBe(409);
    // A deny rule.
    const ir = card('irreversible', a, { agent: a, actions: ['message.share_outside'] });
    await act(ir.id, 'apply');
    expect(P(a).rules).toContainEqual({ effect: 'deny', action: 'message.share_outside', target: '*' });
    // A routine paused, and capped (each card checks only its own setting).
    const cap = card('runs_too_often', schedule, { schedule, agent: a, per_day: 30, most_in_a_day: 30, threshold: 24 });
    const idle = card('idle_routine', schedule, { schedule, agent: a, unread_runs: 3 });
    expect((await act(idle.id, 'apply')).status).toBe(200);
    expect(h.sq.db.prepare('SELECT enabled FROM schedules WHERE id = ?').get(schedule)).toEqual({ enabled: 0 });
    expect((await act(cap.id, 'apply')).status).toBe(200);
    expect(h.sq.db.prepare('SELECT runs_per_day FROM schedules WHERE id = ?').get(schedule)).toEqual({ runs_per_day: 24 });
    // A setting changed after the card was made: Apply refused, nothing touched.
    const bt = card('bottleneck', `${a}>${c}`, { from: a, to: c, items: 12, wait_share: 70, unchanged: 12 });
    h.sq.setRelationship(owner(), a, c, 'owner_edits');
    const refused = await act(bt.id, 'apply');
    expect([refused.status, refused.body.error]).toEqual([409, 'CONFLICT']);
    expect(h.sq.relationshipMode(a, c)).toBe('owner_edits');
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types.filter((t) => t === 'hall.suggestion_applied')).toHaveLength(4);
    // No agent tool can apply anything.
    const m = await h.mcp((await h.addAgent({ name: 'Probe', vendor: 'openai', reachability: ['pull'], role: 'assistant' })).key);
    // H3's and H4's agent tools (integration 4) read a contract, a loop's state, or report usage: none applies anything.
    const tools = (await m.listTools()).tools.map((t) => t.name);
    expect(tools.filter((n) => /suggest/i.test(n))).toEqual([]);
    expect(tools.filter((n) => /hall/i.test(n)).sort()).toEqual(['hall_contract', 'hall_loop_accept', 'hall_loop_status', 'hall_report_usage']);
  });

  it('raising autonomy needs a fresh confirmation; lowering doesn’t', async () => {
    const { a, c } = await setup();
    const bt = card('bottleneck', `${a}>${c}`, { from: a, to: c, items: 12, wait_share: 70, unchanged: 12 });
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const stale = await act(bt.id, 'apply');
    expect([stale.status, stale.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect(h.sq.relationshipMode(a, c)).toBeNull();
    h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    expect((await act(bt.id, 'apply')).status).toBe(200);
    expect(h.sq.relationshipMode(a, c)).toBe('auto_redact');
  });
});

describe('AC-H35: did it work; Undo on worse; a lesson to TensorBank', () => {
  const loop = (a: string, b: string, at: number) => {
    const [x, y] = a < b ? [a, b] : [b, a];
    h.sq.db.prepare("INSERT INTO hall_loops (thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended, approx) VALUES (?, ?, ?, ?, ?, 4, 2, 'open', 0)").run(`thr_${at}`, x, y, at, at + MIN);
  };

  it('fewer loops after: better; more: worse, with Undo that restores the pair; a lesson each', async () => {
    const { a, b, c } = await setup();
    const t = h.sq.now();
    for (let i = 1; i <= 7; i++) loop(a, b, t - i * DAY_MS + HOUR);
    for (let i = 1; i <= 2; i++) loop(a, c, t - i * DAY_MS + HOUR);
    const good = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    const bad = card('ping_pong', `${a}~${c}`, { a, b: c, turns: 6 });
    await act(good.id, 'apply');
    await act(bad.id, 'apply');
    for (let i = 0; i < 6; i++) loop(a, c, h.sq.now() + i * HOUR);
    await later(7 * DAY_MS + MIN);
    expect(watchApplied(h.sq)).toBe(2);
    const page = (await h.api('GET', '/api/v1/hall/suggestions?state=applied')).body.suggestions as { id: string; result: string; can_undo: boolean }[];
    expect(page.find((s) => s.id === good.id)).toMatchObject({ result: 'better', can_undo: true });
    expect(page.find((s) => s.id === bad.id)).toMatchObject({ result: 'worse', can_undo: true });
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM bank_outbox WHERE kind = 'hall_lesson'").get()).toEqual({ n: 2 });
    expect(h.sq.relationshipMode(a, c)).toBe('hold');
    // Undo puts back exactly what was there (no mode of its own); one changed since is left alone and said so.
    h.sq.setRelationship(owner(), c, a, 'owner_edits');
    const undone = await act(bad.id, 'undo');
    expect(undone.status).toBe(200);
    expect((undone.body.suggestion as { left_alone: number }).left_alone).toBe(1);
    expect(h.sq.relationshipMode(a, c)).toBeNull();
    expect(h.sq.relationshipMode(c, a)).toBe('owner_edits');
    expect((await act(bad.id, 'undo')).status).toBe(409);
  });

  it('the watch ends after 10 events, before the week is out; no clear change reads as such', async () => {
    const { a, b } = await setup();
    const pp = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    await act(pp.id, 'apply');
    await later(HOUR);
    expect(watchApplied(h.sq)).toBe(0);
    const ins = h.sq.db.prepare(`INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES (?, ?, 'thr_w', ?, 'ask', 'mcp', 1, 'hold', 1, ?, 'delivered', 0, ?)`);
    for (let i = 0; i < 10; i++) ins.run(`msg_w${i}`, i % 2 ? a : b, i % 2 ? b : a, h.sq.now() - MIN, h.sq.now());
    expect(watchApplied(h.sq)).toBe(1);
    expect(h.sq.db.prepare('SELECT state, result FROM hall_suggestions WHERE id = ?').get(pp.id)).toEqual({ state: 'measured', result: 'no_change' });
  });
});

describe('AC-H36: Never stops that kind for that subject; Not now brings it back in 30 days', () => {
  it('never and snooze', async () => {
    const { a, b, c } = await setup();
    const pp = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    expect((await act(pp.id, 'never')).status).toBe(200);
    applyFindings(h.sq.db, h.sq.now() + 1, []);
    makeSuggestions(h.sq);
    applyFindings(h.sq.db, h.sq.now() + 2, [{ detector: 'ping_pong', severity: 'act', subject_kind: 'pair', subject_id: `${a}~${b}`, evidence: { a, b, turns: 9 } }, { detector: 'ping_pong', severity: 'act', subject_kind: 'pair', subject_id: `${a}~${c}`, evidence: { a, b: c, turns: 9 } }]);
    makeSuggestions(h.sq);
    expect(suggestions().map((s) => s.subject_id)).toEqual([`${a}~${c}`]);
    const other = suggestions()[0]!;
    expect((await act(other.id, 'snooze')).status).toBe(200);
    makeSuggestions(h.sq);
    expect(suggestions()).toEqual([]);
    await later(31 * DAY_MS);
    makeSuggestions(h.sq);
    expect(suggestions().map((s) => s.id)).toEqual([other.id]);
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['hall.suggestion_never', 'hall.suggestion_snoozed']));
  });
});

describe('Seams: plans (H3), the bench (H4), the analyst (H7)', () => {
  it('a plan card no plan covers stays for the owner to make in Plans (integration 4: the joined plans and bench are installed), and a registered stand-in still overrides them', async () => {
    const { a } = await setup();
    applyFindings(h.sq.db, h.sq.now(), [{ detector: 'self_grading', severity: 'act', subject_kind: 'work', subject_id: 'wrk_x', evidence: { work: 'wrk_x', agent: a } }]);
    makeSuggestions(h.sq);
    const s = suggestions()[0]!;
    expect((await h.api('GET', '/api/v1/hall/suggestions')).body).toMatchObject({ plans_available: true, bench_available: true });
    // Kept (not stale): it never named a plan. (Its "I've done it" with the installed plans only records it: QC-h8-3, in
    // hall-h8-qc.test.ts; here a stand-in takes the write.)
    expect(PLAN_BY_HAND).toMatch(/Plans/);
    makeSuggestions(h.sq);
    expect(suggestions().map((x) => x.id)).toEqual([s.id]);
    const benchNo = await act(s.id, 'bench');
    expect(benchNo.status).toBe(409);
    expect(benchNo.body.message).toMatch(/can’t be tried there/);
    const writes: PlanTarget[] = [];
    registerPlanChanger({ read: () => null, write: (_sq, _o, t) => void writes.push(t), widens: () => false });
    registerBench({ tryOnBench: () => ({ comparison_id: 'cmp_1' }) });
    expect((await act(s.id, 'bench')).status).toBe(200);
    expect((await act(s.id, 'apply')).status).toBe(200);
    expect(writes).toEqual([{ kind: 'plan', what: 'add_reviewer', ref: { subject: 'wrk_x' } }]);
    // Registering null goes back to the installed default, not to "not in yet".
    registerPlanChanger(null);
    registerBench(null);
    expect(planChanger().widens({ kind: 'plan', what: 'x', ref: {} }, null, null)).toBe(false);
  });

  it('an analyst’s prompt fix: screened, bounded, labelled untested unless tested; Apply rewrites exactly the prompt', async () => {
    const { schedule } = await setup();
    expect(() => proposeSuggestion(h.sq, { kind: 'prompt_fix', schedule_id: schedule, after: 'Use key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', saw: 'Runs are ignored.', suggest: 'Shorter.' })).toThrow(/credential/);
    expect(() => proposeSuggestion(h.sq, { kind: 'prompt_fix', schedule_id: schedule, after: 'x', saw: 'y'.repeat(601), suggest: 'z' })).toThrow();
    expect(() => proposeSuggestion(h.sq, { kind: 'autonomy' as 'note', saw: 'a', suggest: 'b' })).toThrow();
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_suggestions').get()).toEqual({ n: 0 });
    const id = proposeSuggestion(h.sq, { kind: 'prompt_fix', schedule_id: schedule, after: 'Summarise the night in three lines.', saw: 'Its digests run long.', suggest: 'Ask for three lines.' });
    const page = (await h.api('GET', '/api/v1/hall/suggestions')).body.suggestions as { id: string; tested: boolean; layer: number; source: string }[];
    expect(page.find((s) => s.id === id)).toMatchObject({ tested: false, layer: 7, source: 'analyst' });
    expect((await act(id, 'apply')).status).toBe(200);
    expect(h.sq.db.prepare('SELECT prompt FROM schedules WHERE id = ?').get(schedule)).toEqual({ prompt: 'Summarise the night in three lines.' });
    for (const t of ['hall_suggestions', 'hall_suggestion_nevers']) expect(HALL_TABLES as readonly string[]).toContain(t);
  });
});
