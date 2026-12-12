import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wallTime, zonedDate } from '../src/schedule/cron.js';
import { MIGRATIONS } from '../src/db.js';
import { harness, type Harness } from './helpers.js';

// B21: schedules that wake the owner's agents (schedule/schedules.ts), timed by TensorBank's own rules (schedule/cron.ts).
// After the clock moves on, maintain() takes history to custody first, as the worker does: a run waits for it.

let h: Harness;
let builder: { id: string; key: string };

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  // Quiet hours off unless a test turns them on: the test clock runs at whatever time it is.
  expect((await h.api('PUT', '/api/v1/schedule-settings', { quiet: null })).status).toBe(200);
});

afterEach(async () => {
  await h.close();
});

type View = { id: string; next_at: string | null; rev: number; many: boolean; estimate_per_day: number; enabled: boolean; runs: { state: string }[]; idle: boolean };
const add = async (body: Record<string, unknown>) => (await h.api('POST', '/api/v1/schedules', { agent_id: builder.id, name: 'Triage', prompt: 'Answer what is waiting.', ...body })).body as { schedule?: View; error?: string; message?: string };
const list = async () => ((await h.api('GET', '/api/v1/schedules')).body as { schedules: View[] }).schedules;
const notices = () => h.sq.db.prepare("SELECT text FROM notices WHERE principal_id = ? AND kind = 'schedule.fired'").all(builder.id) as { text: string }[];

describe('B21: schedules', () => {
  it('the timing rules are TensorBank’s own, unchanged', () => {
    const ours = fs.readFileSync(path.resolve(import.meta.dirname, '../src/schedule/cron.ts'), 'utf8');
    const bank = fs.readFileSync(path.resolve(import.meta.dirname, '../../../bank/apps/server/src/cron.ts'), 'utf8');
    expect(ours).toBe(bank);
  });

  it('a run gives the agent a notice with the owner’s words, once; the next is planned', async () => {
    const s = (await add({ rule: { type: 'interval', minutes: 60 } })).schedule!;
    expect(s.next_at).not.toBeNull();
    expect(s.estimate_per_day).toBe(24);
    await h.worker.network();
    expect(notices()).toHaveLength(0);
    h.clock.advance(61 * 60_000);
    await h.worker.maintain();
    expect((await h.worker.network()).errors).toEqual([]);
    await h.worker.network();
    expect(notices().map((n) => n.text)).toEqual(['Scheduled: Triage. Answer what is waiting.']);
    const b = await h.mcp(builder.key);
    expect(((await h.tool(b, 'square_notices')).notices as { kind: string }[]).map((n) => n.kind)).toContain('schedule.fired');
    const [v] = await list();
    expect(v!.runs[0]!.state).toBe('sent');
    expect(Date.parse(v!.next_at!)).toBeGreaterThan(h.clock.now());
    expect(h.sq.journal.list({ limit: 50 }).map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(['schedule.created', 'schedule.fired']));
  });

  it('many runs a day are flagged; credentials and unknown agents are refused', async () => {
    expect((await add({ rule: { type: 'interval', minutes: 15 } })).schedule!.many).toBe(true);
    expect((await add({ prompt: 'use sk-proj-abcdefghijklmnopqrstuvwxyz123456', rule: { type: 'interval', minutes: 60 } })).error).toBe('INVALID_REQUEST');
    expect((await h.api('POST', '/api/v1/schedules', { agent_id: 'prn_00000000000000000000000000', name: 'x', rule: { type: 'interval', minutes: 60 } })).status).toBe(404);
    expect((await add({ rule: { type: 'cron', expr: '61 * * * *' } })).error).toBe('INVALID_REQUEST');
  });

  it('paused, nothing runs; quiet hours hold a run until they end; a skipped catch-up is recorded', async () => {
    const s = (await add({ rule: { type: 'interval', minutes: 60 }, missed: 'skip' })).schedule!;
    await h.api('POST', '/api/v1/pause', { paused: true });
    h.clock.advance(3 * 61 * 60_000);
    await h.worker.maintain();
    await h.worker.network();
    expect(notices()).toHaveLength(0);
    await h.api('POST', '/api/v1/pause', { paused: false });
    await h.worker.network();
    // Several fell due while paused: skipped, as this schedule says.
    expect((await list())[0]!.runs[0]!.state).toBe('missed');
    expect(notices()).toHaveLength(0);
    // Quiet all day: the next one waits.
    await h.api('PUT', '/api/v1/schedule-settings', { quiet: { start: '00:00', end: '23:59' } });
    h.clock.advance(61 * 60_000);
    await h.worker.maintain();
    await h.worker.network();
    expect(notices()).toHaveLength(0);
    expect(s.id).toBeTruthy();
  });

  it('paused and resumed by the owner (by revision), run now, and removed', async () => {
    const s = (await add({ rule: { type: 'daily', at: '06:00' } })).schedule!;
    const paused = (await h.api('PATCH', `/api/v1/schedules/${s.id}`, { expected_rev: s.rev, enabled: false })).body.schedule as View;
    expect(paused.enabled).toBe(false);
    expect(paused.next_at).toBeNull();
    expect((await h.api('PATCH', `/api/v1/schedules/${s.id}`, { expected_rev: s.rev, enabled: true })).status).toBe(409);
    expect((await h.api('POST', `/api/v1/schedules/${s.id}/run`)).body).toEqual({ state: 'sent' });
    expect(notices()).toHaveLength(1);
    expect((await h.api('DELETE', `/api/v1/schedules/${s.id}`)).status).toBe(200);
    expect(await list()).toEqual([]);
  });

  it('a disabled agent’s run is skipped; the time zone is the owner’s', async () => {
    expect((await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'Nowhere/Atlantis' })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'America/New_York' })).body).toEqual({ time_zone: 'America/New_York', quiet: null });
    await add({ rule: { type: 'interval', minutes: 60 } });
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), status: 'disabled' });
    h.clock.advance(61 * 60_000);
    await h.worker.maintain();
    await h.worker.network();
    expect(notices()).toHaveLength(0);
  });

  it('MCP Events offers schedule.fired', async () => {
    const r = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${builder.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/list', params: {} }),
    });
    expect(((await r.json()) as { result: { events: { name: string }[] } }).result.events.map((e) => e.name)).toContain('schedule.fired');
  });
});

