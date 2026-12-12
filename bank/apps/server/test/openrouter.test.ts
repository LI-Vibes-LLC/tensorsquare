import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearPriceCache, monthSpend, openRouterRun, openRouterSettings, parseReply, saveKey, saveSettings, worstCase } from '../src/openrouter.js';
import { setPrincipalStatus } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const KEY = `sk-or-v1-${'a1b2c3d4'.repeat(8)}`;
const MODEL = 'acme/writer-1';
const TASKS = ['summarize', 'digest', 'commitments', 'answer', 'brief', 'briefing', 'conflicts', 'bot-index'];

/** A stand-in OpenRouter: the model list, and chat replies taken in turn from `replies`. */
function fakeOpenRouter(replies: (string | number)[], price = { prompt: '0.000001', completion: '0.000002' }) {
  const calls: { url: string; body: Record<string, unknown>; auth: string; headers: Record<string, string> }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: price, context_length: 100000 }] });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = init?.headers as Record<string, string>;
    calls.push({ url, body, auth: String(headers.authorization), headers });
    const r = replies.shift() ?? '{}';
    if (typeof r === 'number') return new Response('no', { status: r });
    return Response.json({ choices: [{ message: { content: r } }], usage: { cost: 0.0012, prompt_tokens: 900, completion_tokens: 150 } });
  }) as typeof fetch;
  return { impl, calls };
}

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const sealKey = randomBytes(32);
  const p = saveKey(db, sealKey, KEY);
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'We chose Postgres for its JSON support. Launch moved to May.', originKind: 'owner', reviewState: 'confirmed' });
  const work = createWorkItem(db, 'summarize', [rec]);
  saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1, task_models: { digest: 'off' } }, TASKS);
  return { db, sealKey, p, rec, work };
}

describe('OpenRouter worker', () => {
  beforeEach(() => clearPriceCache());

  it('keeps the key sealed and does pending work as its own connection', async () => {
    const { db, sealKey, p, rec, work } = setup();
    expect(JSON.stringify(db.prepare('SELECT * FROM openrouter').all())).not.toContain(KEY);
    const good = JSON.stringify({ title: 'Database and launch', summary_md: `## Key points\n- Launch moved to May. [${rec}]`, quotes: [{ record_id: rec, text: 'Launch moved to May.' }] });
    const or = fakeOpenRouter([good]);
    const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: or.impl, force: true });
    expect(r).toMatchObject({ ran: true, accepted: 1, rejected: 0, errors: 0 });
    expect(or.calls[0]!.auth).toBe(`Bearer ${KEY}`);
    // Nothing names a deployment's address to OpenRouter: no Referer of any spelling, only the product's title.
    expect(Object.keys(or.calls[0]!.headers).map((h) => h.toLowerCase()).filter((h) => h === 'referer' || h === 'http-referer')).toEqual([]);
    expect(or.calls[0]!.headers['X-Title']).toBe('TensorBank');
    expect(or.calls[0]!.body).toMatchObject({ model: MODEL, provider: { data_collection: 'deny' }, usage: { include: true } });
    const item = db.prepare('SELECT status, result_record_id FROM work_items WHERE id = ?').get(work) as { status: string; result_record_id: string };
    expect(item.status).toBe('done');
    expect((db.prepare('SELECT origin_principal_id AS who FROM records WHERE id = ?').get(item.result_record_id) as { who: string }).who).toBe(p.id);
    expect(monthSpend(db)).toBeCloseTo(0.0012);
  });

  it('retries once with the reasons when a result is rejected, then leaves the item', async () => {
    const { db, sealKey, rec } = setup();
    const bad = JSON.stringify({ title: 'Plan', summary_md: '- Launch moved to May. [rec_00000000000000000000000000]' });
    const good = JSON.stringify({ title: 'Plan', summary_md: `- Launch moved to May. [${rec}]`, quotes: [{ record_id: rec, text: 'Launch moved to May.' }] });
    const or = fakeOpenRouter([bad, good]);
    const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: or.impl, force: true });
    expect(r).toMatchObject({ accepted: 1, rejected: 1 });
    const second = or.calls[1]!.body.messages as { role: string; content: string }[];
    expect(second.at(-1)!.content).toMatch(/rejected/);
  });

  it('never calls past the monthly cap', async () => {
    const { db, sealKey } = setup();
    // A price at which one worst-case call alone costs more than the $1 cap.
    const or = fakeOpenRouter(['{}'], { prompt: '0.001', completion: '0.001' });
    const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: or.impl, force: true });
    expect(r.stopped).toBe('monthly cap reached');
    expect(or.calls).toHaveLength(0);
    expect(openRouterSettings(db).last_error).toMatch(/monthly cap/);
    expect(worstCase({ id: MODEL, name: '', prompt: 0.001, completion: 0.001, request: 0, reasoning: 0, context_length: null }, 300)).toBeGreaterThan(1);
  });

  it('stops on a refused key, and does nothing when off or its connection is disabled', async () => {
    const { db, sealKey, p } = setup();
    const or = fakeOpenRouter([401]);
    const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: or.impl, force: true });
    expect(r.stopped).toMatch(/refused the API key/);
    expect(monthSpend(db)).toBe(0); // a refused call costs nothing
    setPrincipalStatus(db, p.id, 'disabled');
    expect((await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: or.impl, force: true })).ran).toBe(false);
    setPrincipalStatus(db, p.id, 'active');
    saveSettings(db, { enabled: false }, TASKS);
    expect((await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: or.impl, force: true })).ran).toBe(false);
  });

  it('validates settings and reads replies leniently', () => {
    const { db } = setup();
    expect(() => saveSettings(db, { monthly_cap_usd: 5000 }, TASKS)).toThrow(/cap/);
    expect(() => saveSettings(db, { default_model: 'not a model' }, TASKS)).toThrow(/model id/);
    expect(() => saveSettings(db, { task_models: { 'memory-import': MODEL } }, [...TASKS, 'memory-import'])).toThrow(/can't do/);
    expect(() => saveKey(db, randomBytes(32), 'nope')).toThrow(/API key/);
    expect(parseReply('Here you go:\n```json\n{"title":"T","summary_md":"S","quotes":"x"}\n```')).toEqual({ title: 'T', summary_md: 'S' });
    expect(parseReply('no json')).toBeNull();
  });
});

describe('QC211 OpenRouter run flag', () => {
  beforeEach(() => clearPriceCache());

  it('a database write failing at the start of a run does not stop later runs', async () => {
    const { db, sealKey, rec } = setup();
    const orig = db.prepare.bind(db);
    let fail = true;
    (db as unknown as { prepare: (s: string) => unknown }).prepare = (s: string) => {
      if (fail && s.startsWith('UPDATE openrouter SET last_run_at')) {
        fail = false;
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      return orig(s);
    };
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: fakeOpenRouter([]).impl, force: true }).catch(() => undefined);
    expect(fail).toBe(false); // the failing write was reached
    (db as unknown as { prepare: unknown }).prepare = orig;
    const good = JSON.stringify({ title: 'Plan', summary_md: `- Launch moved to May. [${rec}]`, quotes: [{ record_id: rec, text: 'Launch moved to May.' }] });
    const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: fakeOpenRouter([good]).impl, force: true });
    expect(r.ran).toBe(true);
  });
});