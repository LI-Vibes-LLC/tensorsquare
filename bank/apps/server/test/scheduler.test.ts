import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { nextDue, normalizeRule, parseCron, quietUntil, RuleError, zonedDate, zonedToUtc } from '../src/cron.js';
import { BRIEFING_TASK, queueScheduledBriefing } from '../src/briefings.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { checkOutboundUrl, isBlockedAddress, safePost, SafeFetchError, type Poster } from '../src/safefetch.js';
import {
  bankTimeZone,
  createSchedule,
  ensureSystemSchedules,
  getSchedule,
  listRuns,
  progressRuns,
  registerScheduleKind,
  retryTick,
  pruneRuns,
  releaseRun,
  runScheduleNow,
  setBankTimeZone,
  setQuietHours,
  stopRun,
  tick,
  updateSchedule,
} from '../src/scheduler.js';
import { createTrigger } from '../src/triggers.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { listDeliveries, setWakeDispatcher } from '../src/wake.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const Z = (s: string) => Date.parse(s);
const NY = 'America/New_York';

describe('schedule rules', () => {
  it('parses cron fields, names and steps, and refuses what is wrong', () => {
    const f = parseCron('*/15 9-17 * JAN,MAR mon-fri');
    expect([...f.minutes]).toEqual([0, 15, 30, 45]);
    expect([...f.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...f.months]).toEqual([1, 3]);
    expect([...f.dow]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('0 0 * * 7').dow]).toEqual([0]);
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '5-1 * * * *', '*/0 * * * *', 'x * * * *', '* * 0 * *']) expect(() => parseCron(bad)).toThrow(RuleError);
    expect(() => normalizeRule({ type: 'interval', minutes: 2 })).toThrow(RuleError);
    expect(() => normalizeRule({ type: 'daily', at: '24:00' })).toThrow(RuleError);
    expect(normalizeRule({ type: 'daily', at: '06:00', days: [0, 1, 2, 3, 4, 5, 6] })).toEqual({ type: 'daily', at: '06:00' });
  });

  it('keeps wall-clock times across daylight-saving changes', () => {
    // New York falls back on 1 November 2026: 06:00 is 10:00 UTC the day before, 11:00 UTC from then on.
    expect(nextDue({ type: 'daily', at: '06:00' }, NY, Z('2026-10-31T00:00:00Z'))).toBe(Z('2026-10-31T10:00:00Z'));
    expect(nextDue({ type: 'daily', at: '06:00' }, NY, Z('2026-10-31T12:00:00Z'))).toBe(Z('2026-11-01T11:00:00Z'));
    // 01:30 happens twice that night: the first one (still daylight time).
    expect(zonedToUtc({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY)).toBe(Z('2026-11-01T05:30:00Z'));
    // It springs forward on 14 March 2027: 02:30 doesn't exist, so it runs at 03:30.
    expect(nextDue({ type: 'daily', at: '02:30' }, NY, Z('2027-03-14T05:00:00Z'))).toBe(Z('2027-03-14T07:30:00Z'));
    expect(nextDue({ type: 'daily', at: '02:30' }, NY, Z('2027-03-14T08:00:00Z'))).toBe(Z('2027-03-15T06:30:00Z'));
    expect(zonedDate(Z('2026-11-02T03:00:00Z'), NY)).toBe('2026-11-01');
  });

  it('reads weekdays, either day field, intervals on their beat, and impossible dates', () => {
    // Monday 2 November 2026, weekdays at 09:00 London (GMT in November).
    expect(nextDue({ type: 'daily', at: '09:00', days: [1, 3] }, 'Europe/London', Z('2026-11-02T10:00:00Z'))).toBe(Z('2026-11-04T09:00:00Z'));
    // The 13th or any Friday: Friday 6 November comes first.
    expect(nextDue({ type: 'cron', expr: '0 0 13 * 5' }, 'UTC', Z('2026-11-03T00:00:00Z'))).toBe(Z('2026-11-06T00:00:00Z'));
    expect(nextDue({ type: 'cron', expr: '0 0 31 2 *' }, 'UTC', Z('2026-11-03T00:00:00Z'))).toBeNull();
    // Every 60 minutes from the last run; after a long gap, the next beat after now.
    expect(nextDue({ type: 'interval', minutes: 60 }, 'UTC', Z('2026-11-03T00:10:00Z'), Z('2026-11-03T00:00:00Z'))).toBe(Z('2026-11-03T01:00:00Z'));
    expect(nextDue({ type: 'interval', minutes: 60 }, 'UTC', Z('2026-11-03T05:10:00Z'), Z('2026-11-03T00:00:00Z'))).toBe(Z('2026-11-03T06:00:00Z'));
  });

  it('knows when quiet hours end, over midnight', () => {
    const q = { start: '22:00', end: '07:00' };
    expect(quietUntil(Z('2026-11-03T04:00:00Z'), NY, q)).toBe(Z('2026-11-03T12:00:00Z')); // 23:00 → 07:00 EST
    expect(quietUntil(Z('2026-11-03T15:00:00Z'), NY, q)).toBeNull(); // 10:00
    expect(quietUntil(Z('2026-11-03T15:00:00Z'), NY, null)).toBeNull();
  });
});