describe('QC70: schedules after B21’s review', () => {
  it('QC70-3: a change keeps what it doesn’t name', async () => {
    const s = (await add({ rule: { type: 'interval', minutes: 60 }, runs_per_day: 3, quiet: false, missed: 'skip' })).schedule!;
    const v = (await h.api('PATCH', `/api/v1/schedules/${s.id}`, { expected_rev: s.rev, enabled: false })).body.schedule as View & { prompt: string; runs_per_day: number; quiet: boolean; missed: string };
    expect([v.prompt, v.runs_per_day, v.quiet, v.missed]).toEqual(['Answer what is waiting.', 3, false, 'skip']);
    const renamed = (await h.api('PATCH', `/api/v1/schedules/${s.id}`, { expected_rev: v.rev, name: 'Other' })).body.schedule as View;
    expect(renamed.enabled).toBe(false);
  });

  it('QC70-4: a daily cap holds whatever the list keeps', async () => {
    await add({ rule: { type: 'interval', minutes: 5 }, runs_per_day: 1 });
    for (let i = 0; i < 3; i++) {
      h.clock.advance(6 * 60_000);
      await h.worker.maintain();
      await h.worker.network();
      // The list's history pruned away entirely: the cap is counted apart.
      h.sq.db.prepare('DELETE FROM schedule_runs').run();
    }
    const today = notices().length;
    expect(today).toBeLessThanOrEqual(2);
    expect(today).toBeGreaterThanOrEqual(1);
  });

  it('QC70-6: a cron rule every minute is estimated at once, not walked', async () => {
    // Counted, not timed (H8: a wall-clock bound flaked under load): every step of a walk is a time-zone conversion, and
    // walking a week of a rule that runs every minute would make more than ten thousand of them (today: about 1,800, the
    // next run and the rule's description included).
    const parts = Intl.DateTimeFormat.prototype.formatToParts;
    let conversions = 0;
    Intl.DateTimeFormat.prototype.formatToParts = function (this: Intl.DateTimeFormat, d?: Date | number) {
      conversions++;
      return parts.call(this, d);
    };
    let s: Awaited<ReturnType<typeof add>>['schedule'];
    try {
      s = (await add({ rule: { type: 'cron', expr: '* * * * *' } })).schedule!;
    } finally {
      Intl.DateTimeFormat.prototype.formatToParts = parts;
    }
    expect(s!.estimate_per_day).toBe(1440);
    expect(s!.many).toBe(true);
    expect(conversions).toBeLessThan(5000);
  });

  it('QC70-8: quiet hours are the owner’s, in the owner’s zone, whatever zone a schedule keeps', async () => {
    await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'America/New_York', quiet: { start: '00:00', end: '07:00' } });
    // The clock moved to 03:00 in New York, next day.
    const ny = wallTime(h.clock.now(), 'America/New_York');
    const ahead0 = ((24 - ny.hour + 3) % 24 || 24) * 3_600_000 - ny.minute * 60_000;
    const ahead = ahead0 < 600_000 ? ahead0 + 86_400_000 : ahead0;
    const s = (await add({ rule: { type: 'interval', minutes: 5 }, time_zone: 'UTC' })).schedule!;
    h.clock.advance(ahead);
    await h.worker.maintain();
    await h.worker.network();
    expect(notices()).toHaveLength(0);
    const v = (await list()).find((x) => x.id === s.id)!;
    expect(wallTime(Date.parse(v.next_at!), 'America/New_York').hour).toBe(7);
  });
});

