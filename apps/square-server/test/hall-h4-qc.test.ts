import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { budgetMeter, holdVendor } from '../src/hall/budget.js';
import { withdrawBenchThread } from '../src/hall/bench/close.js';
import { JUDGE_BYTES, judgeQuestion } from '../src/hall/bench/judge.js';
import { RUN_PREFACE, runBenchPass } from '../src/hall/bench/runs.js';
import { benchReleaseGuard, benchWriteGuard } from '../src/hall/bench/sendcheck.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC round h4 (TensorHall H4): each server finding's regression test, written to fail on the H4 code. QC-h4-15 is the
// failure list's paging on screen (Bench.tsx), covered by the screens' e2e.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
async function toWindow() {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0, 0);
  if (t <= now) t += 86_400_000;
  await later(t - now);
}
const pass = async () => {
  await h.worker.maintain();
  return runBenchPass(h.sq);
};
async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
  return { a, b, c };
}
async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'A job', instruction: 'Do the job.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
async function queue(ids: string[], times = 1): Promise<string[]> {
  const r = await h.api('POST', '/api/v1/hall/runs', { task_ids: ids, times });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.queued as string[];
}
type Run = { id: string; state: string; end_reason: string | null; thread_id: string | null; request_id: string | null; ask_message_id: string | null; budget_entry_id: string | null; verdict: string | null };
const run = (id: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as Run;
const code = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return isSquareError(e) ? e.code : 'other';
  }
};

describe('QC-h4-1, QC-h4-2: an agent in a test run changes nothing others can read', () => {
  it('no work item is made or changed during a run (nor a TensorBank save), and both work again after its containment', async () => {
    const { a, b } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    expect(run(rid!).state).toBe('running');
    const m = await h.mcp(a.key);
    const made = await h.tool(m, 'square_work_create', { title: 'Leak', goal: 'Read this outside the run', criteria: ['x'], assignee_id: b.id });
    expect(made.error).toBe('FORBIDDEN');
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM work_items').get()).toEqual({ n: 0 });
    // Reads stay open.
    expect((await h.tool(m, 'square_work_list', {})).error).toBeUndefined();
    // TensorBank: the gateway's write check (mcp/server.ts) refuses every save while the agent is in bench work.
    expect(code(() => benchWriteGuard(h.sq.db, a.id, h.sq.now(), 'bank'))).toBe('FORBIDDEN');
    expect(code(() => benchWriteGuard(h.sq.db, b.id, h.sq.now(), 'bank'))).toBeNull();
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Done' });
    await pass();
    expect(code(() => benchWriteGuard(h.sq.db, a.id, h.sq.now(), 'work'))).toBe('FORBIDDEN');
    await later(31 * 60_000);
    expect(code(() => benchWriteGuard(h.sq.db, a.id, h.sq.now(), 'work'))).toBeNull();
  });
});

describe('QC-h4-3: the deadline is checked in the send itself', () => {
  it('an agent’s answer after 20 minutes is refused before any worker pass, and the run is cut off', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    h.sq.inbox(P(a.id), { claim: true });
    await later(20 * 60_000 + 1000);
    const late = (() => {
      try {
        h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Late answer' });
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(late).toMatch(/used its time/);
    await pass();
    expect(run(rid!)).toMatchObject({ state: 'ended', end_reason: 'cut_off_time' });
  });
});

describe('QC-h4-4: ending bench work leaves nothing executable', () => {
  it('a question to another member still waiting is cancelled and its copy withdrawn when the run ends', async () => {
    const { a, b } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id, others: [b.id] })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    h.sq.inbox(P(a.id), { claim: true });
    const child = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: r.thread_id!, to: [b.id], text: 'Please check this' });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: r.request_id!, text: 'Done' });
    await pass();
    expect(run(rid!).end_reason).toBe('answered');
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(child.requests[0]!.id) as { state: string }).state).toBe('canceled');
    expect(['rejected']).toContain((h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(child.message_id, b.id) as { state: string }).state);
    // And the member that was asked stays contained a while (it may have started on it).
    expect(code(() => benchWriteGuard(h.sq.db, b.id, h.sq.now(), 'work'))).toBe('FORBIDDEN');
  });

  it('turning the Hall off cancels an asked judge’s question too', async () => {
    const { a, b } = await setup();
    await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b.id });
    const [rid] = await queue([await task({ entry_id: a.id, checks: [] })]);
    await toWindow();
    await pass();
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Done' });
    await pass();
    const j = h.sq.db.prepare('SELECT state, request_id FROM hall_judgings').get() as { state: string; request_id: string };
    expect(j.state).toBe('asked');
    h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall', 'off', 'x')").run();
    await pass();
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(j.request_id) as { state: string }).state).toBe('canceled');
  });
});

