import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { nextDue, quietUntil, wallTime, zonedToUtc } from '../src/cron.js';
import { BRIEFING_TASK, queueScheduledBriefing } from '../src/briefings.js';
import { applyEdits, docHeadingError } from '../src/docpress.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import type { Poster } from '../src/safefetch.js';
import {
  createSchedule,
  getSchedule,
  listRuns,
  progressRuns,
  pruneRuns,
  retryTick,
  runScheduleNow,
  setBankTimeZone,
  setQuietHours,
  stopRun,
  tick,
  updateSchedule,
} from '../src/scheduler.js';
import { setSetting } from '../src/settings.js';
import { createTrigger, updateTrigger } from '../src/triggers.js';
import { listDeliveries } from '../src/wake.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const Z = (s: string) => Date.parse(s);
const NY = 'America/New_York';

function receiver(statuses: number[]) {
  const calls: { headers: Record<string, string>; body: string }[] = [];
  const poster: Poster = async (_url, init) => {
    calls.push({ headers: init.headers, body: init.body });
    return { status: statuses[Math.min(calls.length - 1, statuses.length - 1)]!, body: '' };
  };
  return { poster, calls };
}

function setup() {
  const { db } = makeDeps();
  const key = randomBytes(32);
  setQuietHours(db, null);
  const worker = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
  const trigger = createTrigger(db, key, { name: 'T3', url: 'https://t3.example.net/hooks/abc123', principal_id: worker.id });
  const work = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const rec = insertRecord(db, { kind: 'source', type: 'note', title: `Plan ${i}`, source: 'manual', bodyMd: `Plan notes number ${i} for the launch.`, originKind: 'owner', reviewState: 'confirmed' });
      return createWorkItem(db, 'summarize', [rec])!;
    });
  const ctx = (poster?: Poster, nowMs?: number) => ({ sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, poster, nowMs });
  const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
  return { db, key, worker, trigger, work, ctx, pb };
}

