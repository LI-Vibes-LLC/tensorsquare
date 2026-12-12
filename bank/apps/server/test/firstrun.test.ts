import { EventEmitter } from 'node:events';
import type { request as httpsRequest } from 'node:https';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { addPageSource, askFirst, beginFirstRun, decideFirst, dismissFirstRun, firstRunView, type PageGetter } from '../src/firstrun.js';
import { createPrincipal, setPrincipalStatus } from '../src/principals.js';
import { renameProject } from '../src/projects.js';
import { createWorkItem } from '../src/work.js';
import { insertRecord, ownerEditRecord, toInstant } from '../src/records.js';
import { safeGet, type Lookup } from '../src/safefetch.js';
import { setSetting, SETTING_KEYS } from '../src/settings.js';
import { makeDeps } from './helpers.js';

const MCP = 'https://bank.example/mcp';

/** A stand-in web: each address answers as given. */
function web(pages: Record<string, { status?: number; type?: string; body?: string | Buffer; location?: string; truncated?: boolean; encoding?: string }>): PageGetter {
  return async (url) => {
    const p = pages[url];
    if (!p) return { status: 404, bytes: Buffer.alloc(0), contentType: 'text/plain', contentEncoding: null, location: null, truncated: false };
    return { status: p.status ?? 200, bytes: Buffer.isBuffer(p.body) ? p.body : Buffer.from(p.body ?? '', 'utf8'), contentType: p.type ?? 'text/html; charset=utf-8', contentEncoding: p.encoding ?? null, location: p.location ?? null, truncated: p.truncated ?? false };
  };
}

const view = (d: ReturnType<typeof makeDeps>) => firstRunView(d.db, MCP);
const run = (d: ReturnType<typeof makeDeps>) => view(d).run_id!;

/** An answer coming back for the guide's question (as submit_result saves one). */
function answered(d: ReturnType<typeof makeDeps>, body: string): string {
  const v = view(d);
  const id = insertRecord(d.db, { kind: 'derived', type: 'answer', title: 'The answer', source: 'tensorbank', bodyMd: body, originKind: 'ai', reviewState: 'unreviewed' });
  d.db.prepare("UPDATE work_items SET status = 'done', result_record_id = ?, completed_at = ? WHERE id = ?").run(id, new Date().toISOString(), v.ask.work_id);
  return id;
}