describe('QC-h4-5: stopping bench work never waits for history', () => {
  it('with history failing, the owner still stops a running run, cancels a queued one and archives a task; the gap shows', async () => {
    const { a, b } = await setup();
    const t1 = await task({ entry_id: a.id });
    const t2 = await task({ entry_id: b.id, title: 'Another' });
    const [r1] = await queue([t1]);
    const [r2] = await queue([t2]);
    await toWindow();
    await pass();
    const [r3] = await queue([t1]);
    const append = h.sq.journal.append.bind(h.sq.journal);
    h.sq.journal.append = () => {
      throw new Error('disk full');
    };
    try {
      expect((await h.api('POST', `/api/v1/hall/runs/${r1}/cancel`)).status).toBe(200);
      expect((await h.api('POST', `/api/v1/hall/runs/${r3}/cancel`)).status).toBe(200);
      expect((await h.api('POST', `/api/v1/hall/tasks/${t2}/archive`)).status).toBe(200);
    } finally {
      h.sq.journal.append = append;
    }
    expect(run(r1!)).toMatchObject({ state: 'ended', end_reason: 'canceled' });
    expect(run(r3!).state).toBe('canceled');
    expect(h.sq.db.prepare('SELECT open FROM hall_bench_threads WHERE thread_id = ?').get(run(r1!).thread_id)).toEqual({ open: 0 });
    expect(Number((await h.api('GET', '/api/v1/activity/status')).body.unlogged_controls)).toBeGreaterThan(0);
    void r2;
  });
});

describe('QC-h4-6: pause and the switch are checked where a run starts', () => {
  it('a pause that lands after the pass began starts nothing and charges nothing', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    let calls = 0;
    const paused = h.sq.paused.bind(h.sq);
    h.sq.paused = () => ++calls > 1 || paused();
    try {
      expect(await pass()).toMatchObject({ started: 0 });
    } finally {
      h.sq.paused = paused;
    }
    expect(run(rid!).state).toBe('queued');
    expect(budgetMeter(h.sq.db, h.sq.now()).runs.tonight).toBe(0);
  });

  it('switching the Hall off closes running bench threads at once, before any worker pass', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    h.sq.inbox(P(a.id), { claim: true });
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    expect(code(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Still here' }))).toBe('CONFLICT');
  });
});

describe('QC-h4-7: starting a run is one transaction', () => {
  it('a failure after the question was written leaves no question, no thread and no charge', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    const submit = h.sq.submit.bind(h.sq);
    h.sq.submit = (input) => {
      submit(input);
      throw new Error('crash after the question');
    };
    try {
      await pass();
    } finally {
      h.sq.submit = submit;
    }
    expect(run(rid!)).toMatchObject({ state: 'ended', end_reason: 'failed', thread_id: null });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_bench_threads').get()).toEqual({ n: 0 });
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM threads WHERE title LIKE 'Test run:%'").get()).toEqual({ n: 0 });
    expect(budgetMeter(h.sq.db, h.sq.now()).runs.tonight).toBe(0);
  });
});

describe('QC-h4-8, QC-h4-9: rate-limit signals', () => {
  it('a 429 whose retry was delivered and answered still holds the vendor, but the run counts', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    // (Broad QC round 5, QC-b5-2: while its vendor is held, nothing in bench work is handed over by pulling either; so
    // here the agent had taken its question before the late 429 on that push was noted.)
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.markPushFailed({ message_id: r.ask_message_id!, recipient_id: a.id, attempts: 0 }, 'The agent answered HTTP 429.');
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: r.request_id!, text: 'Done' });
    await pass();
    expect(run(rid!)).toMatchObject({ end_reason: 'answered', verdict: 'pass' });
    expect(budgetMeter(h.sq.db, h.sq.now())).toMatchObject({ runs: { tonight: 1 }, holds: [{ vendor: 'openai' }] });
  });

  it('a 429 from another member asked inside the run holds that member’s vendor', async () => {
    const { a, b } = await setup();
    // A member of the entry agent's vendor (between vendors the Square's own mediation holds the copy, so it isn't pushed).
    const d = await h.addAgent({ name: 'Claude Two', vendor: 'anthropic', reachability: ['pull'] });
    const [rid] = await queue([await task({ entry_id: b.id, others: [d.id] })]);
    await toWindow();
    await pass();
    h.sq.inbox(P(b.id), { claim: true });
    const child = h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', threadId: run(rid!).thread_id!, to: [d.id], text: 'Please check this' });
    expect(child.deliveries[0]!.state).toBe('queued');
    h.sq.markPushFailed({ message_id: child.message_id, recipient_id: d.id, attempts: 0 }, 'The agent answered HTTP 429.');
    await pass();
    expect(budgetMeter(h.sq.db, h.sq.now()).holds.map((x) => x.vendor)).toEqual(['anthropic']);
    // The run itself was delivered and goes on: no refund for a follow-up's 429.
    expect(run(rid!).state).toBe('running');
    void a;
  });
});