describe('QC383: runs, wakes and times', () => {
  it('QC383-1: a skipped attempt leaves the open run and its item limit in force', async () => {
    const { db, worker, work, ctx, pb } = setup();
    work(4);
    const a = createSchedule(db, { name: 'A', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' }, items_per_run: 2 });
    const b = createSchedule(db, { name: 'B', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' } });
    await runScheduleNow(db, a.id, ctx());
    expect(nextWork(db, pb, 5, { principal: worker }).items).toHaveLength(2);
    expect(await runScheduleNow(db, b.id, ctx())).toMatchObject({ state: 'skipped' }); // a run is under way
    expect(nextWork(db, pb, 5, { principal: worker })).toMatchObject({ items: [], run_note: expect.stringMatching(/limit of 2/) });
  });

  it('QC383-2: an attempt cut short by a restart is tried again under the same id; a lost first attempt fails the run', async () => {
    const { db, worker, trigger, work, ctx } = setup();
    work(1);
    const s = createSchedule(db, { name: 'W', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id }, jitter_sec: 0 });
    const hook = receiver([202]);
    await runScheduleNow(db, s.id, ctx(hook.poster));
    // As if the service stopped mid-send: the attempt is still "sending", its claim run out.
    const [row] = listDeliveries(db);
    db.prepare("UPDATE wake_deliveries SET outcome = 'sending', lease_until = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), row!.id);
    db.prepare("UPDATE schedule_runs SET state = 'sent', delivered_at = NULL").run();
    await retryTick(db, ctx(hook.poster));
    expect(hook.calls).toHaveLength(2);
    expect(new Set(hook.calls.map((c) => c.headers['x-tensorbank-wake-id'])).size).toBe(1);
    expect(listRuns(db, s.id)[0]!.state).toBe('delivered');
    // A run left at "sent" with no attempt recorded at all (stopped before the first): failed after a while.
    db.prepare("UPDATE schedule_runs SET state = 'sent'").run();
    db.prepare('DELETE FROM wake_deliveries').run();
    progressRuns(db, PLAYBOOKS_DIR, Date.now() + 6 * 60_000);
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'failed', detail: expect.stringMatching(/no attempt was left/) });
  });

  it('QC383-3: a webhook a schedule uses stays with its connection, and is checked again before every call', async () => {
    const { db, worker, trigger, work, ctx } = setup();
    work(1);
    const other = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const s = createSchedule(db, { name: 'W', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id } });
    expect(() => updateTrigger(db, trigger.id, { principal_id: other.id })).toThrow(/wakes through this webhook/);
    const hook = receiver([503, 202]);
    await runScheduleNow(db, s.id, ctx(hook.poster));
    // Moved underneath (not through updateTrigger): the retry is cancelled, not sent to the other's receiver.
    db.prepare('UPDATE work_triggers SET principal_id = ?').run(other.id);
    await retryTick(db, ctx(hook.poster, Date.now() + 61_000));
    expect(hook.calls).toHaveLength(1);
    expect(listDeliveries(db)[0]).toMatchObject({ outcome: 'cancelled', error: expect.stringMatching(/another connection/) });
    expect(listRuns(db, s.id)[0]!.state).toBe('failed');
  });

  it('QC383-4: retries wait while AI work is paused and stop when the connection goes', async () => {
    const { db, worker, trigger, work, ctx } = setup();
    work(1);
    const s = createSchedule(db, { name: 'W', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id } });
    const hook = receiver([503, 202]);
    await runScheduleNow(db, s.id, ctx(hook.poster));
    setSetting(db, 'pause.ai', '1');
    await retryTick(db, ctx(hook.poster, Date.now() + 61_000));
    expect(hook.calls).toHaveLength(1); // held back, nothing used up
    setSetting(db, 'pause.ai', null);
    await retryTick(db, ctx(hook.poster, Date.now() + 61_000 + 301_000));
    expect(hook.calls).toHaveLength(2);
    expect(listRuns(db, s.id)[0]!.state).toBe('delivered');
    // Another wake, then the connection is disabled: its retry is cancelled.
    db.prepare("UPDATE schedule_runs SET state = 'finished'").run();
    const again = receiver([503]);
    await runScheduleNow(db, s.id, ctx(again.poster));
    db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(worker.id);
    await retryTick(db, ctx(again.poster, Date.now() + 61_000));
    expect(again.calls).toHaveLength(1);
    expect(listDeliveries(db).filter((d) => d.outcome === 'cancelled')).toHaveLength(1);
  });

  it('QC383-5: stopping a run while its wake is in flight calls off every later attempt', async () => {
    const { db, worker, trigger, work, ctx } = setup();
    work(1);
    const s = createSchedule(db, { name: 'W', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id } });
    let release!: (status: number) => void;
    let calls = 0;
    const slow: Poster = (_u, _i) => {
      calls++;
      return new Promise((r) => (release = (status) => r({ status, body: '' })));
    };
    const running = runScheduleNow(db, s.id, ctx(slow));
    await new Promise((r) => setTimeout(r, 20));
    stopRun(db, listRuns(db, s.id)[0]!.id);
    release(503);
    await running;
    await retryTick(db, ctx(slow, Date.now() + 61_000));
    expect(calls).toBe(1);
    expect(listDeliveries(db)[0]!.outcome).toBe('cancelled');
    expect(listRuns(db, s.id)[0]!.state).toBe('stopped');
  });

  it('QC383-6 and 7: the daily limit counts the calendar day, and pruning keeps what it counts', async () => {
    const { db, worker, work, ctx } = setup();
    setBankTimeZone(db, NY);
    work(1);
    const s = createSchedule(db, { name: 'P', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' }, runs_per_day: 1, quiet: false, jitter_sec: 0 });
    // A run late yesterday evening in New York doesn't count today.
    const now = Date.now();
    const w = wallTime(now, NY);
    const midnight = zonedToUtc({ year: w.year, month: w.month, day: w.day, hour: 0, minute: 0 }, NY);
    db.prepare("INSERT INTO schedule_runs (id, schedule_id, due_at, at, state) VALUES ('run_y', ?, ?, ?, 'finished')").run(s.id, new Date(midnight - 30 * 60_000).toISOString(), new Date(midnight - 30 * 60_000).toISOString());
    db.prepare('UPDATE schedules SET next_run_at = ?, next_due_at = ? WHERE id = ?').run(new Date(now - 1000).toISOString(), new Date(now - 1000).toISOString(), s.id);
    await tick(db, ctx(undefined, now));
    expect(listRuns(db, s.id)[0]!.state).toBe('waiting');
    // Pruning: runs of the last two days stay, however many.
    for (let i = 0; i < 250; i++) db.prepare("INSERT INTO schedule_runs (id, schedule_id, due_at, at, state) VALUES (?, ?, ?, ?, 'finished')").run(`run_p${i}`, s.id, new Date(now - i * 1000).toISOString(), new Date(now - i * 1000).toISOString());
    pruneRuns(db, now);
    expect((db.prepare('SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = ?').get(s.id) as { n: number }).n).toBeGreaterThan(250);
  });

  it('QC383-8: consecutive briefings meet across a clock change', () => {
    const { db } = makeDeps();
    // Written at 10:30 UTC on 31 October: after that day's 06:00 briefing (10:00 UTC), before the next (11:00 UTC).
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET updated_at = '2026-10-31T10:30:00.000Z' WHERE id = ?").run(rec);
    // 1 November 2026, 06:00 in New York (11:00 UTC, after the change): from 06:00 the day before (10:00 UTC).
    const id = queueScheduledBriefing(db, 'morning', Z('2026-11-01T11:00:00Z'), NY);
    expect(id).toBeTruthy();
    const params = JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(id) as { params: string }).params) as { since: string; until: string };
    expect(params).toMatchObject({ since: '2026-10-31T10:00:00.000Z', until: '2026-11-01T11:00:00.000Z' });
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(id) as { input_record_ids: string }).input_record_ids)).toContain(rec);
    // The next one, missed for a day: from where this one ended.
    db.prepare("UPDATE records SET updated_at = '2026-11-02T08:00:00.000Z' WHERE id = ?").run(rec);
    const late = queueScheduledBriefing(db, 'morning', Z('2026-11-03T11:00:00Z'), NY);
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(late) as { params: string }).params)).toMatchObject({ since: '2026-11-01T11:00:00.000Z' });
    expect((db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE task = ?').get(BRIEFING_TASK) as { n: number }).n).toBe(2);
  });

  it('QC383-9: quiet hours are the bank’s, whatever zone a schedule keeps', async () => {
    const { db, worker, work, ctx } = setup();
    setBankTimeZone(db, NY);
    setQuietHours(db, { start: '22:00', end: '07:00' });
    work(1);
    const s = createSchedule(db, { name: 'P', rule: { type: 'daily', at: '08:00' }, time_zone: 'UTC', principal_id: worker.id, route: { kind: 'pull' }, jitter_sec: 0 });
    // 08:00 UTC is 03:00 in New York: held back to 07:00 there (12:00 UTC).
    const at = Z('2026-11-04T08:00:00Z');
    db.prepare('UPDATE schedules SET next_run_at = ?, next_due_at = ? WHERE id = ?').run(new Date(at).toISOString(), new Date(at).toISOString(), s.id);
    await tick(db, ctx(undefined, at + 1000));
    expect(listRuns(db, s.id)).toHaveLength(0);
    expect(getSchedule(db, s.id)!.next_run_at).toBe('2026-11-04T12:00:00.000Z');
  });

  it('QC383-10 and 11: quiet hours end on a repeated hour; cron takes the earliest instant around a half-hour gap', () => {
    // The second 01:15 on 1 November 2026 in New York (06:15 UTC), quiet until 01:30: the repeated 01:30 (06:30 UTC).
    expect(quietUntil(Z('2026-11-01T06:15:00Z'), NY, { start: '00:00', end: '01:30' })).toBe(Z('2026-11-01T06:30:00Z'));
    // Lord Howe goes from 02:00 to 02:30 on 3 October 2027: 02:15 is skipped (it runs at 02:45), 02:30 comes first.
    const t = nextDue({ type: 'cron', expr: '15,30 2 * * *' }, 'Australia/Lord_Howe', Z('2027-10-02T14:00:00Z'));
    expect(new Date(t!).toLocaleTimeString('en-GB', { timeZone: 'Australia/Lord_Howe', hour: '2-digit', minute: '2-digit' })).toBe('02:30');
  });

  it('QC383-12 to 14: results counted for the run’s own work; no-show from delivery; the summary follows the run', async () => {
    const { db, worker, trigger, work, ctx, pb } = setup();
    const [earlier] = work(2);
    // Work handed out before any run, finished during the run: not this run's.
    const before = nextWork(db, pb, 1, { principal: worker }).items[0]!;
    expect(before.work_id).toBe(earlier);
    const s = createSchedule(db, { name: 'W', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id }, no_show_minutes: 5 });
    // Delivered on a retry six minutes on: not a no-show at once.
    const hook = receiver([503, 202]);
    const t0 = Date.now();
    await runScheduleNow(db, s.id, ctx(hook.poster, t0));
    await retryTick(db, ctx(hook.poster, t0 + 6 * 60_000));
    progressRuns(db, PLAYBOOKS_DIR, Date.now() + 60_000);
    expect(listRuns(db, s.id)[0]!.state).toBe('delivered');
    // The earlier item is finished during the run, without being handed out in it; then the run's own item.
    const submit = (it: typeof before) => submitResult(db, pb, worker, { work_id: it.work_id, playbook_version: pb.version, model: 'm', title: 'Plan', summary_md: `Plan. [${it.records[0]!.record_id}]` });
    expect(submit(before).status).toBe('accepted');
    const mine = nextWork(db, pb, 5, { principal: worker }).items;
    expect(mine).toHaveLength(1);
    expect(submit(mine[0]!).status).toBe('accepted');
    progressRuns(db, PLAYBOOKS_DIR, Date.now() + 31 * 60_000);
    const run = listRuns(db, s.id)[0]!;
    expect(run).toMatchObject({ state: 'finished', detail: expect.stringMatching(/^1 item handed out, 1 result accepted/) });
    expect(getSchedule(db, s.id)!.last_state).toBe('finished');
  });

  it('QC383-15: a heading an edit brings in is held to the limit', () => {
    const doc = '# Guide\n\n## Export\n\nExport writes a zip.\n';
    const plan = applyEdits(doc, [{ action: 'replace', section: 'Export', text: `Export writes a zip.\n\n## ${'H'.repeat(2001)}\n\nMore.`, basis: ['a1b2c3d'] }], { shas: ['a1b2c3d'], numbers: [] });
    expect(plan.errors).toEqual([]);
    expect(docHeadingError(plan.text)).toMatch(/over 2,000 characters/);
    expect(docHeadingError(doc)).toBeNull();
  });

  it('CQ383-2: two Run nows at once: only one claims the run', async () => {
    const { db, worker, work, ctx } = setup();
    work(1);
    const s = createSchedule(db, { name: 'P', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' } });
    const results = await Promise.all([runScheduleNow(db, s.id, ctx()), runScheduleNow(db, s.id, ctx())]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(listRuns(db, s.id)).toHaveLength(1);
    void updateSchedule;
  });
});