describe('outbound requests', () => {
  it('never calls a private, local or tailnet address', async () => {
    for (const a of ['10.1.2.3', '127.0.0.1', '100.64.12.34', '169.254.169.254', '192.168.1.1', '172.20.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd7a:115c:a1e0::1', '::ffff:127.0.0.1', '::ffff:a00:1', 'not-an-ip']) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    // A public address on purpose, never contacted: the check under test must see a globally routable one, in both families and mapped (QC-a1-rc2-25).
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect(isBlockedAddress(a), a).toBe(false);
    for (const u of ['http://example.com/h', 'https://localhost/h', 'https://10.0.0.1/h', 'https://[::1]/h', 'https://box.tail1234.ts.net/h', 'https://u:p@example.com/h']) {
      expect(() => checkOutboundUrl(u), u).toThrow(SafeFetchError);
    }
    // A public name that resolves to a private address when the call is made is refused then.
    await expect(
      safePost('https://hooks.example.com/x', { headers: {}, body: '{}', lookup: (_h, cb) => cb(null, [{ address: '10.0.0.7', family: 4 }]) }),
    ).rejects.toMatchObject({ reason: 'blocked_address' });
  });
});

/** A stand-in receiver: answers each call with the next status (the last one repeats). */
function receiver(statuses: number[]) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const poster: Poster = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { status: statuses[Math.min(calls.length - 1, statuses.length - 1)]!, body: '' };
  };
  return { poster, calls };
}

function setup() {
  const { db } = makeDeps();
  const key = randomBytes(32);
  const worker = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
  const trigger = createTrigger(db, key, { name: 'T3', url: 'https://t3.example.net/hooks/abc123', principal_id: worker.id });
  const work = (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const rec = insertRecord(db, { kind: 'source', type: 'note', title: `Plan ${i}`, source: 'manual', bodyMd: `Plan notes number ${i} for the launch.`, originKind: 'owner', reviewState: 'confirmed' });
      ids.push(createWorkItem(db, 'summarize', [rec])!);
    }
    return ids;
  };
  return { db, key, worker, trigger, work };
}