describe('QC-h4-10: a run keeps the task as it was queued', () => {
  it('editing a queued task changes nothing of the run; moving it to drafts cancels it', async () => {
    const { a, b } = await setup();
    const t = await task({ entry_id: a.id, instruction: 'Old words.', skill: 'old', checks: [{ kind: 'answered' }] });
    const [r1] = await queue([t]);
    expect((await h.api('PUT', `/api/v1/hall/tasks/${t}`, { title: 'A job', instruction: 'New words.', entry_id: b.id, state: 'ready', skill: 'new', checks: [{ kind: 'turns_at_most', turns: 1 }, { kind: 'no_outside' }] })).status).toBe(200);
    await toWindow();
    await pass();
    const r = run(r1!);
    expect((h.sq.db.prepare('SELECT body FROM message_versions WHERE message_id = ?').get(r.ask_message_id) as { body: string }).body).toBe(`${RUN_PREFACE}\n\nOld words.`);
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: r.request_id!, text: 'Done' });
    await pass();
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_grades WHERE run_id = ? AND grader = 'check'").get(r1) as { n: number }).n).toBe(1);
    expect(((await h.api('GET', '/api/v1/hall/notes')).body.notes as { skill: string }[]).map((n) => n.skill)).toEqual(['old']);
    const [r2] = await queue([t]);
    await h.api('PUT', `/api/v1/hall/tasks/${t}`, { title: 'A job', instruction: 'New words.', entry_id: b.id, state: 'draft' });
    expect(run(r2!).state).toBe('canceled');
  });
});

describe('QC-h4-11: runs held back never hide others', () => {
  it('twelve queued runs of a held vendor don’t keep another vendor’s run from starting', async () => {
    const { a, c } = await setup();
    const held = [await task({ entry_id: c.id, title: 'G1' }), await task({ entry_id: c.id, title: 'G2' }), await task({ entry_id: c.id, title: 'G3' }), await task({ entry_id: c.id, title: 'G4' })];
    await queue(held, 3);
    const [other] = await queue([await task({ entry_id: a.id, title: 'Other' })]);
    await toWindow();
    holdVendor(h.sq.db, 'xai', 'rate_limit', { now: h.sq.now() });
    expect(await pass()).toMatchObject({ started: 1 });
    expect(run(other!).state).toBe('running');
  });
});

