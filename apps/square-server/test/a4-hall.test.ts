import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { runHallIngest } from '../src/hall/ingest.js';
import { HALL_OPENED, hallFirstHandoff } from '../src/hall/first.js';
import { settingRule } from '../src/backup/restore-rules.js';
import { getSetting } from '../src/db.js';
import { sendHandoff } from '../src/handoffs.js';
import { applyFindings } from '../src/hall/health/findings.js';
import { runWeekly, weekDue, weekSpan } from '../src/hall/health/weekly.js';
import { ownerZone } from '../src/hall/budget.js';
import { harness, type Harness } from './helpers.js';

// A4 (plan: "the Hall: an honest empty state, and one link after the first hand-off"): Today's one line to the Hall,
// from the first hand-off between the owner's agents until the owner opens the Hall's Overview.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const today = async () => (await h.api('GET', '/api/v1/today')).body as { hall_first_handoff?: boolean };

async function pair() {
  const a = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  return { a, b };
}

describe('the Hall’s one link after the first hand-off', () => {
  it('absent before any hand-off; there once one is recorded; gone for good once the Overview is opened', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    // a4-15: the empty Overview (two agents, nothing between them) doesn't count as opened: it says Today will link here.
    expect((await h.api('GET', '/api/v1/hall/overview')).status).toBe(200);
    expect(getSetting(h.sq.db, HALL_OPENED)).toBe(null);
    // A question between them is traffic, but not a hand-off.
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Which plan did we pick?' });
    runHallIngest(h.sq);
    expect((await today()).hall_first_handoff).toBe(false);
    sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'Carry on with the decision we saved' });
    expect((await today()).hall_first_handoff, 'not until the Hall has recorded it').toBe(false);
    runHallIngest(h.sq);
    expect((await today()).hall_first_handoff).toBe(true);
    // Reading Today doesn't end it; opening the Overview does, once.
    expect((await today()).hall_first_handoff).toBe(true);
    const ov = await h.api('GET', '/api/v1/hall/overview');
    expect(ov.status).toBe(200);
    // a4-16: what is held for the owner now (across vendors, the question and the hand-off), for the week's sentence.
    expect((ov.body as { held_now: number }).held_now).toBe(2);
    const opened = getSetting(h.sq.db, HALL_OPENED);
    expect(opened).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect((await today()).hall_first_handoff).toBe(false);
    sendHandoff(h.sq, P(b.id), { to: a.id, goal: 'Back to you' });
    runHallIngest(h.sq);
    expect((await today()).hall_first_handoff).toBe(false);
    await h.api('GET', '/api/v1/hall/overview');
    expect(getSetting(h.sq.db, HALL_OPENED), 'written once').toBe(opened);
    // Kept by a restore, as the Hall's other settings are (restore-rules: hall_*).
    expect(settingRule(HALL_OPENED)).not.toBe(null);
  });

  it('never while the Hall is off, never for a bench thread’s traffic, never to the owner', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    // a4-14: a hand-off to the owner is not two agents working together.
    sendHandoff(h.sq, P(a.id), { to: h.sq.ownerId(), goal: 'Over to you' });
    runHallIngest(h.sq);
    expect(hallFirstHandoff(h.sq)).toBe(false);
    // a4-13: a hand-off in a bench thread (a test run's or a judging's, as the bench records its threads) is not either.
    const ho = sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'A hand-off' });
    runHallIngest(h.sq);
    const thread = (h.sq.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(ho.message_id) as { thread_id: string }).thread_id;
    h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES (?, 'run', 'hrn_test', 0, 15, 0)").run(thread);
    expect(hallFirstHandoff(h.sq)).toBe(false);
    h.sq.db.prepare('DELETE FROM hall_bench_threads WHERE thread_id = ?').run(thread);
    expect(hallFirstHandoff(h.sq)).toBe(true);
    // The owner switches the Hall off: nothing of it on Today.
    h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('hall', 'off', '2026-01-01T00:00:00Z') ON CONFLICT(k) DO UPDATE SET v = 'off'").run();
    expect(hallFirstHandoff(h.sq)).toBe(false);
    expect((await today()).hall_first_handoff).toBe(false);
  });

  it('a4-12: on a new Square, the worker’s own pass makes no report for the week before the first hand-off, so the line shows', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'Carry on with the decision we saved' });
    await h.worker.hall();
    await h.worker.hall();
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_reports').get() as { n: number }).n).toBe(0);
    expect((await today()).hall_first_handoff).toBe(true);
  });

  it('a4-rc-4, rc-5, rc-7: a week is reported for activity wholly inside it, closed findings and stopped sends included; its words say what was decided', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await pair();
    const tz = ownerZone(h.sq.db);
    const week = weekDue(h.sq.now(), tz);
    const { from, to } = weekSpan(week, tz);
    const DAYMS = 86_400_000;
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const reset = () => {
      for (const t of ['hall_reports', 'hall_agent_days', 'hall_findings', 'hall_stops', 'bank_outbox']) h.sq.db.prepare(`DELETE FROM ${t}`).run();
    };
    const reported = () => {
      const id = runWeekly(h.sq);
      return id !== null;
    };
    // The UTC day the week ends in runs past its deadline: not wholly inside, so not this week's activity.
    reset();
    h.sq.db.prepare('INSERT INTO hall_agent_days (day, agent_id, schedule_runs) VALUES (?, ?, 1)').run(iso(to - 1), a.id);
    if (to % DAYMS !== 0) expect(reported(), 'a day straddling the deadline').toBe(false);
    // A whole day inside it is.
    reset();
    h.sq.db.prepare('INSERT INTO hall_agent_days (day, agent_id, schedule_runs) VALUES (?, ?, 1)').run(iso(Math.floor(to / DAYMS) * DAYMS - DAYMS), a.id);
    expect(reported(), 'a whole day inside the week').toBe(true);
    // A finding opened before the week and closed inside it.
    reset();
    applyFindings(h.sq.db, from - 3 * DAYMS, [{ detector: 'unproven', severity: 'watch', subject_kind: 'agent', subject_id: a.id, evidence: { agent: a.id } }]);
    h.sq.db.prepare("UPDATE hall_findings SET state = 'fixed', state_ms = ?").run(from + 3_600_000);
    expect(reported(), 'a finding closed inside the week').toBe(true);
    // a4-rc2-10: dismissed counts as closed too, as it counts as activity.
    reset();
    applyFindings(h.sq.db, from - 3 * DAYMS, [{ detector: 'unproven', severity: 'watch', subject_kind: 'agent', subject_id: a.id, evidence: { agent: a.id } }]);
    h.sq.db.prepare("UPDATE hall_findings SET state = 'dismissed', state_ms = ?").run(from + 3_600_000);
    expect(reported(), 'a finding dismissed inside the week').toBe(true);
    expect(JSON.parse((h.sq.db.prepare('SELECT data FROM hall_reports').get() as { data: string }).data).findings.closed_n).toBe(1);
    // A send the Square's own limits stopped inside it.
    reset();
    h.sq.db.prepare("INSERT INTO hall_stops (sender_id, thread_id, reason, at_ms) VALUES (?, NULL, 'rate', ?)").run(a.id, from + 3_600_000);
    expect(reported(), 'a stopped send inside the week').toBe(true);
    // The saved report's words: what was decided, never that nothing waited (a4-rc-7).
    const body = (h.sq.db.prepare('SELECT body FROM hall_reports').get() as { body: string }).body;
    expect(body).toContain('You decided nothing this week that had waited for you.');
    expect(body).not.toContain('Nothing waited');
  });

  it('with no TS_HALL (the systemd default): never', async () => {
    h = await harness({});
    const { a, b } = await pair();
    sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'A hand-off' });
    runHallIngest(h.sq);
    expect((await today()).hall_first_handoff).toBe(false);
  });
});
