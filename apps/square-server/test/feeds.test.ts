import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncFeed } from '../src/feeds/feeds.js';
import { checkBody, compileSchema, jsonBlocks, linkProblem } from '../src/feeds/rules.js';
import { freePort, harness, type Harness } from './helpers.js';

// Public Feeds (S0), end to end: the real Bank fork in Square
// mode behind a real Square. A bot saves its daily record to the Bank; the owner's feed serves the record's json block at
// /pub/<slug>.json. Each `it` below names the acceptance row it covers.

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));
const SCHEMA = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'daily-feed.schema.json'), 'utf8');
const PROJECT = 'Release Watch Notes';
const TAG = 'feed/release-watch-raw';
const HOSTS = ['x.com', 'openai.com', 'anthropic.com', 'claude.com', 'x.ai', 'blog.google', 'deepmind.google', 'ai.google.dev', 'google.com', 'googleblog.com', 'meta.com', 'fb.com'];
const PROSE = 'Searched #ReleaseWatch and the ten watched accounts.';

interface Bank {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  adminUrl: string;
  mcpUrl: string;
  close: () => Promise<void>;
}

async function startBank(key: Buffer): Promise<Bank> {
  const { loadConfig: bankConfig } = await bankModule('config.ts');
  const { openDb: bankDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  mode.setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
  const config = bankConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = bankDb(config.dbFile);
  const deps = { config, db, oauth: new OAuthService(db, config) };
  const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  return {
    db,
    adminUrl: `http://127.0.0.1:${admin}/`,
    mcpUrl: `http://127.0.0.1:${pub}/mcp`,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let key: Buffer;
let bank: Bank;
let h: Harness;

beforeEach(async () => {
  key = randomBytes(32);
  bank = await startBank(key);
  h = await harness({
    env: { TS_BANK_ADMIN_URL: bank.adminUrl, TS_BANK_MCP_URL: bank.mcpUrl },
    beforeOpen: (dir) => {
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
    },
  });
});

afterEach(async () => {
  await h.close();
  await bank.close();
});

const tick = () => new Promise((r) => setTimeout(r, 5));
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();

async function bot(name = 'Grok', projects = [PROJECT]) {
  const a = await h.addAgent({ name, vendor: 'xai', reachability: ['pull'] });
  await h.worker.bank();
  const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
  policy.write.projects = projects;
  expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
  return a;
}

const pred = (o: Record<string, unknown> = {}) => ({
  post_url: 'https://x.com/example_handle/status/1234567890123456789',
  post_id: '1234567890123456789',
  handle: 'example_handle',
  display_name: 'Example Name',
  posted_at: '2026-11-12T18:42:00Z',
  quote: 'My call: OpenAI drops its next model on 9 December 2026. #ReleaseWatch',
  provider: 'openai',
  model_text: '',
  predicted_start: '2026-12-09',
  predicted_end: '2026-12-09',
  precision: 'day',
  tone: 'firm',
  found_via: 'hashtag',
  note: '',
  ...o,
});
const day = (date: string, o: Record<string, unknown> = {}) => ({
  schema_version: 1,
  run_date: date,
  window_start: `${date}T00:00:00Z`,
  window_end: `${date}T13:00:00Z`,
  predictions: [pred()],
  withdrawals: [],
  releases: [],
  counts: { opened: 14, kept: 1, skipped: 13 },
  ...o,
});
const md = (data: unknown) => `\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n\n${PROSE} Opened 14 posts, kept 1.`;

/** The bot's daily save, as tensorbank_save_memory makes it (memory.ts saveMemory, the tool's own function). */
async function save(botId: string, date: string, body = md(day(date)), o: { project?: string; tags?: string[] } = {}): Promise<string> {
  const { saveMemory } = await bankModule('memory.ts');
  const { getPrincipal } = await bankModule('principals.ts');
  const out = saveMemory(bank.db, getPrincipal(bank.db, botId), { title: `Release Watch daily — ${date}`, content_md: body, type: 'daily', project: o.project ?? PROJECT, tags: o.tags ?? ['release-watch', TAG, 'schema-v1', `day/${date}`] });
  expect(out.status).toBe('saved');
  return out.record_id as string;
}
async function edit(recordId: string, body: string) {
  await tick();
  (await bankModule('records.ts')).ownerEditRecord(bank.db, recordId, { bodyMd: body });
}

async function createFeed(botId: string, o: Record<string, unknown> = {}) {
  const r = await h.api('POST', '/api/v1/feeds', { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: botId, schema: SCHEMA, mode: 'manual', link_hosts: HOSTS, ...o });
  expect(r.status).toBe(200);
  return r.body.feed as { id: string; rev: number; state: string; url: string };
}
async function setFeed(id: string, change: Record<string, unknown>) {
  const rev = ((await h.api('GET', `/api/v1/feeds/${id}`)).body.feed as { rev: number }).rev;
  return h.api('PATCH', `/api/v1/feeds/${id}`, { expected_rev: rev, ...change });
}
const refresh = async (id: string) => (await h.api('POST', `/api/v1/feeds/${id}/refresh`)).body as { feed: { counts: Record<string, number> }; records: { record_id: string; state: string; reason: string | null; version: string }[] };
const pub = (p = '/pub/release-watch-raw.json', init: RequestInit = {}) => fetch(`${h.base}${p}`, init);
async function items(since = 0, limit = 100) {
  const r = await pub(`/pub/release-watch-raw.json?since=${since}&limit=${limit}`);
  expect(r.status).toBe(200);
  return (await r.json()) as { feed: string; next_cursor: number; has_more: boolean; items: { seq: number; id: string; reviewed?: boolean; removed?: boolean; data?: unknown }[] };
}
async function publish(feedId: string, recordId: string) {
  const preview = await h.api('GET', `/api/v1/feeds/${feedId}/records/${recordId}`);
  expect(preview.status).toBe(200);
  return h.api('POST', `/api/v1/feeds/${feedId}/records/${recordId}/publish`, { version: preview.body.version });
}
/** A live manual feed and one reviewed, published day. */
async function liveWithOne() {
  const g = await bot();
  const f = await createFeed(g.id);
  expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
  const rid = await save(g.id, '2026-11-13');
  await refresh(f.id);
  expect((await publish(f.id, rid)).status).toBe(200);
  return { g, f, rid };
}

describe('Public Feeds: the public route', () => {
  it('Default: a fresh Square answers 404 for every /pub path, as for any unknown address', async () => {
    const unknown = await pub('/nothing-here');
    for (const p of ['/pub/release-watch-raw.json', '/pub/', '/pub', '/pub/x.json', '/pub/release-watch-raw.json?since=0']) {
      const r = await pub(p);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(await (await pub('/nothing-here')).text());
    }
    expect(unknown.status).toBe(404);
  });

  it('Methods: POST, PUT and DELETE on /pub answer 405 and change nothing', async () => {
    const { f } = await liveWithOne();
    const before = h.sq.db.prepare('SELECT COUNT(*) AS n FROM feed_entries').get();
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const r = await pub('/pub/release-watch-raw.json', { method });
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET, HEAD');
      expect((await pub('/pub/unknown-feed.json', { method })).status).toBe(405);
    }
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM feed_entries').get()).toEqual(before);
    expect(((await h.api('GET', `/api/v1/feeds/${f.id}`)).body.feed as { state: string }).state).toBe('live');
  });

  it('Uniform 404: paused, deleted and never-created feeds look the same in body, headers and timing class', async () => {
    const { f } = await liveWithOne();
    const look = async (p: string) => {
      const t0 = Date.now();
      const r = await pub(p);
      const ms = Date.now() - t0;
      const headers = Object.fromEntries([...r.headers.entries()].filter(([k]) => k !== 'date'));
      return { status: r.status, body: await r.text(), headers, ms };
    };
    const never = await look('/pub/never-made.json');
    expect((await setFeed(f.id, { state: 'paused' })).status).toBe(200);
    const paused = await look('/pub/release-watch-raw.json');
    expect((await h.api('DELETE', `/api/v1/feeds/${f.id}`)).status).toBe(200);
    const deleted = await look('/pub/release-watch-raw.json');
    for (const x of [paused, deleted]) {
      expect(x.status).toBe(404);
      expect(x.body).toBe(never.body);
      expect(x.headers).toEqual(never.headers);
    }
    // Every not-found answer leaves after the same floor (shell.ts afterFloor).
    for (const x of [never, paused, deleted]) expect(x.ms).toBeGreaterThanOrEqual(24);
  });

  it('Transport: headers, no cookie, ETag and 304, HEAD, and bad paging refused', async () => {
    await liveWithOne();
    const r = await pub();
    expect(r.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(r.headers.get('cache-control')).toBe('public, max-age=300, stale-while-revalidate=3600');
    expect(r.headers.get('x-robots-tag')).toBe('noindex');
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(r.headers.get('set-cookie')).toBeNull();
    const etag = r.headers.get('etag')!;
    expect(etag).toMatch(/^W\/".+"$/);
    expect((await pub('/pub/release-watch-raw.json', { headers: { 'if-none-match': etag } })).status).toBe(304);
    const head = await pub('/pub/release-watch-raw.json', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    for (const q of ['since=-1', 'since=x', 'limit=0', 'limit=101', 'limit=1.5']) expect((await pub(`/pub/release-watch-raw.json?${q}`)).status).toBe(400);
    // Cookies sent are ignored, and still none is set.
    const withCookie = await pub('/pub/release-watch-raw.json', { headers: { cookie: h.cookie } });
    expect(withCookie.status).toBe(200);
    expect(withCookie.headers.get('set-cookie')).toBeNull();
  });
});

describe('Public Feeds: what is published', () => {
  it('Manual mode: an unreviewed version is not served; publishing it serves it with reviewed true, data exactly the block', async () => {
    const g = await bot();
    const f = await createFeed(g.id);
    expect(f.state).toBe('paused');
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    const d = await refresh(f.id);
    expect(d.records.find((r) => r.record_id === rid)?.state).toBe('waiting');
    expect((await items()).items).toEqual([]);
    // The worker's pass changes nothing either: only the owner's Publish serves it.
    await h.worker.feeds();
    expect((await items()).items).toEqual([]);
    expect((await publish(f.id, rid)).status).toBe(200);
    const page = await items();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ seq: 1, reviewed: true });
    // Exact data: deep-equal to the parsed json block.
    expect(page.items[0]!.data).toEqual(day('2026-11-13'));
    expect(page.items[0]!.id).toMatch(/^[0-9a-f]{32}$/);
    expect(page.next_cursor).toBe(1);
    expect(page.has_more).toBe(false);
  });

  it('No leaks: no rec_ id, project, bot name, tag or prose in any response or header', async () => {
    await liveWithOne();
    const r = await pub();
    const all = `${[...r.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n')}\n${await r.text()}`;
    for (const leak of ['rec_', PROJECT, 'Grok', TAG, 'release-watch', 'schema-v1', 'day/', PROSE, 'prn_', 'fed_']) {
      if (leak === 'release-watch') expect(all.replace(/"feed":"release-watch-raw"/g, '')).not.toContain(leak);
      else expect(all).not.toContain(leak);
    }
  });

  it('Auto mode: a valid unreviewed version is served with reviewed false; the owner can publish it reviewed', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    await refresh(f.id);
    let page = await items();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ seq: 1, reviewed: false });
    expect((await publish(f.id, rid)).status).toBe(200);
    page = await items();
    expect(page.items.map((i) => [i.seq, i.reviewed])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(page.items[0]!.id).toBe(page.items[1]!.id);
  });

  it('Scope: the right tag in another project, or saved by another bot, is never served', async () => {
    const g = await bot();
    const other = await bot('Other bot');
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    await save(g.id, '2026-11-13', md(day('2026-11-13')), { project: 'Agent inbox' });
    await save(other.id, '2026-11-14');
    await save(g.id, '2026-11-15', md(day('2026-11-15')), { tags: ['release-watch'] });
    const d = await refresh(f.id);
    expect((await items()).items).toEqual([]);
    expect(d.records.map((r) => r.state)).toEqual(['ignored']);
    // Its own save in its project, with the tag, is.
    await save(g.id, '2026-11-16');
    await refresh(f.id);
    expect((await items()).items.map((i) => (i.data as { run_date: string }).run_date)).toEqual(['2026-11-16']);
  });

  it('Sensitive: tagging a published record sensitive removes its item; the next response carries the removal and not the data', async () => {
    const { f, rid } = await liveWithOne();
    const first = (await items()).items[0]!;
    await tick();
    (await bankModule('records.ts')).addRecordTag(bank.db, rid, 'sensitive', 'owner');
    await refresh(f.id);
    const page = await items();
    expect(page.items).toEqual([{ seq: 2, id: first.id, removed: true }]);
    expect((await items(1)).items).toEqual([{ seq: 2, id: first.id, removed: true }]);
    // Publishing it again is refused while the tag stays.
    const again = await publish(f.id, rid);
    expect([again.status, again.body.message]).toEqual([400, expect.stringMatching(/^Rule 2: /)]);
  });

  it('Deleting the record removes its item', async () => {
    const { f, rid } = await liveWithOne();
    (await bankModule('deletion.ts')).requestDeletion(bank.db, [rid]);
    await h.worker.feeds();
    await refresh(f.id);
    expect((await items()).items).toMatchObject([{ seq: 2, removed: true }]);
  });

  it('Schema: an extra field, a bad date or a 61st prediction blocks the version; the earlier item stays', async () => {
    const { f, rid } = await liveWithOne();
    const bad = [day('2026-11-13', { extra: 1 }), day('2026-11-13', { run_date: '13 Nov 2026' }), day('2026-11-13', { predictions: Array.from({ length: 61 }, () => pred()) })];
    for (const data of bad) {
      await edit(rid, md(data));
      const d = await refresh(f.id);
      const row = d.records.find((r) => r.record_id === rid)!;
      expect(row.state).toBe('blocked');
      expect(row.reason).toMatch(/^Rule 4: /);
      expect((await publish(f.id, rid)).status).toBe(400);
      const page = await items();
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.data).toEqual(day('2026-11-13'));
    }
  });

  it('Links: an unlisted host or http blocks the version', async () => {
    const { f, rid } = await liveWithOne();
    // (An address with a password in it never reaches a feed: the Bank refuses to save it. linkProblem refuses it too.)
    expect(linkProblem('https://user:pw@openai.com/x', HOSTS)).toMatch(/user name or password/);
    const urls = ['https://evil.example/status/1', 'http://openai.com/blog', 'javascript:alert(1)', 'https://openai.com:8443/x', '//openai.com/x', 'https://openai.com.evil.example/x'];
    for (const u of urls) {
      await edit(rid, md(day('2026-11-13', { releases: [{ provider: 'openai', model_name: 'GPT', kind: 'flagship', released_on: '2026-12-09', official_url: 'https://openai.com/x', evidence: u }] })));
      const row = (await refresh(f.id)).records.find((r) => r.record_id === rid)!;
      expect([u, row.reason]).toEqual([u, expect.stringMatching(/^Rule 5: /)]);
    }
    // A listed host's subdomain passes.
    await edit(rid, md(day('2026-11-13', { releases: [{ provider: 'openai', model_name: 'GPT', kind: 'flagship', released_on: '2026-12-09', official_url: 'https://www.openai.com/index/x', evidence: 'Announced.' }] })));
    expect((await refresh(f.id)).records.find((r) => r.record_id === rid)!.state).toBe('waiting');
  });

  it('Text stays text: a quote with <b>tags</b> is served unchanged; a NUL character blocks the version', async () => {
    const { f, rid } = await liveWithOne();
    const html = day('2026-11-13', { predictions: [pred({ quote: 'It ships <b>tags</b> & <script>x</script> on 9 Dec' })] });
    await edit(rid, md(html));
    await refresh(f.id);
    expect((await publish(f.id, rid)).status).toBe(200);
    const page = await items();
    expect(page.items[1]!.data).toEqual(html);
    const raw = await (await pub()).text();
    expect(raw).toContain('<b>tags</b>');
    await edit(rid, md(day('2026-11-13')).replace('"note": ""', '"note": "a\\u0000b"'));
    const row = (await refresh(f.id)).records.find((r) => r.record_id === rid)!;
    expect(row.reason).toMatch(/^Rule 6: /);
  });

  it('Credentials: a value shaped like an API key blocks the version', () => {
    const validate = compileSchema(SCHEMA);
    const keyLike = `sk-proj-${'A1b2C3d4E5'.repeat(5)}`;
    const r = checkBody(md(day('2026-11-13', { predictions: [pred({ note: `key ${keyLike}` })] })), validate, HOSTS);
    expect(r).toMatchObject({ ok: false, rule: 7 });
    expect(checkBody(md(day('2026-11-13')), validate, HOSTS)).toMatchObject({ ok: true });
  });

  it('Rule 3: exactly one json block, parsed exactly', () => {
    const v = compileSchema(SCHEMA);
    const one = md(day('2026-11-13'));
    expect(checkBody(`${one}\n\n${one}`, v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
    expect(checkBody(PROSE, v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
    expect(checkBody('```json\n{"a": 1, "a": 2}\n```', v, HOSTS)).toMatchObject({ ok: false, rule: 3, reason: expect.stringContaining('twice') });
    expect(checkBody('```json\n{"n": 12345678901234567890}\n```', v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
    // A json fence inside another fence is that fence's text, not a second block.
    expect(jsonBlocks(`\`\`\`\`markdown\n\`\`\`json\n{}\n\`\`\`\n\`\`\`\`\n${one}`)).toHaveLength(1);
    expect(jsonBlocks('~~~json\n{"a":1}\n~~~')).toEqual(['{"a":1}']);
  });

  it('New version: editing a published record gives a new seq with the same id', async () => {
    const { f, rid } = await liveWithOne();
    await edit(rid, md(day('2026-11-13', { counts: { opened: 15, kept: 1, skipped: 14 } })));
    const d = await refresh(f.id);
    expect(d.records.find((r) => r.record_id === rid)!.state).toBe('waiting');
    // The reviewed version stays until the new one is reviewed.
    expect((await items()).items).toHaveLength(1);
    expect((await publish(f.id, rid)).status).toBe(200);
    const page = await items();
    expect(page.items.map((i) => i.seq)).toEqual([1, 2]);
    expect(page.items[0]!.id).toBe(page.items[1]!.id);
  });

  it('Cursor: reading with since and limit returns every item and removal exactly once, in order', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const ids: string[] = [];
    for (const date of ['2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16']) {
      ids.push(await save(g.id, date));
      await tick();
    }
    await refresh(f.id);
    expect((await h.api('POST', `/api/v1/feeds/${f.id}/records/${ids[1]}/hold`)).status).toBe(200);
    const seen: number[] = [];
    let since = 0;
    for (;;) {
      const page = await items(since, 2);
      seen.push(...page.items.map((i) => i.seq));
      if (!page.has_more) break;
      since = page.next_cursor;
    }
    // Four published, one taken back: its publish entry is blanked and its removal is there once, last.
    const all = await items();
    expect(seen).toEqual(all.items.map((i) => i.seq));
    expect(all.items).toHaveLength(4);
    expect(all.items.filter((i) => i.removed).map((i) => i.seq)).toEqual([5]);
    expect(seen).toEqual([...seen].sort((x, y) => x - y));
  });

  it('Two syncs at once publish one entry', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    await save(g.id, '2026-11-13');
    await Promise.all([syncFeed(h.sq, f.id), syncFeed(h.sq, f.id), h.worker.feeds()]);
    expect((await items()).items).toHaveLength(1);
  });
});

describe('Public Feeds: the owner controls', () => {
  it('Step-up: creating a feed needs a fresh proof; a bot key on the settings routes gets 403', async () => {
    const g = await bot();
    stale();
    const body = { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: g.id, schema: SCHEMA, mode: 'manual', link_hosts: HOSTS };
    const r = await h.api('POST', '/api/v1/feeds', body);
    expect([r.status, r.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM feeds').get()).toEqual({ n: 0 });
    for (const [method, p] of [
      ['GET', '/api/v1/feeds'],
      ['POST', '/api/v1/feeds'],
      ['PATCH', '/api/v1/feeds/fed_x'],
      ['POST', '/api/v1/feeds/fed_x/records/rec_x/publish'],
    ] as const) {
      const res = await fetch(`${h.base}${p}`, { method, headers: { authorization: `Bearer ${g.key}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      expect(res.status).toBe(403);
    }
  });

  it('Switching to auto, going live, or widening the scope needs a fresh proof; pausing does not', async () => {
    const g = await bot();
    const f = await createFeed(g.id);
    stale();
    for (const change of [{ mode: 'auto' }, { state: 'live' }, { tag: 'other' }, { link_hosts: [...HOSTS, 'example.com'] }, { schema: '{"type":"object"}' }]) {
      const r = await setFeed(f.id, change);
      expect([JSON.stringify(change), r.status, r.body.error]).toEqual([JSON.stringify(change), 403, 'CONFIRM_REQUIRED']);
    }
    expect((await setFeed(f.id, { link_hosts: ['x.com'] })).status).toBe(200);
    expect((await setFeed(f.id, { state: 'paused' })).status).toBe(200);
  });

  it('A schema that is not draft 2020-12 or does not compile, a bad slug, an assistant as the source: refused', async () => {
    const g = await bot();
    const asst = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const base = { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: g.id, schema: SCHEMA, mode: 'manual', link_hosts: HOSTS };
    for (const bad of [
      { schema: '{"$schema":"http://json-schema.org/draft-07/schema#"}' },
      { schema: '{"type":"object","properties":{"a":{"$ref":"https://example.com/x.json"}}}' },
      { schema: '{"type":"object","unknownKeyword":1}' },
      { schema: 'not json' },
      { slug: 'Release_Watch' },
      { slug: 'ab' },
      { bot_id: asst.id },
      { link_hosts: ['https://x.com'] },
    ]) {
      const r = await h.api('POST', '/api/v1/feeds', { ...base, ...bad });
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400]);
    }
  });

  it('A deleted feed made again carries on its seq; its old items are not served again', async () => {
    const { g, f } = await liveWithOne();
    expect((await h.api('DELETE', `/api/v1/feeds/${f.id}`)).status).toBe(200);
    const again = await createFeed(g.id, { mode: 'auto' });
    expect(again.id).toBe(f.id);
    expect((await setFeed(again.id, { state: 'live' })).status).toBe(200);
    const page = await items();
    // seq 1 (published) is blanked; seq 2 is its removal at the delete; the record publishes again as seq 3.
    expect(page.items.map((i) => [i.seq, !!i.removed])).toEqual([[2, true]]);
    await refresh(again.id);
    expect((await items()).items.map((i) => i.seq)).toEqual([2, 3]);
  });

  it('History: publish, removal and settings changes are in the journal and pass Verify', async () => {
    const { f, rid } = await liveWithOne();
    expect((await h.api('POST', `/api/v1/feeds/${f.id}/records/${rid}/hold`)).status).toBe(200);
    const types = h.sq.journal.list({ limit: 500 }).map((e: { type: string }) => e.type);
    for (const t of ['feed.created', 'feed.updated', 'feed.published', 'feed.removed']) expect(types).toContain(t);
    expect((await h.api('POST', '/api/v1/activity/verify')).body.ok).toBe(true);
  });

  it('Today counts versions waiting for review', async () => {
    const g = await bot();
    const f = await createFeed(g.id);
    await save(g.id, '2026-11-13');
    await refresh(f.id);
    expect((await h.api('GET', '/api/v1/today')).body.feeds).toEqual({ waiting: 1, blocked: 0, errors: 0 });
  });

  it('feed.publish is owner-only: no rule can grant it to an agent', async () => {
    const { ACTIONS } = await import('@tensorsquare/policy');
    expect((ACTIONS as Record<string, { humanOnly?: boolean }>)['feed.publish']?.humanOnly).toBe(true);
  });
});

describe('Public Feeds: QC round 1', () => {
  /** Holds the next read of one record from the Bank until released (it is made at once, so its answer is the old one). */
  function gateNextRead() {
    const link = h.sq.bank!;
    const real = link.admin.bind(link);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let armed = true;
    let reached!: () => void;
    const read = new Promise<void>((r) => (reached = r));
    link.admin = async (method: string, p: string, body?: unknown) => {
      const out = await real(method, p, body);
      if (armed && method === 'GET' && p.startsWith('/records/')) {
        armed = false;
        reached();
        await gate;
      }
      return out;
    };
    return { release, read };
  }
  const custodyDown = () => {
    h.sq.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
  };

  it('QC1-1: while custody is down nothing is published, the owner’s Publish included', async () => {
    const g = await bot();
    const f = await createFeed(g.id);
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    await refresh(f.id);
    custodyDown();
    const r = await publish(f.id, rid);
    expect([r.status, r.body.error]).toEqual([503, 'CUSTODY_LAG']);
    expect((await items()).items).toEqual([]);
  });

  it('QC1-2: a read from before a removal can’t publish what was taken back', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    await refresh(f.id);
    await edit(rid, md(day('2026-11-13', { counts: { opened: 20, kept: 1, skipped: 19 } })));
    const gate = gateNextRead();
    const a = syncFeed(h.sq, f.id);
    await gate.read;
    await tick();
    (await bankModule('records.ts')).addRecordTag(bank.db, rid, 'sensitive', 'owner');
    await refresh(f.id);
    gate.release();
    await a;
    const page = await items();
    expect(page.items.map((i) => [i.seq, !!i.removed])).toEqual([[2, true]]);
  });

  it('QC1-3: a Hold made while the owner’s Publish waits on the Bank wins', async () => {
    const { f, rid } = await liveWithOne();
    await edit(rid, md(day('2026-11-13', { counts: { opened: 20, kept: 1, skipped: 19 } })));
    await refresh(f.id);
    const version = ((await h.api('GET', `/api/v1/feeds/${f.id}/records/${rid}`)).body as { version: string }).version;
    const gate = gateNextRead();
    const pending = h.api('POST', `/api/v1/feeds/${f.id}/records/${rid}/publish`, { version });
    await gate.read;
    expect((await h.api('POST', `/api/v1/feeds/${f.id}/records/${rid}/hold`)).status).toBe(200);
    gate.release();
    expect((await pending).status).toBe(409);
    expect((await items()).items.map((i) => [i.seq, !!i.removed])).toEqual([[2, true]]);
  });

  it('QC1-4: a publish refused by custody doesn’t stop a removal in the same sync', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const first = await save(g.id, '2026-11-13');
    await refresh(f.id);
    custodyDown();
    await tick();
    await save(g.id, '2026-11-14');
    (await bankModule('records.ts')).addRecordTag(bank.db, first, 'sensitive', 'owner');
    const d = await refresh(f.id);
    expect((d.feed as unknown as { sync_error: string | null }).sync_error).toMatch(/custody/);
    expect((await items()).items.map((i) => [i.seq, !!i.removed])).toEqual([[2, true]]);
  });

  it('QC1-5: a stricter link list or a new tag takes back what no longer passes, at once', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    await save(g.id, '2026-11-13', md(day('2026-11-13', { releases: [{ provider: 'openai', model_name: 'GPT', kind: 'flagship', released_on: '2026-11-13', official_url: 'https://openai.com/x', evidence: 'Announced.' }] })));
    await tick();
    await save(g.id, '2026-11-14');
    await refresh(f.id);
    expect((await items()).items).toHaveLength(2);
    // The Bank down: what the feed serves is checked against the new list without it.
    const { BankUnavailable } = await import('../src/bank/link.js');
    h.sq.bank!.admin = async () => {
      throw new BankUnavailable('down');
    };
    expect((await setFeed(f.id, { link_hosts: ['x.com'] })).status).toBe(200);
    let page = await items();
    expect(page.items.filter((i) => i.removed)).toHaveLength(1);
    expect(page.items.filter((i) => !i.removed).map((i) => (i.data as { run_date: string }).run_date)).toEqual(['2026-11-14']);
    expect((await setFeed(f.id, { tag: 'other-tag' })).status).toBe(200);
    page = await items();
    expect(page.items.every((i) => i.removed)).toBe(true);
  });

  it('QC1-6: signing out while the owner’s Publish waits on the Bank stops it', async () => {
    const g = await bot();
    const f = await createFeed(g.id);
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    await refresh(f.id);
    const version = ((await h.api('GET', `/api/v1/feeds/${f.id}/records/${rid}`)).body as { version: string }).version;
    const gate = gateNextRead();
    const pending = h.api('POST', `/api/v1/feeds/${f.id}/records/${rid}/publish`, { version });
    await gate.read;
    h.sq.db.prepare('DELETE FROM sessions').run();
    gate.release();
    expect((await pending).status).not.toBe(200);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM feed_entries').get()).toEqual({ n: 0 });
  });

  it('QC1-7: a disabled bot’s saves are not published', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    await save(g.id, '2026-11-13');
    h.sq.db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(g.id);
    const d = await refresh(f.id);
    expect((await items()).items).toEqual([]);
    expect(d.records[0]!.reason).toMatch(/disabled or removed/);
  });

  it('QC1-8: what an auto feed saw while paused publishes once it is live', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    await save(g.id, '2026-11-13');
    expect((await refresh(f.id)).records[0]!.state).toBe('waiting');
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    await refresh(f.id);
    expect((await items()).items).toHaveLength(1);
  });

  it('QC1-9 and QC1-10: numbers JSON would change, and one-word addresses of any scheme, are refused', async () => {
    const { exactNumber, looksLikeUrl } = await import('../src/feeds/rules.js');
    for (const t of ['9007199254740993e0', '9007199254740993.0', '1e400', '-1e400', '12345678901234567890', '0.1234567890123456789']) expect([t, exactNumber(t)]).toEqual([t, false]);
    for (const t of ['0', '-5', '1.10', '0.001', '1e21', '1E-7', '9007199254740991', '3.25e2']) expect([t, exactNumber(t)]).toEqual([t, true]);
    for (const s of ['ipfs:bafyexample', 'urn:isbn:9780000000000', 'javascript:alert(1)', '//x.com/a', 'https://x.com/a']) expect([s, looksLikeUrl(s)]).toEqual([s, true]);
    for (const s of ['My call: OpenAI ships on 9 Dec', '13:00', 'x.com', 'Note: see below']) expect([s, looksLikeUrl(s)]).toEqual([s, false]);
    const v = compileSchema('{}');
    expect(checkBody('```json\n{"a": "ipfs:bafyexample"}\n```', v, HOSTS)).toMatchObject({ ok: false, rule: 5 });
    expect(checkBody('```json\n{"a": 1e400}\n```', v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
  });

  it('QC1-11: export and restore keep feeds and their log, restored paused', async () => {
    const { f } = await liveWithOne();
    const made = await h.api('POST', '/api/v1/exports');
    expect(made.status).toBe(200);
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-')), TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
    try {
      restoreBundle(target, bytes);
      expect(target.db.prepare('SELECT state, next_seq FROM feeds WHERE id = ?').get(f.id)).toEqual({ state: 'paused', next_seq: 2 });
      expect(target.db.prepare('SELECT COUNT(*) AS n FROM feed_entries WHERE feed_id = ?').get(f.id)).toEqual({ n: 1 });
    } finally {
      closeSquare(target);
    }
  });
});

describe('Public Feeds: QC round 2', () => {
  const autoLive = async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    return { g, f };
  };

  it('QC2-1: a record withdrawn between one sync’s read and its publish is not published', async () => {
    const { g, f } = await autoLive();
    const rid = await save(g.id, '2026-11-13');
    const link = h.sq.bank!;
    const real = link.admin.bind(link);
    let reads = 0;
    let releaseA!: () => void;
    let releaseB!: () => void;
    let aHeld!: () => void;
    let bAt!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const gateB = new Promise<void>((r) => (releaseB = r));
    const aRead = new Promise<void>((r) => (aHeld = r));
    const bRead = new Promise<void>((r) => (bAt = r));
    link.admin = async (method: string, p: string, body?: unknown) => {
      if (method === 'GET' && p.startsWith('/records/')) {
        reads++;
        if (reads === 1) {
          const out = await real(method, p, body);
          aHeld();
          await gateA;
          return out;
        }
        if (reads === 2) {
          bAt();
          await gateB;
        }
      }
      return real(method, p, body);
    };
    const a = syncFeed(h.sq, f.id);
    await aRead;
    const b = syncFeed(h.sq, f.id);
    await bRead;
    (await bankModule('deletion.ts')).requestDeletion(bank.db, [rid]);
    releaseB();
    await b;
    releaseA();
    await a;
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM feed_entries').get()).toEqual({ n: 0 });
  });

  it('QC2-2: a history error on one record’s publish doesn’t stop another’s removal', async () => {
    const { g, f } = await autoLive();
    const x = await save(g.id, '2026-11-13');
    await refresh(f.id);
    await tick();
    const z = await save(g.id, '2026-11-14');
    await refresh(f.id);
    expect((await items()).items).toHaveLength(2);
    await edit(x, md(day('2026-11-13', { counts: { opened: 20, kept: 1, skipped: 19 } })));
    await tick();
    (await bankModule('records.ts')).addRecordTag(bank.db, z, 'sensitive', 'owner');
    h.sq.journal.admitExternal = async () => {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    const d = await refresh(f.id);
    expect((d.feed as unknown as { sync_error: string | null }).sync_error).toMatch(/couldn’t be checked/);
    const page = await items();
    expect(page.items.filter((i) => i.removed)).toHaveLength(1);
    expect(page.items.filter((i) => !i.removed).map((i) => (i.data as { run_date: string }).run_date)).toEqual(['2026-11-13']);
  });

  it('QC2-3 and QC2-4: switching to manual blanks every unreviewed version; a blanked entry changes the ETag', async () => {
    const { g, f } = await autoLive();
    const rid = await save(g.id, '2026-11-13', md(day('2026-11-13', { releases: [{ provider: 'openai', model_name: 'GPT', kind: 'flagship', released_on: '2026-11-13', official_url: 'https://openai.com/x', evidence: 'Announced.' }] })));
    await refresh(f.id);
    await edit(rid, md(day('2026-11-13')));
    await refresh(f.id);
    expect((await publish(f.id, rid)).status).toBe(200);
    // seq 1 (A, auto), seq 2 (B, auto), seq 3 (B, reviewed).
    expect((await items()).items.map((i) => [i.seq, i.reviewed])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    const before = (await pub()).headers.get('etag');
    // Only A links to openai.com: taking that host off blanks A's entry, and nothing else changes.
    expect((await setFeed(f.id, { link_hosts: HOSTS.filter((x) => x !== 'openai.com') })).status).toBe(200);
    expect((await items()).items.map((i) => i.seq)).toEqual([2, 3]);
    expect((await pub()).headers.get('etag')).not.toBe(before);
    expect((await setFeed(f.id, { mode: 'manual' })).status).toBe(200);
    expect((await items()).items.map((i) => [i.seq, i.reviewed])).toEqual([[3, true]]);
  });

  it('QC2-5: a json fence in a quote or a list counts toward exactly one', () => {
    const v = compileSchema(SCHEMA);
    const one = md(day('2026-11-13'));
    expect(checkBody(`> \`\`\`json\n> {"a": 1}\n> \`\`\`\n\n${one}`, v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
    expect(checkBody(`- \`\`\`json\n  {"a": 1}\n  \`\`\`\n\n${one}`, v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
    expect(checkBody(one, v, HOSTS)).toMatchObject({ ok: true });
  });
});

describe('Public Feeds: QC round 3', () => {
  it('QC3-1: going live checks what the feed holds first; a Bank that can’t be read keeps it paused', async () => {
    const g = await bot();
    const f = await createFeed(g.id);
    const rid = await save(g.id, '2026-11-13');
    await refresh(f.id);
    // The owner publishes while the feed is paused; then the record is tagged sensitive, with no sync since.
    expect((await publish(f.id, rid)).status).toBe(200);
    await tick();
    (await bankModule('records.ts')).addRecordTag(bank.db, rid, 'sensitive', 'owner');
    const { BankUnavailable } = await import('../src/bank/link.js');
    const real = h.sq.bank!.admin.bind(h.sq.bank!);
    h.sq.bank!.admin = async () => {
      throw new BankUnavailable('down');
    };
    const refused = await setFeed(f.id, { state: 'live' });
    expect([refused.status, refused.body.error]).toEqual([409, 'CONFLICT']);
    expect((await pub()).status).toBe(404);
    h.sq.bank!.admin = real;
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    expect((await items()).items).toEqual([{ seq: 2, id: expect.any(String), removed: true }]);
  });

  it('QC3-2: a withdrawal read before an older publish lands is applied once that publish has', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    // A: its publish waits on custody.
    const journal = h.sq.journal;
    const admit = journal.admitExternal.bind(journal);
    let releaseA!: () => void;
    let aWaiting!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const atAdmit = new Promise<void>((r) => (aWaiting = r));
    let first = true;
    journal.admitExternal = (async (input: Parameters<typeof admit>[0]) => {
      if (first && input.type === 'feed.publishing') {
        first = false;
        aWaiting();
        await gateA;
      }
      return admit(input);
    }) as typeof journal.admitExternal;
    const a = syncFeed(h.sq, f.id);
    await atAdmit;
    await tick();
    (await bankModule('records.ts')).addRecordTag(bank.db, rid, 'sensitive', 'owner');
    // B: reads the withdrawal, then waits until A's publish has landed.
    const link = h.sq.bank!;
    const real = link.admin.bind(link);
    let releaseB!: () => void;
    let bRead!: () => void;
    const gateB = new Promise<void>((r) => (releaseB = r));
    const bAt = new Promise<void>((r) => (bRead = r));
    let armed = true;
    link.admin = async (method: string, p: string, body?: unknown) => {
      const out = await real(method, p, body);
      if (armed && method === 'GET' && p.startsWith('/records/')) {
        armed = false;
        bRead();
        await gateB;
      }
      return out;
    };
    const b = syncFeed(h.sq, f.id);
    await bAt;
    releaseA();
    await a;
    // A reads the record again once custody has it (final QC2-1): tagged sensitive meanwhile, nothing is published.
    expect((await items()).items).toHaveLength(0);
    releaseB();
    await b;
    expect((await items()).items).toHaveLength(0);
  });

  it('QC3-3: an asynchronous schema is refused', async () => {
    const g = await bot();
    expect(() => compileSchema('{"$async": true, "type": "object", "required": ["x"]}')).toThrow(/asynchronous/);
    const r = await h.api('POST', '/api/v1/feeds', { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: g.id, schema: '{"$async":true,"type":"object"}', mode: 'manual', link_hosts: HOSTS });
    expect(r.status).toBe(400);
  });

  it('QC3-4: a credential used as a key never comes back in a reason', () => {
    const secret = `sk-proj-${'A1b2C3d4E5'.repeat(4)}`;
    const any = compileSchema('{}');
    const r1 = checkBody(`\`\`\`json\n{"${secret}": "x"}\n\`\`\``, any, HOSTS);
    expect(r1).toMatchObject({ ok: false, rule: 7 });
    expect(JSON.stringify(r1)).not.toContain(secret);
    const numbers = compileSchema('{"type":"object","properties":{"a":{"type":"object","additionalProperties":{"type":"number"}}}}');
    const r2 = checkBody(`\`\`\`json\n{"a": {"${secret}": "x"}}\n\`\`\``, numbers, HOSTS);
    expect(r2).toMatchObject({ ok: false, rule: 4 });
    expect(JSON.stringify(r2)).not.toContain(secret);
  });

  it('QC3-5: fences are read as CommonMark reads them: none in an HTML comment, one in a quote', () => {
    const v = compileSchema(SCHEMA);
    const block = `\`\`\`json\n${JSON.stringify(day('2026-11-13'))}\n\`\`\``;
    expect(checkBody(`<!--\n${block}\n-->`, v, HOSTS)).toMatchObject({ ok: false, rule: 3 });
    expect(checkBody(block.split('\n').map((l) => `> ${l}`).join('\n'), v, HOSTS)).toMatchObject({ ok: true });
    expect(jsonBlocks(`<!--\n${block}\n-->`)).toEqual([]);
  });
});

describe('S0: final QC round 2', () => {
  it('QC2-1: a record tagged sensitive in TensorBank while its publish waits on custody isn’t published', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'auto' });
    expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    const rid = await save(g.id, '2026-11-13');
    const journal = h.sq.journal;
    const admit = journal.admitExternal.bind(journal);
    journal.admitExternal = (async (input: Parameters<typeof admit>[0]) => {
      if (input.type === 'feed.publishing') (await bankModule('records.ts')).addRecordTag(bank.db, rid, 'sensitive', 'owner');
      return admit(input);
    }) as typeof journal.admitExternal;
    await syncFeed(h.sq, f.id);
    journal.admitExternal = admit;
    expect((await items()).items).toHaveLength(0);
    expect(h.sq.journal.list({ type: 'feed.publish_aborted', limit: 5 })).toHaveLength(1);
  });
});

describe('S0: final QC round 5', () => {
  it('QC5-1: a record tagged sensitive in TensorBank while its feed goes live (waiting on custody) is taken back before it is served', async () => {
    const g = await bot();
    const f = await createFeed(g.id, { mode: 'manual' });
    expect(f.state).not.toBe('live');
    const rid = await save(g.id, '2026-11-14');
    expect((await publish(f.id, rid)).status).toBe(200);
    const journal = h.sq.journal;
    const admit = journal.admitExternal.bind(journal);
    journal.admitExternal = (async (input: Parameters<typeof admit>[0]) => {
      if (input.type === 'feed.updating') (await bankModule('records.ts')).addRecordTag(bank.db, rid, 'sensitive', 'owner');
      return admit(input);
    }) as typeof journal.admitExternal;
    try {
      expect((await setFeed(f.id, { state: 'live' })).status).toBe(200);
    } finally {
      journal.admitExternal = admit;
    }
    const last = new Map<string, { removed?: boolean }>();
    for (const i of (await items()).items) last.set(i.id, i);
    expect([...last.values()].every((i) => i.removed)).toBe(true);
  });
});