describe('QC71: schedules after QC70', () => {
  it('QC71-2: shortening or emptying quiet hours waits for history; lengthening them doesn’t', async () => {
    expect((await h.api('PUT', '/api/v1/schedule-settings', { quiet: { start: '22:00', end: '07:00' } })).status).toBe(200);
    const spy = vi.spyOn(h.sq, 'assertMayExpand').mockImplementation(() => {
      throw new Error('history is behind');
    });
    try {
      for (const quiet of [{ start: '23:00', end: '06:00' }, { start: '00:00', end: '00:00' }, null]) {
        expect((await h.api('PUT', '/api/v1/schedule-settings', { quiet })).status).not.toBe(200);
        expect(((await h.api('GET', '/api/v1/schedules')).body as { quiet: unknown }).quiet).toEqual({ start: '22:00', end: '07:00' });
      }
      expect((await h.api('PUT', '/api/v1/schedule-settings', { quiet: { start: '21:00', end: '08:00' } })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });

  it('QC71-6: runs given before the daily counts existed count towards today’s cap', async () => {
    const s = (await add({ rule: { type: 'interval', minutes: 60 }, runs_per_day: 1 })).schedule!;
    h.sq.db.prepare("INSERT INTO schedule_runs (id, schedule_id, due_ms, at, state) VALUES ('srn_old', ?, ?, ?, 'sent')").run(s.id, h.clock.now(), new Date(h.clock.now()).toISOString());
    h.sq.db.prepare('DELETE FROM schedule_days').run();
    h.sq.db.exec(MIGRATIONS[44]!);
    const day = zonedDate(h.clock.now(), 'UTC');
    expect((h.sq.db.prepare('SELECT n FROM schedule_days WHERE schedule_id = ? AND day = ?').get(s.id, day) as { n: number }).n).toBe(1);
  });
});