/** https.request stand-in (CQ402-1): the address checked as the real one would (its lookup), then `serve` answers. */
function fakeRequest(serve: (res: PassThrough & { statusCode: number; headers: Record<string, string>; complete: boolean }) => void): typeof httpsRequest {
  return ((options: { hostname: string; lookup: (h: string, o: object, cb: (err: Error | null) => void) => void }, cb: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.destroy = () => {};
    req.end = () =>
      options.lookup(options.hostname, {}, (err) => {
        if (err) return void req.emit('error', err);
        const res = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-type': 'text/html' }, complete: false });
        cb(res);
        serve(res);
      });
    return req;
  }) as unknown as typeof httpsRequest;
}
// A public address on purpose, never contacted: the check under test must see a globally routable one (QC-a1-rc2-25).
const publicLookup: Lookup = (_h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

describe('the guided first workflow (B)', () => {
  it('goes from a project to an accepted answer, measuring the time it took', async () => {
    const d = makeDeps();
    expect(view(d)).toMatchObject({ started: false, mcp_url: MCP });
    beginFirstRun(d.db, 'Launch');
    expect(view(d)).toMatchObject({ started: true, project: 'Launch', sources: { done: false, count: 0 } });

    // A pasted address, redirected once, read as a page of the project.
    const getter = web({
      'https://example.com/plan': { status: 301, location: '/plan/' },
      'https://example.com/plan/': { body: '<html><head><title>Launch plan</title></head><body><h1>Launch plan</h1><p>The zeppelin launch is set for April at the hangar.</p></body></html>' },
    });
    const out = await addPageSource(d.db, run(d), 'http://example.com/plan', getter);
    expect(out.status).toBe('created');
    const v1 = view(d);
    expect(v1.sources).toMatchObject({ done: true, count: 1 });
    expect(v1.sources.records[0]).toMatchObject({ title: 'Launch plan', source: 'capture' });

    const asked = await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'ask', question: 'When is the zeppelin launch?' });
    expect(asked.queued).toBe(true);
    const v2 = view(d);
    expect(v2.ask).toMatchObject({ done: true, kind: 'ask', status: 'pending' });
    expect(v2.wake).toMatchObject({ woken: false, by: [] });
    expect(v2.wake.prompt).toContain(v2.ask.work_id!);

    const answer = answered(d, `In April [${v1.sources.records[0]!.id}].`);
    const shown = view(d).result.record!;
    expect(shown).toMatchObject({ id: answer });
    decideFirst(d.db, run(d), { decision: 'accept', record_id: shown.id, revision_id: shown.revision_id });
    const v3 = view(d);
    expect(v3.accepted).toMatchObject({ done: true, record_id: answer });
    expect(v3.accepted.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(d.db.prepare('SELECT review_state FROM records WHERE id = ?').get(answer)).toEqual({ review_state: 'confirmed' });
    expect(d.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'firstrun.accepted'").get()).toEqual({ n: 1 });
    expect(view(d).accepted.elapsed_ms).toBe(v3.accepted.elapsed_ms);
  });

  it('reads only a page of text, whole and in bounds, and says why when it can’t', async () => {
    const d = makeDeps();
    await expect(addPageSource(d.db, 'frn_x', 'https://example.com/', web({}))).rejects.toThrow(/Start the guide/);
    beginFirstRun(d.db, 'Research');
    const r = run(d);
    await expect(addPageSource(d.db, r, 'https://a.example/', web({ 'https://a.example/': { status: 302, location: 'https://a.example/' } }))).rejects.toThrow(/redirects too many/);
    await expect(addPageSource(d.db, r, 'https://a.example/f.zip', web({ 'https://a.example/f.zip': { type: 'application/zip' } }))).rejects.toThrow(/upload the file/);
    await expect(addPageSource(d.db, r, 'https://a.example/big', web({ 'https://a.example/big': { body: 'x', truncated: true } }))).rejects.toThrow(/over 2 MB/);
    await expect(addPageSource(d.db, r, 'https://a.example/gone', web({}))).rejects.toThrow(/answered 404/);
    await expect(addPageSource(d.db, r, 'https://127.0.0.1/')).rejects.toThrow(/private or local/);
  });

  it('safeGet: a whole answer, one cut off, one at the limit, one too slow, and a redirect to a private address (QC402-3, CQ402-1)', async () => {
    const get = (serve: Parameters<typeof fakeRequest>[0], o: { max?: number; timeoutMs?: number; lookup?: Lookup } = {}) =>
      safeGet('https://site.example/page', { request: fakeRequest(serve), lookup: o.lookup ?? publicLookup, maxResponseBytes: o.max ?? 5, timeoutMs: o.timeoutMs ?? 1000 });
    const whole = (body: string) => (res: Parameters<Parameters<typeof fakeRequest>[0]>[0]) => {
      res.write(body);
      res.complete = true;
      res.end();
    };
    await expect(get(whole('abcde'))).resolves.toMatchObject({ status: 200, bytes: Buffer.from('abcde'), truncated: false });
    await expect(get(whole('abcdef'))).resolves.toMatchObject({ bytes: Buffer.from('abcde'), truncated: true });
    await expect(
      get((res) => {
        res.write('par');
        res.destroy();
      }),
    ).rejects.toThrow(/cut off/);
    await expect(get(() => {}, { timeoutMs: 30 })).rejects.toThrow(/in time/);
    // A name that resolves to a private address, as a redirect's target would be checked: refused before any answer.
    await expect(get(whole('x'), { lookup: (_h, cb) => cb(null, [{ address: '10.0.0.5', family: 4 }]) })).rejects.toThrow(/private or local/);
  });

  it('keeps what a page names before conversion, and only the result shown is accepted (QC402-1/2)', async () => {
    const d = makeDeps();
    const hidden = insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hidden', source: 'manual', bodyMd: 'Owner only.', originKind: 'owner', reviewState: 'confirmed', tags: ['owner-only'] });
    beginFirstRun(d.db, 'Notes');
    const page = await addPageSource(d.db, run(d), 'https://p.example/', web({ 'https://p.example/': { body: `<html><body><p data-source="${hidden}">Confidential details about the hangar lease.</p></body></html>` } }));
    expect(d.db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(page.record_id, hidden)).toBeTruthy();

    await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'ask', question: 'What about the hangar lease?' });
    const answer = answered(d, 'Confidential details.');
    const shown = view(d).result.record!;
    // Edited after it was shown: what the owner saw is no longer what would be accepted.
    ownerEditRecord(d.db, answer, { bodyMd: 'Something else entirely.' });
    expect(() => decideFirst(d.db, run(d), { decision: 'accept', record_id: shown.id, revision_id: shown.revision_id })).toThrow(/new text/);
    expect(() => decideFirst(d.db, run(d), { decision: 'accept', record_id: 'rec_other', revision_id: null })).toThrow(/changed since/);
    // Another run (started again in another tab): a step of the old one is refused.
    const old = run(d);
    beginFirstRun(d.db, 'Notes');
    expect(() => decideFirst(d.db, old, { decision: 'accept', record_id: shown.id, revision_id: shown.revision_id })).toThrow(/started again/);
  });

  it('a question asked as the guide is started again is not written over the new run (QC402-8)', async () => {
    const d = makeDeps();
    insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar notes', project: 'Hangar', source: 'manual', bodyMd: 'The hangar is in Ohio.', originKind: 'owner', reviewState: 'confirmed' });
    beginFirstRun(d.db, 'Hangar');
    const first = run(d);
    const pending = askFirst(d.db, d.vectors, d.config.playbooksDir, first, { kind: 'ask', question: 'Where is the hangar?' });
    dismissFirstRun(d.db, first);
    await expect(pending).rejects.toThrow(/your question is in Ask/);
    expect(view(d)).toMatchObject({ dismissed: true, ask: { done: false } });
  });

  it('says a connection is woken only when it would be given this work (QC402-9)', async () => {
    const d = makeDeps();
    const app = createPrincipal(d.db, { kind: 'chatgpt', name: 'ChatGPT' });
    d.db
      .prepare("INSERT INTO work_triggers (id, name, url_sealed, url_host, secret_sealed, principal_id, cooldown_minutes, kind, signing, config, created_at) VALUES ('trg_1', 'Wake', 'x', 'h.example', 'x', ?, 15, 'webhook', 'standard', '{}', ?)")
      .run(app.id, new Date().toISOString());
    insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar notes', project: 'Hangar', source: 'manual', bodyMd: 'The hangar is in Ohio.', originKind: 'owner', reviewState: 'confirmed' });
    beginFirstRun(d.db, 'Hangar');
    await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'ask', question: 'Where is the hangar?' });
    expect(view(d).wake).toMatchObject({ woken: true, by: ['ChatGPT'] });
    expect(view(d).wake.prompt).toBeTruthy(); // still there to use
    setPrincipalStatus(d.db, app.id, 'disabled');
    expect(view(d).wake).toMatchObject({ woken: false, by: [] });
  });

  it('a brief needs enough sources and waits for digests; a rejected result is asked again (QC402-11)', async () => {
    const d = makeDeps();
    beginFirstRun(d.db, 'Hangar');
    insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar notes', project: 'Hangar', source: 'manual', bodyMd: 'The hangar is in Ohio.', originKind: 'owner', reviewState: 'confirmed' });
    const one = await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'brief' });
    expect(one).toMatchObject({ queued: false, plan: 'too_few' });
    expect(view(d).sources).toMatchObject({ count: 1, needed: 2, done: false });
    insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar lease', project: 'Hangar', source: 'manual', bodyMd: 'The lease runs to 2028.', originKind: 'owner', reviewState: 'confirmed' });
    const two = await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'brief' });
    expect(two.queued).toBe(true);
    const brief = insertRecord(d.db, { kind: 'derived', type: 'brief', title: 'Hangar brief', project: 'Hangar', source: 'tensorbank', bodyMd: 'Ohio, lease to 2028.', originKind: 'ai', reviewState: 'unreviewed' });
    d.db.prepare("UPDATE work_items SET status = 'done', result_record_id = ?, completed_at = ? WHERE id = ?").run(brief, new Date().toISOString(), view(d).ask.work_id);
    const shown = view(d).result.record!;
    decideFirst(d.db, run(d), { decision: 'reject', record_id: shown.id, revision_id: shown.revision_id });
    expect(view(d)).toMatchObject({ ask: { done: false }, accepted: { done: false } });
    expect(() => decideFirst(d.db, run(d), { decision: 'accept', record_id: shown.id, revision_id: shown.revision_id })).toThrow(/no result/);
  });

  it('a question quoting a deleted record loses those words, here and in Ask (QC402-7)', async () => {
    const d = makeDeps();
    const src = insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar notes', project: 'Hangar', source: 'manual', bodyMd: 'The secret hangar location is beneath the old mill.', originKind: 'owner', reviewState: 'confirmed' });
    beginFirstRun(d.db, 'Hangar');
    await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'ask', question: 'Is the secret hangar location beneath the old mill?' });
    const workId = view(d).ask.work_id!;
    requestDeletion(d.db, [src]);
    purgeDeletions(d.db, d.config);
    expect(view(d).ask.question).toBe('[removed with a deleted record]');
    const w = d.db.prepare('SELECT status, params FROM work_items WHERE id = ?').get(workId) as { status: string; params: string };
    expect(JSON.parse(w.params).question).toBe('[removed with a deleted record]');
    expect(w.status).toBe('cancelled');
  });

  it('keeps a fraction whatever the case of its separators (QC402-5)', () => {
    expect(toInstant('2026-11-03t10:00:00.123456789z', 9)).toBe('2026-11-03T10:00:00.123456789Z');
  });

  it('round 403: reads a page in its own character set, refuses one it can’t decode, and redacts a long title whole (QC403-2/3)', async () => {
    const d = makeDeps();
    beginFirstRun(d.db, 'Cafés');
    const r = run(d);
    const latin = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x6f, 0x74, 0x65, 0x73]); // "Café notes" in windows-1252
    const out = await addPageSource(d.db, r, 'https://c.example/', web({ 'https://c.example/': { type: 'text/plain; charset=windows-1252', body: latin } }));
    expect(d.db.prepare('SELECT body_md FROM records WHERE id = ?').get(out.record_id)).toEqual({ body_md: 'Café notes' });
    await expect(addPageSource(d.db, r, 'https://c.example/z', web({ 'https://c.example/z': { type: 'text/plain', body: 'x', encoding: 'gzip' } }))).rejects.toThrow(/compressed/);
    await expect(addPageSource(d.db, r, 'https://c.example/bad', web({ 'https://c.example/bad': { type: 'text/plain; charset=utf-8', body: Buffer.from([0xff, 0xfe, 0x41]) } }))).rejects.toThrow(/isn’t valid/);
    await expect(addPageSource(d.db, r, 'https://c.example/odd', web({ 'https://c.example/odd': { type: 'text/plain; charset=x-unknown-set', body: 'x' } }))).rejects.toThrow(/character set/);
    const key = ['ghp', 'a1B2c3D4e5'.repeat(4).slice(0, 36)].join('_');
    const long = await addPageSource(d.db, r, 'https://c.example/t', web({ 'https://c.example/t': { body: `<html><head><title>${'x'.repeat(285)} ${key}</title></head><body><p>Plain words about cafés.</p></body></html>` } }));
    const title = (d.db.prepare('SELECT title FROM records WHERE id = ?').get(long.record_id) as { title: string }).title;
    expect(title).not.toContain(key.slice(0, 14));
  });

  it('round 403: follows a renamed project and a brief queued again, and a stale tab can’t hide a newer run (QC403-5/6/8)', async () => {
    const d = makeDeps();
    beginFirstRun(d.db, 'Launch');
    const first = run(d);
    for (const t of ['Plan', 'Budget']) insertRecord(d.db, { kind: 'source', type: 'note', title: t, project: 'Launch', source: 'manual', bodyMd: `${t} of the zeppelin launch.`, originKind: 'owner', reviewState: 'confirmed' });
    renameProject(d.db, 'Launch', 'Release');
    expect(view(d)).toMatchObject({ project: 'Release', sources: { count: 2 } });
    const asked = await askFirst(d.db, d.vectors, d.config.playbooksDir, first, { kind: 'brief' });
    expect(asked.queued).toBe(true);
    const old = view(d).ask.work_id!;
    // What it is written from changes: the schedule queues a new brief without a link to the old one.
    d.db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed' WHERE id = ?").run(old);
    const next = createWorkItem(d.db, 'brief', [], false, { project: 'Release', project_folded: 'release' });
    expect(view(d).ask).toMatchObject({ work_id: next, status: 'pending' });

    beginFirstRun(d.db, 'Release');
    expect(() => dismissFirstRun(d.db, first)).toThrow(/started again/);
    dismissFirstRun(d.db, run(d));
    expect(view(d).dismissed).toBe(true);
  });

  it('round 403: a deletion asked for while a question is matched refuses it, and work set aside wakes nobody (QC403-1/7)', async () => {
    const d = makeDeps();
    const src = insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar notes', project: 'Hangar', source: 'manual', bodyMd: 'The secret hangar location is beneath the old mill.', originKind: 'owner', reviewState: 'confirmed' });
    insertRecord(d.db, { kind: 'source', type: 'note', title: 'Mill', project: 'Hangar', source: 'manual', bodyMd: 'The old mill by the river.', originKind: 'owner', reviewState: 'confirmed' });
    beginFirstRun(d.db, 'Hangar');
    const slow = { nearest: async () => (requestDeletion(d.db, [src]), []) } as unknown as Parameters<typeof askFirst>[1];
    const out = await askFirst(d.db, slow, d.config.playbooksDir, run(d), { kind: 'ask', question: 'Is the secret hangar location beneath the old mill?' });
    expect(out).toMatchObject({ queued: false });
    expect(d.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'answer'").get()).toEqual({ n: 0 });

    const app = createPrincipal(d.db, { kind: 'chatgpt', name: 'ChatGPT' });
    d.db
      .prepare("INSERT INTO work_triggers (id, name, url_sealed, url_host, secret_sealed, principal_id, cooldown_minutes, kind, signing, config, created_at) VALUES ('trg_2', 'Wake', 'x', 'h.example', 'x', ?, 15, 'webhook', 'standard', '{}', ?)")
      .run(app.id, new Date().toISOString());
    const asked = await askFirst(d.db, d.vectors, d.config.playbooksDir, run(d), { kind: 'ask', question: 'Where is the old mill?' });
    expect(asked.queued).toBe(true);
    expect(view(d).wake.woken).toBe(true);
    d.db.prepare('UPDATE work_items SET held_until = ? WHERE id = ?').run(new Date(Date.now() + 3600_000).toISOString(), view(d).ask.work_id);
    expect(view(d).wake).toMatchObject({ woken: false, by: [] });
  });

  it('round 404: a handoff trigger never counts as waking for work, an earlier run carries on, and a commented charset is ignored (QC404-5/6/7)', async () => {
    const d = makeDeps();
    const app = createPrincipal(d.db, { kind: 'chatgpt', name: 'ChatGPT' });
    d.db
      .prepare("INSERT INTO work_triggers (id, name, url_sealed, url_host, secret_sealed, principal_id, cooldown_minutes, kind, signing, config, created_at, fires_on) VALUES ('trg_3', 'Wake', 'x', 'h.example', 'x', ?, 15, 'webhook', 'standard', '{}', ?, 'handoffs')")
      .run(app.id, new Date().toISOString());
    insertRecord(d.db, { kind: 'source', type: 'note', title: 'Hangar notes', project: 'Hangar', source: 'manual', bodyMd: 'The hangar is in Ohio.', originKind: 'owner', reviewState: 'confirmed' });
    // A run saved before runs had ids: it is given one and goes on.
    setSetting(d.db, SETTING_KEYS.firstRun, JSON.stringify({ started_at: new Date().toISOString(), project: 'Hangar' }));
    const id = run(d);
    expect(id).toMatch(/^frn_/);
    expect(run(d)).toBe(id);
    await askFirst(d.db, d.vectors, d.config.playbooksDir, id, { kind: 'ask', question: 'Where is the hangar?' });
    expect(view(d)).toMatchObject({ project: 'Hangar', ask: { done: true }, wake: { woken: false, by: [] } });
    // Declarations commented out, quoted in another tag's attribute, or in a script (after a '<!--' in it) don't count (QC405-3).
    const page = `<html><head><!-- old: <meta charset="windows-1252"> --><link title="<meta charset='windows-1252'>" href="/x"><script>var c = '<!--'; var s = '<meta charset="iso-8859-2">';</script><meta charset="utf-8"><title>Café</title></head><body><p>Café notes.</p></body></html>`;
    const out = await addPageSource(d.db, id, 'https://c.example/', web({ 'https://c.example/': { type: 'text/html', body: page } }));
    expect((d.db.prepare('SELECT body_md FROM records WHERE id = ?').get(out.record_id) as { body_md: string }).body_md).toContain('Café notes.');
    // A script ends only at its whole end tag: `</scripture>` in it is its text (QC406-2).
    const page2 = `<html><head><script>const example = "</scripture><meta charset=windows-1252>";</script><meta charset=utf-8><title>Café</title></head><body><p>Crème notes.</p></body></html>`;
    const out2 = await addPageSource(d.db, id, 'https://c.example/two', web({ 'https://c.example/two': { type: 'text/html', body: page2 } }));
    expect((d.db.prepare('SELECT body_md FROM records WHERE id = ?').get(out2.record_id) as { body_md: string }).body_md).toContain('Crème notes.');
    // Nor at `</script` and a vertical tab, which isn't HTML whitespace (QC407-5).
    const page3 = `<html><head><script>const s = "</script${String.fromCharCode(11)}><meta charset=windows-1252>";</script><meta charset=utf-8></head><body><p>Déjà notes.</p></body></html>`;
    const out3 = await addPageSource(d.db, id, 'https://c.example/three', web({ 'https://c.example/three': { type: 'text/html', body: page3 } }));
    expect((d.db.prepare('SELECT body_md FROM records WHERE id = ?').get(out3.record_id) as { body_md: string }).body_md).toContain('Déjà notes.');
    // A charset name is never echoed back: it may be a credential (QC407-1).
    const token = ['ghp', 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8'].join('_');
    const err = await addPageSource(d.db, id, 'https://c.example/four', web({ 'https://c.example/four': { type: `text/plain; charset=${token}`, body: 'x' } })).catch((e: Error) => e);
    expect(String((err as Error).message)).toMatch(/character set/);
    expect(String((err as Error).message)).not.toContain(token);
  });
});