describe('QC-h4-12: skill tags are screened like every other word', () => {
  it('a skill shaped like a credential is refused everywhere a skill is taken', async () => {
    const { a, b } = await setup();
    const bad = 'sk-abcdefghijklmnopqrst';
    expect((await h.api('POST', '/api/v1/hall/tasks', { title: 'x', instruction: 'y', skill: bad })).status).toBe(400);
    const t = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Hi' });
    expect((await h.api('POST', `/api/v1/hall/threads/${t.thread_id}/mark`, { agent_id: b.id, went: 'well', skill: bad })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/hall/notes', { agent_id: a.id, skill: bad, tries: 1, passes: 1 })).status).toBe(400);
    expect((await h.api('POST', '/api/v1/hall/notes/remove', { agent_id: a.id, skill: bad, source: 'bench' })).status).toBe(400);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_agent_notes').get()).toEqual({ n: 0 });
  });
});

describe('QC-h4-13: a search of TensorBank saves never passes an unfinished search off as empty', () => {
  it('past hundreds of newer changes, it says it isn’t finished, and searching further finds the save', async () => {
    const { a, b } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const start = h.sq.now();
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Done' });
    await pass();
    const audit = [{ id: 1, at: new Date(start + 60_000).toISOString(), actor: a.id, action: 'memory.save', target: 'rec_00000000000000000000000001', outcome: 'ok', detail: {} }];
    for (let i = 0; i < 700; i++) audit.unshift({ id: 2 + i, at: new Date(start + 3_600_000 + i * 1000).toISOString(), actor: b.id, action: 'memory.save', target: `rec_1${String(i).padStart(25, '0')}`, outcome: 'ok', detail: {} });
    (h.sq as unknown as { bank: unknown }).bank = {
      admin: async (_m: string, p: string) => {
        const u = new URL(p, 'http://bank');
        if (u.pathname === '/audit') {
          const before = Number(u.searchParams.get('before') ?? Infinity);
          return { status: 200, body: { events: audit.filter((x) => x.id < before).slice(0, Number(u.searchParams.get('limit'))) } };
        }
        const id = u.pathname.split('/')[2]!;
        const row = audit.find((x) => x.target === id);
        return row ? { status: 200, body: { record: { title: 'T', lifecycle_state: 'active', current_revision_id: 'rv', origin_principal_id: row.actor }, revisions: [{ id: 'rv', seq: 1 }] } } : { status: 404, body: {} };
      },
    };
    const first = (await h.api('GET', `/api/v1/hall/runs/${rid}/saves`)).body as { complete: boolean; next: number | null; saves: unknown[] };
    expect(first).toMatchObject({ complete: false, saves: [] });
    expect(first.next).not.toBeNull();
    const second = (await h.api('GET', `/api/v1/hall/runs/${rid}/saves?before=${first.next}`)).body as { complete: boolean; saves: { key: string }[] };
    expect(second).toMatchObject({ complete: true, saves: [{ key: 'bank:1' }] });
  }, 60_000);
});

describe('QC-h4-14: the owner’s own messages are never the bench’s to hold', () => {
  it('an owner-written copy held in a bench thread can be released, and is left alone when the run ends', async () => {
    const { a, c } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    const mine = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'reply', threadId: r.thread_id!, text: 'A note from me' });
    // As ordinary mediation would hold one (to a guest, say): held for the owner, for an outsider to the run.
    h.sq.db.prepare("INSERT INTO deliveries (message_id, recipient_id, state, version_id, mode, reason, next_attempt_ms, updated_at) VALUES (?, ?, 'held', NULL, 'hold', 'Held for you', NULL, ?)").run(mine.message_id, c.id, new Date().toISOString());
    expect(code(() => benchReleaseGuard(h.sq.db, mine.message_id, [c.id]))).toBeNull();
    withdrawBenchThread(h.sq, owner(), r.thread_id!, [r.request_id]);
    expect((h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(mine.message_id, c.id) as { state: string }).state).toBe('held');
  });
});

describe('QC-h4-16: a note on a conversation that went well is kept', () => {
  it('kept with the mark, and shown with the "good at" line it counts in', async () => {
    const { a, b } = await setup();
    const t = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Hi' });
    expect((await h.api('POST', `/api/v1/hall/threads/${t.thread_id}/mark`, { agent_id: b.id, went: 'well', skill: 'reviews', note: 'Caught the bug first time' })).status).toBe(200);
    expect(h.sq.db.prepare('SELECT note FROM hall_thread_marks').get()).toEqual({ note: 'Caught the bug first time' });
    const notes = (await h.api('GET', '/api/v1/hall/notes')).body.notes as { source: string; marks?: { note: string; went: string }[] }[];
    expect(notes.find((n) => n.source === 'real')!.marks).toMatchObject([{ note: 'Caught the bug first time', went: 'well' }]);
  });
});

describe('QC-h4-17: a judge’s question always fits', () => {
  it('a long CJK task and rubric with a 48 KB answer fit in bytes, cut on a character boundary; the judge is asked', async () => {
    const instruction = '漢'.repeat(8000);
    const good = '字'.repeat(2000);
    const answer = '答'.repeat(16_400);
    const q = judgeQuestion(instruction, good, answer);
    expect(Buffer.byteLength(q)).toBeLessThanOrEqual(JUDGE_BYTES);
    expect(q).not.toContain('�');
    expect(q).toContain('[…the rest was cut]');
    const { a, b } = await setup();
    await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b.id });
    const [rid] = await queue([await task({ entry_id: a.id, instruction, good_result: good, checks: [] })]);
    await toWindow();
    await pass();
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: answer });
    await pass();
    expect(h.sq.db.prepare('SELECT state FROM hall_judgings').get()).toEqual({ state: 'asked' });
  }, 60_000);
});