describe('the scheduler', () => {
  it('makes the built-in schedules once and plans them in the bank time zone', () => {
    const { db } = makeDeps();
    const now = Z('2026-11-03T12:00:00Z');
    const defs = [{ id: 'sys.briefing-morning', kind: 'briefing.morning', name: 'Morning briefing', rule: { type: 'daily' as const, at: '06:00' } }];
    ensureSystemSchedules(db, defs, now);
    ensureSystemSchedules(db, defs, now);
    expect(bankTimeZone(db)).toBe('UTC');
    expect(getSchedule(db, 'sys.briefing-morning')).toMatchObject({ system: true, next_due_at: '2026-11-04T06:00:00.000Z', time_zone: 'UTC' });
    setBankTimeZone(db, NY, now);
    expect(getSchedule(db, 'sys.briefing-morning')).toMatchObject({ next_due_at: '2026-11-04T11:00:00.000Z', time_zone: NY });
    expect(() => setBankTimeZone(db, 'Mars/Olympus')).toThrow();
  });

  it('runs a due job once, even when two checks overlap', async () => {
    const { db, key } = setup();
    let runs = 0;
    registerScheduleKind({
      kind: 'test.slow',
      label: 'Slow',
      run: async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 30));
        return { state: 'finished', detail: 'done' };
      },
    });
    const now = Date.now();
    ensureSystemSchedules(db, [{ id: 'sys.test', kind: 'test.slow', name: 'Slow', rule: { type: 'interval', minutes: 60 }, firstAfterMs: -1000 }], now);
    const ctx = { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: now };
    await Promise.all([tick(db, ctx), tick(db, ctx)]);
    await tick(db, ctx);
    expect(runs).toBe(1);
    const s = getSchedule(db, 'sys.test')!;
    expect(s.last_state).toBe('finished');
    expect(Date.parse(s.next_run_at!)).toBe(now + 3600_000);
    expect(listRuns(db, 'sys.test')).toHaveLength(1);
  });

  it('catches a missed run up once, or skips it, as the schedule says', async () => {
    const { db, key } = setup();
    let runs = 0;
    registerScheduleKind({ kind: 'test.count', label: 'Count', run: () => (runs++, { state: 'finished', detail: 'ok' }) });
    const now = Date.now();
    // Due five hours ago (TensorBank was down): caught up once, not five times.
    ensureSystemSchedules(db, [{ id: 'sys.count', kind: 'test.count', name: 'Count', rule: { type: 'interval', minutes: 60 }, firstAfterMs: -5 * 3600_000 }], now);
    await tick(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: now });
    await tick(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: now + 60_000 });
    expect(runs).toBe(1);
    expect(listRuns(db, 'sys.count')[0]).toMatchObject({ caught_up: true, state: 'finished' });
    // Skipped instead.
    updateSchedule(db, 'sys.count', { missed: 'skip' });
    db.prepare("UPDATE schedules SET next_run_at = ?, next_due_at = ? WHERE id = 'sys.count'").run(new Date(now - 3 * 3600_000).toISOString(), new Date(now - 3 * 3600_000).toISOString());
    await tick(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: now + 120_000 });
    expect(runs).toBe(1);
    expect(listRuns(db, 'sys.count')[0]).toMatchObject({ state: 'skipped', detail: expect.stringMatching(/skips missed runs/) });
    expect(Date.parse(getSchedule(db, 'sys.count')!.next_run_at!)).toBeGreaterThan(now);
  });

  it('wakes a connection through its webhook and follows the run to its end, within its item limit', async () => {
    const { db, key, worker, trigger, work } = setup();
    setQuietHours(db, null);
    const ids = work(3);
    const s = createSchedule(db, { name: 'Morning work', rule: { type: 'daily', at: '06:00' }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id }, items_per_run: 2, jitter_sec: 0 });
    expect(s).toMatchObject({ connection: 'Claude Code', route_qualification: 'contract-tested', only_if_pending: true });
    const hook = receiver([202]);
    const out = await runScheduleNow(db, s.id, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, poster: hook.poster });
    expect(out).toMatchObject({ state: 'delivered' });
    expect(JSON.parse(hook.calls[0]!.body)).toMatchObject({ event: 'tensorbank.wake', connection: 'Claude Code', pending: 3, schedule_id: s.id });
    expect(hook.calls[0]!.body).not.toContain('Plan notes');
    const [run] = listRuns(db, s.id);
    expect(run).toMatchObject({ state: 'delivered', items_cap: 2 });
    // The agent asks for 5: it gets 2 (the run's limit), and the run has started.
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const batch = nextWork(db, pb, 5, { principal: worker });
    expect(batch.items).toHaveLength(2);
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'started', items_handed: 2 });
    const more = nextWork(db, pb, 5, { principal: worker });
    expect(more.items).toHaveLength(0);
    expect(more.run_note).toMatch(/limit of 2 items/);
    for (const it of batch.items) {
      const rec = it.records[0]!.record_id;
      expect(submitResult(db, pb, worker, { work_id: it.work_id, playbook_version: pb.version, model: 'm', title: 'Plan', summary_md: `Plan. [${rec}]` })).toMatchObject({ status: 'accepted' });
    }
    // Quiet for half an hour: finished, with what it came to.
    progressRuns(db, PLAYBOOKS_DIR, Date.now() + 31 * 60_000);
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'finished', detail: expect.stringMatching(/2 items handed out, 2 results accepted/) });
    expect(ids).toHaveLength(3);
    expect(listDeliveries(db)[0]).toMatchObject({ route: 'webhook', outcome: 'delivered', connection: 'Claude Code', reason: 'schedule' });
  });

  it('tries a failed wake again under the same id, and says when it was never delivered', async () => {
    const { db, key, worker, trigger, work } = setup();
    setQuietHours(db, null);
    work(1);
    const s = createSchedule(db, { name: 'Wake', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id }, jitter_sec: 0 });
    const hook = receiver([503, 503, 202]);
    const ctx = (nowMs: number) => ({ sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, poster: hook.poster, nowMs });
    const t0 = Date.now();
    expect(await runScheduleNow(db, s.id, ctx(t0))).toMatchObject({ state: 'sent' });
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'sent', detail: expect.stringMatching(/trying again/) });
    await retryTick(db, ctx(t0 + 61_000));
    await retryTick(db, ctx(t0 + 61_000 + 301_000));
    expect(hook.calls).toHaveLength(3);
    const ids = new Set(hook.calls.map((c) => c.headers['x-tensorbank-wake-id']));
    expect(ids.size).toBe(1);
    expect(listRuns(db, s.id)[0]!.state).toBe('delivered');
    // 410: not tried again; the run failed, never "ran".
    db.prepare("UPDATE schedule_runs SET state = 'finished'").run();
    const gone = receiver([410]);
    expect(await runScheduleNow(db, s.id, { ...ctx(t0), poster: gone.poster })).toMatchObject({ state: 'failed' });
    await retryTick(db, { ...ctx(t0 + 20 * 60_000), poster: gone.poster });
    expect(gone.calls).toHaveLength(1);
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'failed', detail: expect.stringMatching(/not delivered \(HTTP 410\)/) });
  });

  it('pull: nothing is sent; a no-show when the agent never comes, skipped when nothing waits', async () => {
    const { db, key, worker, work } = setup();
    const s = createSchedule(db, { name: 'Pull', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' }, no_show_minutes: 30 });
    const ctx = { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR };
    expect(await runScheduleNow(db, s.id, ctx)).toMatchObject({ state: 'skipped' });
    work(1);
    expect(await runScheduleNow(db, s.id, ctx)).toMatchObject({ state: 'waiting' });
    progressRuns(db, PLAYBOOKS_DIR, Date.now() + 31 * 60_000);
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'no_show' });
  });

  it('stop ends a run under way: its connection gets no more work until released', async () => {
    const { db, key, worker, work } = setup();
    work(2);
    const s = createSchedule(db, { name: 'Pull', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' } });
    await runScheduleNow(db, s.id, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    expect(nextWork(db, pb, 1, { principal: worker }).items).toHaveLength(1);
    const run = listRuns(db, s.id)[0]!;
    expect(stopRun(db, run.id)).toMatchObject({ state: 'stopped', blocking: true });
    expect(nextWork(db, pb, 1, { principal: worker })).toMatchObject({ items: [], run_note: expect.stringMatching(/stopped this run/) });
    expect(() => stopRun(db, run.id)).toThrow(/already ended/);
    releaseRun(db, run.id);
    expect(nextWork(db, pb, 1, { principal: worker }).items).toHaveLength(1);
  });

  it('holds wakes back in quiet hours and keeps to runs a day', async () => {
    const { db, key, worker, work } = setup();
    setBankTimeZone(db, NY);
    work(1);
    const s = createSchedule(db, { name: 'Pull', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' }, runs_per_day: 1, jitter_sec: 0 });
    // 23:30 in New York: held back to 07:00, nothing recorded.
    const late = Z('2026-11-04T04:30:00Z');
    db.prepare('UPDATE schedules SET next_run_at = ?, next_due_at = ? WHERE id = ?').run(new Date(late - 1000).toISOString(), new Date(late - 1000).toISOString(), s.id);
    await tick(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: late });
    expect(listRuns(db, s.id)).toHaveLength(0);
    expect(getSchedule(db, s.id)!.next_run_at).toBe('2026-11-04T12:00:00.000Z');
    // The daily limit: a second due run in the same day is skipped.
    const day = Date.now();
    db.prepare('UPDATE schedules SET quiet = 0, next_run_at = ? WHERE id = ?').run(new Date(day - 1000).toISOString(), s.id);
    await tick(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: day });
    db.prepare("UPDATE schedule_runs SET state = 'finished'").run();
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(new Date(day + 60_000 - 1000).toISOString(), s.id);
    await tick(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, nowMs: day + 60_000 });
    expect(listRuns(db, s.id)[0]).toMatchObject({ state: 'skipped', detail: expect.stringMatching(/limit of 1 run a day/) });
  });

  it('refuses bots, a webhook of another connection, and credentials in names', () => {
    const { db, key, worker, trigger } = setup();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    const other = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    createTrigger(db, key, { name: 'Other', url: 'https://t3.example.net/hooks/other', principal_id: other.id });
    expect(() => createSchedule(db, { name: 'x', rule: { type: 'interval', minutes: 60 }, principal_id: bot.id, route: { kind: 'pull' } })).toThrow(/bots/);
    expect(() => createSchedule(db, { name: 'x', rule: { type: 'interval', minutes: 60 }, principal_id: other.id, route: { kind: 'webhook', ref: trigger.id } })).toThrow(/another connection/);
    expect(() => createSchedule(db, { name: `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`, rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' } })).toThrow(/credentials/);
  });

  it('lets an embedder deliver wakes its own way', async () => {
    const { db, key, worker, trigger, work } = setup();
    work(1);
    const seen: string[] = [];
    setWakeDispatcher({ dispatch: async (_db, wake, target) => (seen.push(`${target.route}:${wake.reason}`), { outcome: 'delivered', status: 'queued', error: null, retry: false }) });
    try {
      const s = createSchedule(db, { name: 'Wake', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'webhook', ref: trigger.id } });
      expect(await runScheduleNow(db, s.id, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR })).toMatchObject({ state: 'delivered' });
      expect(seen).toEqual(['webhook:schedule']);
    } finally {
      setWakeDispatcher(null);
    }
  });

  it('queues the scheduled briefing for the day it fell due in the bank time zone', () => {
    const { db } = makeDeps();
    insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    // Keyed by the day in New York (late evening there is already the next day in UTC: zonedDate, above).
    const due = Date.now();
    const id = queueScheduledBriefing(db, 'morning', due, NY, new Date());
    expect(id).toBeTruthy();
    const params = JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(id) as { params: string }).params) as { key: string };
    expect(params.key).toBe(zonedDate(due, NY));
    expect(queueScheduledBriefing(db, 'morning', due, NY, new Date())).toBeNull();
    expect((db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE task = ?').get(BRIEFING_TASK) as { n: number }).n).toBe(1);
  });
});
