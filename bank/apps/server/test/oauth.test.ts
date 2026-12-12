import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicApp } from '../src/app.js';
import { createOwner, resetOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import type { AppDeps } from '../src/deps.js';
import { seedFixtures } from '../src/fixtures.js';
import { presetPolicy } from '../src/agents.js';
import { removeBot, saveProfile } from '../src/botindex.js';
import { scheduleCommitments } from '../src/commitments.js';
import { createPrincipal, createSubBot, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import { createProfile, setAccess } from '../src/voice.js';
import { getTags, insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

const PASSWORD = 'correct horse battery staple';
const CHATGPT_CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

interface Harness {
  base: string;
  deps: AppDeps;
  totpSecret: string;
  close: () => Promise<void>;
}

const open: Harness[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

async function start(fetchImpl?: typeof fetch): Promise<Harness> {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deps = makeDeps(base, fetchImpl);
  server.on('request', createPublicApp(deps));
  const totpSecret = newTotpSecret();
  await createOwner(deps.db, { username: 'tom', password: PASSWORD, totpSecret });
  const h: Harness = {
    base,
    deps,
    totpSecret,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  open.push(h);
  return h;
}

/** A fresh, never-used TOTP code (each login consumes a step; ±1 drift is allowed). */
/**
 * A TOTP code for the current step. The server refuses a step at or before the last one used, and only
 * accepts ±1 step: each sign-in in these tests is taken as a new 30-second window (the last used step is
 * set back), rather than reaching further ahead each time (which failed once three sign-ins fell within
 * one window). TOTP replay itself is tested in admin.test.ts and totp.test.ts.
 */
function nextCode(h: Harness): string {
  const step = currentStep();
  h.deps.db.prepare('UPDATE owner SET totp_last_step = ? WHERE id = 1').run(step - 2);
  return hotp(base32Decode(h.totpSecret), step);
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function register(h: Harness, redirectUri = 'http://127.0.0.1:33418/callback'): Promise<string> {
  const res = await fetch(`${h.base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test Agent', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function beginAuthorize(h: Harness, clientId: string, redirectUri: string, challenge: string): Promise<Response> {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state: 'xyz',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'work:read work:write',
    resource: `${h.base}/mcp`,
  });
  return fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
}

function postConsent(h: Harness, fields: Record<string, string>, cookie?: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${h.base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}), ...headers },
    body: new URLSearchParams(fields),
  });
}

/**
 * Step 1 signs in; step 2 picks the connection. Returns the step-2 page HTML via `chooser`, the
 * fresh request id it carries and the browser cookie step 2 needs.
 */
async function signIn(h: Harness, page: Response): Promise<{ requestId: string; preLoginId: string; cookie: string; chooser: string }> {
  const html = await page.text();
  const preLoginId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  expect(preLoginId).toBeTruthy();
  expect(html).not.toContain('name="principal"'); // no connection list before sign-in
  const step1 = await postConsent(h, { request_id: preLoginId!, action: 'approve', password: PASSWORD, code: nextCode(h) });
  expect(step1.status).toBe(200);
  const chooser = await step1.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(chooser)![1]!;
  expect(requestId).not.toBe(preLoginId);
  const cookie = /^(tb_consent=[^;]+)/.exec(step1.headers.get('set-cookie') ?? '')![1]!;
  return { requestId, preLoginId: preLoginId!, cookie, chooser };
}

async function approve(h: Harness, page: Response, fields: Record<string, string> = {}): Promise<Response> {
  const { requestId, cookie } = await signIn(h, page);
  return postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'ChatGPT', ...fields }, cookie);
}

async function tokenRequest(h: Harness, params: Record<string, string>) {
  const res = await fetch(`${h.base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

async function fullLogin(h: Harness) {
  const redirectUri = 'http://127.0.0.1:33418/callback';
  const clientId = await register(h, redirectUri);
  const { verifier, challenge } = pkce();
  const done = await approve(h, await beginAuthorize(h, clientId, redirectUri, challenge));
  expect(done.status).toBe(302);
  const location = new URL(done.headers.get('location')!);
  const code = location.searchParams.get('code')!;
  const tokens = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: `${h.base}/mcp` });
  expect(tokens.status).toBe(200);
  return { clientId, redirectUri, verifier, code, location, tokens: tokens.body };
}

async function mcpClient(h: Harness, accessToken: string): Promise<Client> {
  const client = new Client({ name: 'tensorbank-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  return client;
}

describe('discovery', () => {
  it('publishes authorization server and protected resource metadata', async () => {
    const h = await start();
    const as = (await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: h.base,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    const prm = (await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: `${h.base}/mcp`, authorization_servers: [h.base] });
  });

  it('challenges unauthenticated MCP requests with resource_metadata', async () => {
    const h = await start();
    const res = await fetch(`${h.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${h.base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('keeps credentials out of the access log, even percent-encoded', async () => {
    const h = await start();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: unknown) => void lines.push(String(s)));
    try {
      const encoded = `sk%2Dproj%2D${'Ab12'.repeat(8)}`;
      await fetch(`${h.base}/files/${encoded}`);
      await fetch(`${h.base}/oauth/register`, { headers: { 'user-agent': `bot sk-proj-${'Cd34'.repeat(8)}` } });
      // Encoded, with a malformed escape after it.
      await fetch(`${h.base}/oauth/register`, { headers: { 'user-agent': `bot sk%2Dproj%2D${'Ef56'.repeat(8)} 100%` } });
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      spy.mockRestore();
    }
    const log = lines.join('\n');
    expect(log).not.toContain('Ab12Ab12');
    expect(log).not.toContain('Cd34Cd34');
    expect(log).not.toContain('Ef56Ef56');
    expect(log).toContain('"path":"(other)"');
    expect(log).toContain('"path":"/oauth/register"');
  });

  it('rejects disallowed hosts', async () => {
    const h = await start();
    const res = await new Promise<number>((resolve) => {
      const u = new URL(h.base);
      http.get({ host: u.hostname, port: u.port, path: '/healthz', headers: { host: 'evil.example' } }, (r) => resolve(r.statusCode!)).end();
    });
    expect(res).toBe(403);
  });
});

describe('work tool contract, as served over MCP', () => {
  const BODY =
    'Call with Acme on 2026-10-20. Ana Ruiz, head of procurement at Acme, said: "I will send the signed contract by Friday 24 October." ' +
    'We decided to keep the 12k price because the volume stayed the same. Nothing else was agreed on the call, and the next review is not scheduled yet.';
  const ITEMS = [
    { kind: 'commitment', text: 'Send the signed contract', who: 'Ana Ruiz', due_date: '2026-10-24', quote: 'I will send the signed contract by Friday 24 October.' },
    { kind: 'decision', text: 'Keep the 12k price', why: 'The volume stayed the same.', quote: 'We decided to keep the 12k price because the volume stayed the same.' },
  ];
  const PEOPLE = [
    { kind: 'person', name: 'Ana Ruiz', role: 'Head of procurement', organization: 'Acme', quote: 'Ana Ruiz, head of procurement at Acme' },
    { kind: 'organization', name: 'Acme', quote: 'Call with Acme' },
  ];

  /** A signed-in ChatGPT connection with one pending commitments item, through the real HTTP, OAuth and MCP stack. */
  async function commitmentsWork() {
    const h = await start();
    const { tokens } = await fullLogin(h);
    const db = h.deps.db;
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Acme call', source: 'manual', bodyMd: BODY, originKind: 'owner', reviewState: 'confirmed' });
    expect(scheduleCommitments(db)).toHaveLength(1);
    const client = await mcpClient(h, tokens.access_token!);
    const next = await client.callTool({ name: 'tensorbank_next_work', arguments: { task: 'commitments', max_items: 1 } });
    const batch = next.structuredContent as { items: { work_id: string }[]; playbook: { version: number } };
    expect(batch.items).toHaveLength(1);
    const workId = batch.items[0]!.work_id;
    const submit = (extra: Record<string, unknown>) =>
      client.callTool({
        name: 'tensorbank_submit_result',
        arguments: { work_id: workId, playbook_version: batch.playbook.version, model: 'gpt-6.1-sol', title: 'Commitments: Acme call', summary_md: `One commitment and one decision. [${src}]`, ...extra },
      });
    const sourceState = () => ({
      row: db.prepare('SELECT title, body_md, body_sha256, review_state, project, lifecycle_state, updated_at FROM records WHERE id = ?').get(src),
      revisions: db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE record_id = ?').get(src),
      tags: db.prepare('SELECT tag FROM record_tags WHERE record_id = ? ORDER BY tag').all(src),
    });
    const counts = () => ({
      results: (db.prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'commitments'").get() as { n: number }).n,
      items: (db.prepare('SELECT COUNT(*) AS n FROM commitments').get() as { n: number }).n,
      mentions: (db.prepare('SELECT COUNT(*) AS n FROM entity_mentions').get() as { n: number }).n,
    });
    return { h, db, src, client, workId, playbookVersion: batch.playbook.version, submit, sourceState, counts };
  }
  const errorsOf = (r: { structuredContent?: unknown; content?: unknown }) => JSON.stringify([r.structuredContent ?? null, r.content ?? null]);

  it('tools/list gives tensorbank_submit_result the items and people arrays the commitments playbook asks for', async () => {
    const { client, db } = await commitmentsWork();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'tensorbank_submit_result')!;
    const props = tool.inputSchema.properties as Record<string, { type?: string; items?: { required?: string[]; properties?: Record<string, { enum?: string[] }> } }>;
    expect(props.items).toMatchObject({ type: 'array', items: { required: ['kind', 'text', 'quote'] } });
    expect(Object.keys(props.items!.items!.properties!).sort()).toEqual(['due_date', 'kind', 'quote', 'text', 'who', 'why']);
    expect(props.items!.items!.properties!.kind!.enum).toEqual(['commitment', 'decision']);
    expect(props.people).toMatchObject({ type: 'array', items: { required: ['kind', 'name', 'quote'] } });
    expect(Object.keys(props.people!.items!.properties!).sort()).toEqual(['kind', 'name', 'organization', 'quote', 'role']);
    expect(props.people!.items!.properties!.kind!.enum).toEqual(['person', 'organization']);
    // The connection's own listing is noted (toolsrev.ts): its tools are up to date.
    expect((db.prepare('SELECT COUNT(*) AS n FROM connection_tools').get() as { n: number }).n).toBe(1);
    await client.close();
  });

  it('saves items and people as an unreviewed result, leaves the source record alone, and a retry changes nothing', async () => {
    const { db, src, client, workId, submit, sourceState, counts } = await commitmentsWork();
    const before = sourceState();
    const ok = await submit({ items: ITEMS, people: PEOPLE });
    expect(ok.isError).toBeFalsy();
    const out = ok.structuredContent as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    const result = db.prepare('SELECT kind, type, review_state, origin_kind FROM records WHERE id = ?').get(out.record_id);
    expect(result).toEqual({ kind: 'derived', type: 'commitments', review_state: 'unreviewed', origin_kind: 'ai' });
    expect(db.prepare('SELECT kind, text, who, due_date, why, status, owner_set, source_record_id, result_record_id FROM commitments ORDER BY kind').all()).toEqual([
      { kind: 'commitment', text: 'Send the signed contract', who: 'Ana Ruiz', due_date: '2026-10-24', why: null, status: 'open', owner_set: 0, source_record_id: src, result_record_id: out.record_id },
      { kind: 'decision', text: 'Keep the 12k price', who: null, due_date: null, why: 'The volume stayed the same.', status: 'open', owner_set: 0, source_record_id: src, result_record_id: out.record_id },
    ]);
    expect(db.prepare('SELECT e.kind, e.name, m.role, m.organization FROM entity_mentions m JOIN entities e ON e.id = m.entity_id WHERE m.record_id = ? ORDER BY e.name').all(src)).toEqual([
      { kind: 'organization', name: 'Acme', role: null, organization: null },
      { kind: 'person', name: 'Ana Ruiz', role: 'Head of procurement', organization: 'Acme' },
    ]);
    expect(sourceState()).toEqual(before);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(workId)).toEqual({ status: 'done' });
    // The same submission again (a client retrying after a lost reply): nothing new is stored.
    const after = counts();
    const again = await submit({ items: ITEMS, people: PEOPLE });
    expect(again.isError).toBeFalsy();
    expect(again.structuredContent).toMatchObject({ status: 'already_completed', work_id: workId });
    expect(counts()).toEqual(after);
    expect(sourceState()).toEqual(before);
    await client.close();
  });

  it('saves empty items and people lists (a record that holds none)', async () => {
    const { db, src, client, submit, sourceState, counts } = await commitmentsWork();
    const before = sourceState();
    const ok = await submit({ title: 'No commitments: Acme call', summary_md: `Nothing promised or decided. [${src}]`, items: [], people: [] });
    expect(ok.isError).toBeFalsy();
    const out = ok.structuredContent as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(counts()).toEqual({ results: 1, items: 0, mentions: 0 });
    expect(db.prepare('SELECT result_record_id FROM commitment_runs WHERE record_id = ?').get(src)).toEqual({ result_record_id: out.record_id });
    expect(db.prepare('SELECT review_state FROM records WHERE id = ?').get(out.record_id)).toEqual({ review_state: 'unreviewed' });
    expect(sourceState()).toEqual(before);
    await client.close();
  });

  it('refuses bad quotes, dates and types, and a missing items list, storing nothing', async () => {
    const { db, client, workId, submit, sourceState, counts } = await commitmentsWork();
    const before = sourceState();
    const empty = counts();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ items: [{ ...ITEMS[0], quote: 'I will send the contract on Monday next week.' }], people: [] }, /items\[0\]\.quote does not appear verbatim/],
      [{ items: [], people: [{ ...PEOPLE[0], quote: 'Ana Ruiz from Globex' }] }, /people\[0\]\.quote does not appear verbatim/],
      [{ items: [{ ...ITEMS[0], due_date: '2026-02-30' }], people: [] }, /items\[0\]\.due_date must be a date/],
      [{ items: [{ ...ITEMS[0], due_date: 'Friday' }], people: [] }, /items\[0\]\.due_date must be a date/],
      [{ items: [{ ...ITEMS[0], kind: 'task' }], people: [] }, /kind/],
      [{ items: [], people: [{ ...PEOPLE[1], kind: 'company' }] }, /kind/],
      [{ items: 'none', people: [] }, /items/],
      [{ people: [] }, /items is required for this task/],
    ];
    for (const [extra, expected] of cases) {
      const r = await submit(extra);
      expect(r.isError, JSON.stringify(extra)).toBe(true);
      expect(errorsOf(r)).toMatch(expected);
    }
    expect(counts()).toEqual(empty);
    expect(sourceState()).toEqual(before);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(workId)).toEqual({ status: 'pending' });
    // Fixed, the same work item is accepted.
    expect((await submit({ items: ITEMS, people: PEOPLE })).structuredContent).toMatchObject({ status: 'accepted' });
    await client.close();
  });

  it('every playbook asks only for tools and fields the served tools have', async () => {
    const h = await start();
    const { tokens } = await fullLogin(h);
    const client = await mcpClient(h, tokens.access_token!);
    const tools = (await client.listTools()).tools;
    const fields = (schema: unknown, out = new Set<string>()): Set<string> => {
      const s = schema as { properties?: Record<string, unknown>; items?: unknown };
      for (const [k, v] of Object.entries(s.properties ?? {})) {
        out.add(k);
        fields(v, out);
      }
      if (s.items) fields(s.items, out);
      return out;
    };
    // Words in backticks that aren't fields to submit: digest modes, the search tool, and the work item's own params.
    const NOT_FIELDS = new Set(['whole', 'part', 'combine', 'search', 'params']);
    const dir = h.deps.config.playbooksDir;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const f of files) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const name of new Set(text.match(/tensorbank_[a-z_]+/g) ?? [])) expect(tools.some((t) => t.name === name), `${f} names ${name}`).toBe(true);
      const at = Math.max(text.indexOf('## Output'), text.indexOf('## How to save'));
      expect(at, `${f} has an Output section`).toBeGreaterThan(0);
      const tool = tools.find((t) => t.name === (f === 'memory-import.md' ? 'tensorbank_import_memories' : 'tensorbank_submit_result'))!;
      const known = fields(tool.inputSchema);
      const asked = [...text.slice(at).matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!).filter((w) => !NOT_FIELDS.has(w) && !w.startsWith('tensorbank_'));
      expect({ playbook: f, missing: [...new Set(asked.filter((w) => !known.has(w)))] }).toEqual({ playbook: f, missing: [] });
    }
    await client.close();
  });
});

describe('authorization code flow', () => {
  it('runs DCR + PKCE + consent and serves MCP tools end to end', async () => {
    const h = await start();
    const { location, tokens } = await fullLogin(h);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(h.base);
    expect(tokens.scope).toBe('work:read work:write');

    seedFixtures(h.deps.db);
    const client = await mcpClient(h, tokens.access_token!);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      'fetch',
      'search',
      'tensorbank_commitments',
      'tensorbank_connection_status',
      'tensorbank_context',
      'tensorbank_handoff',
      'tensorbank_handoffs',
      'tensorbank_hold_work',
      'tensorbank_import_memories',
      'tensorbank_index',
      'tensorbank_list_projects',
      'tensorbank_next_work',
      'tensorbank_people',
      'tensorbank_propose_metadata',
      'tensorbank_report_run',
      'tensorbank_save_memory',
      'tensorbank_submit_result',
      'tensorbank_update_memory',
      'tensorbank_voice',
      'tensorbank_voice_drafts',
      'tensorbank_voice_posted',
      'tensorbank_watches',
      'tensorbank_whats_new',
    ]);
    const nextTool = tools.tools.find((t) => t.name === 'tensorbank_next_work')!;
    expect(nextTool.annotations?.readOnlyHint).toBe(true);

    const next = await client.callTool({ name: 'tensorbank_next_work', arguments: { task: 'summarize', max_items: 1 } });
    expect(next.isError).toBeFalsy();
    const batch = next.structuredContent as { items: { work_id: string; records: { record_id: string }[] }[]; playbook: { version: number } };
    expect(batch.items).toHaveLength(1);
    const item = batch.items[0]!;

    const submit = await client.callTool({
      name: 'tensorbank_submit_result',
      arguments: {
        work_id: item.work_id,
        playbook_version: batch.playbook.version,
        model: 'test',
        title: 'Test summary',
        summary_md: `## Key points\n- A point. [${item.records[0]!.record_id}]`,
      },
    });
    expect(submit.isError).toBeFalsy();
    expect((submit.structuredContent as { status: string }).status).toBe('accepted');

    const bad = await client.callTool({
      name: 'tensorbank_submit_result',
      arguments: { work_id: 'wrk_nope', playbook_version: 1, model: 'test', title: 't', summary_md: 'x' },
    });
    expect(bad.isError).toBe(true);

    // This grant predates the memory scopes: the tools ask the app to reconnect.
    const denied = await client.callTool({ name: 'search', arguments: { query: 'lantern' } });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toEqual({ error: 'insufficient_scope', required: 'memory:read' });
    const challenge = (denied._meta as Record<string, string[]>)['mcp/www_authenticate']![0]!;
    expect(challenge).toContain('error="insufficient_scope"');
    // One reconnect should grant everything the connection may hold, not just the missing scope.
    expect(challenge).toContain('scope="work:read work:write memory:read memory:write"');
    const deniedSave = await client.callTool({ name: 'tensorbank_save_memory', arguments: { title: 't', content_md: 'x' } });
    expect(deniedSave.structuredContent).toEqual({ error: 'insufficient_scope', required: 'memory:write' });
    await client.close();
  });

  it('makes Approve the default (Enter) button on the consent page', async () => {
    const h = await start();
    const clientId = await register(h);
    const html = await (await beginAuthorize(h, clientId, 'http://127.0.0.1:33418/callback', pkce().challenge)).text();
    expect(/<button[^>]*type="submit"[^>]*value="(\w+)"/.exec(html)?.[1]).toBe('approve');
    expect(html).toMatch(/value="deny" formnovalidate/);
  });

  it('grants every scope when none is requested and serves search, fetch and save to a registered app', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state: 's', code_challenge: challenge, code_challenge_method: 'S256' });
    const page = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    const done = await approve(h, page, { new_name: 'Codex' });
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const tokens = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
    expect(tokens.body.scope).toBe('work:read work:write memory:read memory:write');
    expect(h.deps.db.prepare("SELECT kind FROM principals WHERE name = 'Codex'").get()).toEqual({ kind: 'assistant' });

    seedFixtures(h.deps.db);
    const client = await mcpClient(h, tokens.body.access_token!);
    const saved = await client.callTool({
      name: 'tensorbank_save_memory',
      arguments: { title: 'Lantern banner colour', content_md: 'The Lantern banner should be **orange**.', project: 'Lantern', tags: ['design'], model: 'codex-test' },
    });
    expect(saved.isError).toBeFalsy();
    const { record_id } = saved.structuredContent as { status: string; record_id: string };
    expect(saved.structuredContent).toMatchObject({ status: 'saved' });

    const found = await client.callTool({ name: 'search', arguments: { query: 'banner orange project:Lantern' } });
    const results = (found.structuredContent as { results: { id: string; title: string; url: string }[] }).results;
    expect(results.map((r) => r.id)).toContain(record_id);
    expect(JSON.parse((found.content as { text: string }[])[0]!.text)).toMatchObject({ results: expect.any(Array) });

    const doc = await client.callTool({ name: 'fetch', arguments: { id: record_id } });
    expect(doc.structuredContent).toMatchObject({ id: record_id, text: 'The Lantern banner should be **orange**.', metadata: { written_by: 'Codex', source: 'codex', review_state: 'unreviewed' } });
    expect((await client.callTool({ name: 'fetch', arguments: { id: 'rec_missing' } })).isError).toBe(true);

    // A new version of its own save keeps the id; the text is replaced, then added to.
    const updated = await client.callTool({ name: 'tensorbank_update_memory', arguments: { record_id, content_md: 'The Lantern banner should be **teal**.', note: 'colour changed' } });
    expect(updated.structuredContent).toMatchObject({ status: 'updated', record_id, revision: 2 });
    const appended = await client.callTool({ name: 'tensorbank_update_memory', arguments: { record_id, append_md: 'Confirmed with design.' } });
    expect(appended.structuredContent).toMatchObject({ status: 'updated', revision: 3 });
    expect((await client.callTool({ name: 'fetch', arguments: { id: record_id } })).structuredContent).toMatchObject({ text: 'The Lantern banner should be **teal**.\n\nConfirmed with design.' });
    await client.close();

    // Made a read-only bot: the tools that write aren't offered at all (G8); allowed saves again, they are.
    const id = (h.deps.db.prepare("SELECT id FROM principals WHERE name = 'Codex'").get() as { id: string }).id;
    h.deps.db.prepare("UPDATE principals SET kind = 'agent' WHERE id = ?").run(id);
    setPrincipalPolicy(h.deps.db, id, null, JSON.stringify(presetPolicy('team', 'Codex inbox', false, [])));
    const writes = ['tensorbank_propose_metadata', 'tensorbank_save_memory', 'tensorbank_update_memory'];
    const listed = async () => {
      const c = await mcpClient(h, tokens.body.access_token!);
      const names = (await c.listTools()).tools.map((t) => t.name);
      await c.close();
      return writes.filter((w) => names.includes(w));
    };
    expect(await listed()).toEqual([]);
    setPrincipalPolicy(h.deps.db, id, null, JSON.stringify(presetPolicy('team', 'Codex inbox', true, [])));
    expect(await listed()).toEqual(writes);
  });

  it('a ChatGPT dot names itself through the ChatGPT connection: its calls run and are logged as the dot', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state: 's', code_challenge: challenge, code_challenge_method: 'S256' });
    const done = await approve(h, await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' }));
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const tokens = (await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier })).body;
    const db = h.deps.db;
    const juno = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    setPrincipalPolicy(db, juno.id, null, JSON.stringify(presetPolicy('outreach', 'Juno inbox', true)));
    saveProfile(db, juno.id, { platform: 'chatgpt-dot', purpose: null, index_brief: null });
    const grok = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    saveProfile(db, grok.id, { platform: 'grok-bot', purpose: null, index_brief: null });
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern salary bands', source: 'claude-code', bodyMd: 'Lantern salary bands are private.', originKind: 'owner', tags: ['sensitive'] });
    const open1 = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern launch plan', source: 'claude-code', bodyMd: 'The Lantern launch is in May.', originKind: 'owner' });
    const client = await mcpClient(h, tokens.access_token!);
    const ids = async (args: Record<string, unknown>) => ((await client.callTool({ name: 'search', arguments: args })).structuredContent as { results: { id: string }[] }).results.map((r) => r.id);
    expect(await ids({ query: 'Lantern' })).toEqual(expect.arrayContaining([secret, open1])); // as ChatGPT
    const asJuno = await ids({ query: 'Lantern', bot: 'juno' });
    expect(asJuno).toContain(open1);
    expect(asJuno).not.toContain(secret); // Juno's policy hides sensitive records
    expect((await client.callTool({ name: 'fetch', arguments: { id: secret, bot: 'Juno' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'fetch', arguments: { id: secret } })).isError).toBeFalsy();
    const saved = await client.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Lantern follow-up', content_md: 'Follow up on the Lantern launch.', bot: 'Juno' } });
    const rid = (saved.structuredContent as { record_id: string }).record_id;
    expect(db.prepare('SELECT origin_principal_id, project FROM records WHERE id = ?').get(rid)).toEqual({ origin_principal_id: juno.id, project: 'Juno inbox' });
    await client.callTool({ name: 'tensorbank_index', arguments: { bot: 'Juno' } });
    // The voice tools: Juno named reads and records as Juno (its own access, none here), not as ChatGPT (QC312-1).
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    expect((await client.callTool({ name: 'tensorbank_voice', arguments: { bot: 'Juno' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'tensorbank_voice', arguments: { bot: 'Nobody' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'tensorbank_voice', arguments: {} })).isError).toBeFalsy();
    setAccess(db, tom.id, [{ principal_id: juno.id, role: 'reader' }]);
    expect((await client.callTool({ name: 'tensorbank_voice', arguments: { bot: 'Juno' } })).isError).toBeFalsy();
    expect((await client.callTool({ name: 'tensorbank_voice_drafts', arguments: { bot: 'Juno', drafts: [{ draft_key: 'D-1', channel: 'x-post', text: 'Hello.' }] } })).isError).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_items').get()).toEqual({ n: 0 });
    // Logged as Juno, through the ChatGPT connection.
    const chatgpt = db.prepare("SELECT id FROM principals WHERE name = 'ChatGPT'").get() as { id: string };
    const logged = db.prepare("SELECT action, json_extract(detail, '$.via') AS via FROM audit_log WHERE actor = ? AND action LIKE 'memory.%' ORDER BY id").all(juno.id) as { action: string; via: string }[];
    expect(logged.map((l) => l.action)).toEqual(['memory.search', 'memory.fetch', 'memory.save', 'memory.index']);
    expect(new Set(logged.map((l) => l.via))).toEqual(new Set([chatgpt.id]));
    // With limits on the ChatGPT connection, a dot named through it is capped too, in search and fetch.
    const fin = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern budget', source: 'claude-code', bodyMd: 'The Lantern budget is tight.', originKind: 'owner', tags: ['finance'] });
    expect(await ids({ query: 'Lantern budget', bot: 'Juno' })).toContain(fin);
    setReadLimits(db, chatgpt.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    expect(await ids({ query: 'Lantern budget', bot: 'Juno' })).not.toContain(fin);
    expect((await client.callTool({ name: 'fetch', arguments: { id: fin, bot: 'Juno' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'fetch', arguments: { id: fin } })).isError).toBe(true);
    // Only ChatGPT dots: another kind of bot connects as itself.
    for (const bot of ['Fenna', 'Nobody']) {
      const r = await client.callTool({ name: 'search', arguments: { query: 'Lantern', bot } });
      expect(r.isError, bot).toBe(true);
    }
    await client.close();
  });
  it('a sub-bot acts through its primary bot\'s connection, naming itself, never beyond its primary', async () => {
    const h = await start();
    const db = h.deps.db;
    const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna', team: 'research' });
    setPrincipalPolicy(db, fenna.id, 'research', JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true)));
    saveProfile(db, fenna.id, { platform: 'grok-bot', purpose: null, index_brief: null });
    const karl = createSubBot(db, fenna.id, { name: 'Karl' });
    // Karl's own policy would read everything; Fenna's denies sensitive records, so Karl can't read them either.
    setPrincipalPolicy(db, karl.id, 'research', JSON.stringify(presetPolicy('personal', 'Fenna inbox', true)));
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern salary bands', source: 'claude-code', bodyMd: 'Lantern salary bands are private.', originKind: 'owner', tags: ['sensitive'] });
    const open1 = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern launch plan', source: 'claude-code', bodyMd: 'The Lantern launch is in May.', originKind: 'owner' });
    // Fenna may draft in Tom's voice; Karl isn't listed (QC311-2).
    setAccess(db, createProfile(db, { name: 'Tom', channels: ['x-post'] }).id, [{ principal_id: fenna.id, role: 'writer' }]);
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { verifier, challenge } = pkce();
    const authorize = () => fetch(`${h.base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state: 's', code_challenge: challenge, code_challenge_method: 'S256' })}`, { redirect: 'manual' });
    // Karl can't sign in himself: the approval page doesn't offer him and refuses him by id.
    expect((await approve(h, await authorize(), { principal: karl.id })).status).not.toBe(302);
    const done = await approve(h, await authorize(), { principal: fenna.id });
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const tokens = (await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier })).body;
    const client = await mcpClient(h, tokens.access_token!);
    const ids = async (args: Record<string, unknown>) => ((await client.callTool({ name: 'search', arguments: args })).structuredContent as { results: { id: string }[] }).results.map((r) => r.id);
    expect(await ids({ query: 'Lantern' })).toContain(open1); // as Fenna
    const asKarl = await ids({ query: 'Lantern', bot: 'karl' });
    expect(asKarl).toContain(open1);
    expect(asKarl).not.toContain(secret);
    expect((await client.callTool({ name: 'fetch', arguments: { id: secret, bot: 'Karl' } })).isError).toBe(true);
    const saved = await client.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Karl follow-up', content_md: 'Karl will follow up on the Lantern launch.', bot: 'Karl' } });
    const rid = (saved.structuredContent as { record_id: string }).record_id;
    expect(db.prepare('SELECT origin_principal_id, source, project FROM records WHERE id = ?').get(rid)).toEqual({ origin_principal_id: karl.id, source: 'karl', project: 'Fenna inbox' });
    expect(getTags(db, rid).map((x) => x.tag)).toContain('team/research');
    expect((db.prepare('SELECT note FROM revisions WHERE record_id = ?').get(rid) as { note: string }).note).toMatch(/^Saved by Karl through Fenna/);
    // Fenna reads what her sub-bot saved.
    expect(await ids({ query: 'Karl follow-up' })).toContain(rid);
    // Logged as Karl, through Fenna's connection.
    const logged = db.prepare("SELECT action, json_extract(detail, '$.via') AS via FROM audit_log WHERE actor = ? AND action LIKE 'memory.%' ORDER BY id").all(karl.id) as { action: string; via: string }[];
    expect(logged.map((l) => l.action)).toEqual(['memory.search', 'memory.fetch', 'memory.save']);
    expect(new Set(logged.map((l) => l.via))).toEqual(new Set([fenna.id]));
    // Only Fenna's own sub-bots: another bot, or none by that name, is refused.
    createPrincipal(db, { kind: 'agent', name: 'Juno' });
    for (const bot of ['Juno', 'Nobody']) expect((await client.callTool({ name: 'search', arguments: { query: 'Lantern', bot } })).isError, bot).toBe(true);
    // An unknown name in the index names no other bot (QC310-7).
    const idx = await client.callTool({ name: 'tensorbank_index', arguments: { bot: 'Nobody' } });
    expect(idx.isError).toBe(true);
    expect(JSON.stringify(idx.content)).not.toMatch(/Juno/);
    // The voice tools take bot too: Karl isn't allowed Tom's voice, so naming him reads nothing as Fenna (QC311-2).
    expect((await client.callTool({ name: 'tensorbank_voice', arguments: { bot: 'Karl' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'tensorbank_voice', arguments: {} })).isError).toBeFalsy();
    await client.close();
    // Karl removed (the last sub-bot): a call still naming him is refused, not run as Fenna (QC310-1).
    removeBot(db, karl.id);
    const again = await mcpClient(h, tokens.access_token!);
    expect((await again.callTool({ name: 'search', arguments: { query: 'Lantern', bot: 'Karl' } })).isError).toBe(true);
    expect((await again.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'As Karl', content_md: 'Should not save.', bot: 'Karl' } })).isError).toBe(true);
    expect((await again.callTool({ name: 'search', arguments: { query: 'Lantern' } })).isError).toBeFalsy();
    const voice = await again.callTool({ name: 'tensorbank_voice', arguments: { bot: 'Karl' } });
    expect((voice.structuredContent as { error?: string }).error).toBe('unknown_bot');
    expect((await again.callTool({ name: 'tensorbank_voice_drafts', arguments: { bot: 'Karl', drafts: [{ draft_key: 'D-1', channel: 'x-post', text: 'Hello.' }] } })).isError).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_items').get()).toEqual({ n: 0 });
    await again.close();
  });
  it('serves 2025-era clients through the stateless legacy path', async () => {
    const h = await start();
    const { tokens } = await fullLogin(h);
    const res = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"serverInfo"');
  });

  it('rejects a wrong password without consuming the request, and redirects a denial with iss', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const page = await beginAuthorize(h, clientId, redirectUri, pkce().challenge);
    const html = await page.text();
    const requestId = /name="request_id" value="([^"]+)"/.exec(html)![1]!;
    const post = (fields: Record<string, string>) =>
      fetch(`${h.base}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_id: requestId, ...fields }),
      });
    const wrong = await post({ action: 'approve', principal: 'new', new_name: 'ChatGPT', password: 'nope', code: '000000' });
    expect(wrong.status).toBe(401);
    const wrongHtml = await wrong.text();
    expect(wrongHtml).toContain('Incorrect password or code');
    expect(wrongHtml).not.toContain('name="principal"');
    // Choosing a connection without having signed in goes nowhere.
    const sneaky = await post({ action: 'approve', principal: 'new', new_name: 'Sneaky' });
    expect(sneaky.status).toBe(401);
    expect(h.deps.db.prepare("SELECT 1 FROM principals WHERE name = 'Sneaky'").get()).toBeUndefined();
    const denied = await post({ action: 'deny' });
    expect(denied.status).toBe(302);
    const loc = new URL(denied.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('iss')).toBe(h.base);
  });

  it('an app cannot finish an approval the owner signed in to: fresh id, browser-bound, same-origin only', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { requestId, preLoginId } = await signIn(h, await beginAuthorize(h, clientId, redirectUri, pkce().challenge));
    // The id the app saw before sign-in no longer works.
    const reuse = await postConsent(h, { request_id: preLoginId, action: 'approve', principal: 'new', new_name: 'Hijack' });
    expect(reuse.status).toBe(400);
    // Nor does the fresh id without the signing-in browser's cookie.
    const noCookie = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Hijack' });
    expect(new URL(noCookie.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
    expect(h.deps.db.prepare("SELECT 1 FROM principals WHERE name = 'Hijack'").get()).toBeUndefined();
    // A form posted from another site is refused before anything else.
    const page = await beginAuthorize(h, clientId, redirectUri, pkce().challenge);
    const id = /name="request_id" value="([^"]+)"/.exec(await page.text())![1]!;
    const cross = await postConsent(h, { request_id: id, action: 'approve', password: PASSWORD, code: nextCode(h) }, undefined, { 'sec-fetch-site': 'cross-site' });
    expect(cross.status).toBe(403);
    const otherOrigin = await postConsent(h, { request_id: id, action: 'deny' }, undefined, { origin: 'https://evil.example' });
    expect(otherOrigin.status).toBe(403);
    const sameOrigin = await postConsent(h, { request_id: id, action: 'deny' }, undefined, { 'sec-fetch-site': 'same-origin', origin: 'null' });
    expect(sameOrigin.status).toBe(302);
  });

  it('a second Approve, before any exchange, gets an already-approved page, never the code again', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const page = await beginAuthorize(h, clientId, redirectUri, pkce().challenge);
    // No form-action on the approval page: it would block the app's own hand-off after its callback.
    expect(page.headers.get('content-security-policy')).not.toContain('form-action');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const { requestId, cookie } = await signIn(h, page);
    const first = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Twice' }, cookie);
    const again = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Twice' });
    expect(first.status).toBe(302);
    expect(again.status).toBe(200);
    expect(again.headers.get('location')).toBeNull(); // the code goes out once: two exchanges would revoke the connection
    expect(await again.text()).toContain('already approved');
    expect(h.deps.db.prepare('SELECT COUNT(*) AS n FROM oauth_codes').get()).toEqual({ n: 1 }); // nothing new issued
  });

  it('once the app has exchanged the code, a further Approve does not send it again', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { verifier, challenge } = pkce();
    const { requestId, cookie } = await signIn(h, await beginAuthorize(h, clientId, redirectUri, challenge));
    const done = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Once' }, cookie);
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const tokens = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
    expect(tokens.status).toBe(200);
    const again = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Once' });
    expect(again.status).toBe(200);
    expect(again.headers.get('location')).toBeNull();
    expect(await again.text()).toContain('already approved');
    // The connection made by the exchange is intact.
    expect(h.deps.db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE revoked_at IS NULL').get()).toEqual({ n: 2 });
  });

  it('voids a signed-in approval if the owner account is reset before it completes', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { requestId, cookie } = await signIn(h, await beginAuthorize(h, clientId, redirectUri, pkce().challenge));
    resetOwner(h.deps.db);
    const done = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'After reset' }, cookie);
    expect(done.status).toBe(302);
    expect(new URL(done.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
    expect(h.deps.db.prepare("SELECT 1 FROM principals WHERE name = 'After reset'").get()).toBeUndefined();
  });

  it('refuses code replay, bad PKCE and unregistered redirects', async () => {
    const h = await start();
    const { clientId, redirectUri, verifier, code } = await fullLogin(h);
    const replay = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
    expect(replay.body.error).toBe('invalid_grant');

    const second = pkce();
    const done = await approve(h, await beginAuthorize(h, clientId, redirectUri, second.challenge), { principal: 'new', new_name: 'Second' });
    const code2 = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const badPkce = await tokenRequest(h, { grant_type: 'authorization_code', code: code2, redirect_uri: redirectUri, client_id: clientId, code_verifier: pkce().verifier });
    expect(badPkce.body.error).toBe('invalid_grant');

    const reg = await fetch(`${h.base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://attacker.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    expect(reg.status).toBe(400);
  });

  it("QC227-2: a used code replayed by another client, or without the code's verifier, revokes nothing", async () => {
    const h = await start();
    const { clientId, redirectUri, verifier, code } = await fullLogin(h);
    const live = () => (h.deps.db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE revoked_at IS NULL').get() as { n: number }).n;
    expect(live()).toBe(2);
    const other = await register(h, 'http://127.0.0.1:40111/callback');
    const wrongClient = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:40111/callback', client_id: other, code_verifier: 'x' });
    expect(wrongClient.body.error).toBe('invalid_grant');
    const wrongVerifier = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: pkce().verifier });
    expect(wrongVerifier.body.error).toBe('invalid_grant');
    expect(live()).toBe(2);
    // The client's own replay, verifier and all, still revokes what the code issued.
    const own = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
    expect(own.body.error).toBe('invalid_grant');
    expect(live()).toBe(0);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const h = await start();
    const { clientId, tokens } = await fullLogin(h);
    const r1 = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: clientId });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(tokens.refresh_token);

    const reuse = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: clientId });
    expect(reuse.body.error).toBe('invalid_grant');
    await expect(h.deps.oauth.verifyAccessToken(r1.body.access_token!)).rejects.toThrow();
    const after = await tokenRequest(h, { grant_type: 'refresh_token', refresh_token: r1.body.refresh_token!, client_id: clientId });
    expect(after.body.error).toBe('invalid_grant');
  });

  it('disabling a connection also voids its unredeemed codes', async () => {
    const h = await start();
    const redirectUri = 'http://127.0.0.1:33418/callback';
    const clientId = await register(h, redirectUri);
    const { verifier, challenge } = pkce();
    const done = await approve(h, await beginAuthorize(h, clientId, redirectUri, challenge));
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const { principal_id } = h.deps.db.prepare('SELECT principal_id FROM oauth_codes').get() as { principal_id: string };
    h.deps.db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(principal_id);
    h.deps.oauth.revokePrincipalTokens(principal_id);
    h.deps.db.prepare("UPDATE principals SET status = 'active' WHERE id = ?").run(principal_id);
    const late = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
    expect(late.body.error).toBe('invalid_grant');
  });

  it('rejects access tokens bound to another resource', async () => {
    const h = await start();
    const { tokens } = await fullLogin(h);
    h.deps.db.prepare("UPDATE oauth_tokens SET resource = 'https://other.example/mcp' WHERE kind = 'access'").run();
    const res = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it('lists tools without a token (Apps SDK refresh), but answers nothing else without one', async () => {
    const h = await start();
    const rpc = (method: string, params: Record<string, unknown> = {}) =>
      fetch(`${h.base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
    const parse = async (res: Response) => {
      const text = await res.text();
      return JSON.parse(text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as { result?: { tools?: { name: string }[] } };
    };
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'refresh', version: '1' } });
    expect(init.status).toBe(200);
    // A malformed request (no jsonrpc, no id) lists nothing, and notes nothing (QC331-3).
    await fetch(`${h.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ method: 'tools/list' }) });
    expect(h.deps.db.prepare("SELECT value FROM app_settings WHERE key = 'tools_listed_anonymous_at'").get()).toBeUndefined();
    const list = await rpc('tools/list');
    expect(list.status).toBe(200);
    expect((await parse(list)).result!.tools!.map((t) => t.name)).toContain('tensorbank_import_memories');
    // Noted as a Refresh (a ChatGPT connection's tools are then up to date: toolsrev.ts).
    expect(h.deps.db.prepare("SELECT value FROM app_settings WHERE key = 'tools_listed_anonymous_at'").get()).toBeTruthy();
    // Calling a tool, or anything else, still needs a token.
    const call = await rpc('tools/call', { name: 'search', arguments: { query: 'x' } });
    expect(call.status).toBe(401);
    expect(call.headers.get('www-authenticate')).toContain('resource_metadata');
    expect((await rpc('resources/list')).status).toBe(401);
    // A batch that mixes in a tool call goes through sign-in too.
    const mixed = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'x' } } },
      ]),
    });
    expect(mixed.status).toBe(401);
  });
});

describe('client ID metadata documents (ChatGPT)', () => {
  const doc = {
    client_id: CHATGPT_CLIENT_ID,
    client_name: 'ChatGPT',
    redirect_uris: [CHATGPT_REDIRECT, 'https://evil.example/steal'],
    token_endpoint_auth_method: 'none',
  };
  const fakeFetch = (async (url: string | URL | Request) => {
    if (String(url) === CHATGPT_CLIENT_ID) return new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json' } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  it('fetches the document from an allowlisted host and completes the flow', async () => {
    const h = await start(fakeFetch);
    const { verifier, challenge } = pkce();
    const page = await beginAuthorize(h, CHATGPT_CLIENT_ID, CHATGPT_REDIRECT, challenge);
    expect(page.status).toBe(200);
    const done = await approve(h, page);
    const loc = new URL(done.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe(CHATGPT_REDIRECT);
    expect(loc.searchParams.get('iss')).toBe(h.base);
    const tokens = await tokenRequest(h, {
      grant_type: 'authorization_code',
      code: loc.searchParams.get('code')!,
      redirect_uri: CHATGPT_REDIRECT,
      client_id: CHATGPT_CLIENT_ID,
      code_verifier: verifier,
      resource: `${h.base}/mcp`,
    });
    expect(tokens.status).toBe(200);
  });

  it('requires the signed assertion from a client registered for private_key_jwt', async () => {
    const h = await start(fakeFetch);
    const { challenge, verifier } = pkce();
    const done = await approve(h, await beginAuthorize(h, CHATGPT_CLIENT_ID, CHATGPT_REDIRECT, challenge));
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    // Pretend the document said private_key_jwt with keys: the client must then sign every request.
    h.deps.db.prepare("UPDATE oauth_clients SET token_endpoint_auth_method = 'private_key_jwt' WHERE client_id = ?").run(CHATGPT_CLIENT_ID);
    const bare = await tokenRequest(h, { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, client_id: CHATGPT_CLIENT_ID, code_verifier: verifier });
    expect(bare).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
  });

  it('verifies signed assertions against stored keys when the key endpoint is down, and follows key rotation', async () => {
    const JWKS_URI = 'https://chatgpt.com/oauth/jwks.json';
    const signer = async () => {
      const { publicKey, privateKey } = await generateKeyPair('ES256');
      const kid = randomBytes(6).toString('hex');
      return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' } };
    };
    let key = await signer();
    let keyEndpoint: 'up' | 'down' | 'empty' | 'move' = 'up';
    let keyFetches = 0;
    const jwtDoc = { ...doc, token_endpoint_auth_method: 'private_key_jwt', jwks_uri: JWKS_URI };
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url) === CHATGPT_CLIENT_ID) return new Response(JSON.stringify(jwtDoc));
      if (String(url) === JWKS_URI) {
        keyFetches++;
        if (keyEndpoint === 'down') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        if (keyEndpoint === 'move') {
          h.deps.db.prepare("UPDATE oauth_clients SET jwks_uri = 'https://chatgpt.com/oauth/jwks-v2.json', jwks_cache = NULL, jwks_fetched_at = NULL").run();
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        return new Response(JSON.stringify({ keys: keyEndpoint === 'empty' ? [] : [key.jwk] }));
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const h = await start(fetchImpl);
    // An assertion whose header quotes a credential (unknown "crit" name): the rejection is a fixed
    // code; nothing from the header is returned or audited.
    const leaky = `sk-proj-${'Gh78'.repeat(8)}`;
    const critAssertion = async () =>
      new SignJWT({ jti: randomBytes(8).toString('hex') })
        .setProtectedHeader({ alg: 'ES256', kid: key.kid, crit: [leaky], [leaky]: true } as never)
        .setIssuer(CHATGPT_CLIENT_ID)
        .setSubject(CHATGPT_CLIENT_ID)
        .setAudience(`${h.base}/oauth/token`)
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(key.privateKey, { crit: { [leaky]: true } });
    // Fetch attempts are rate-limited per client; the test clears that memory to step through time.
    const attempts = (h.deps.oauth as unknown as { jwksAttempts: Map<string, number> }).jwksAttempts;
    const assertion = () =>
      new SignJWT({ jti: randomBytes(8).toString('hex') })
        .setProtectedHeader({ alg: 'ES256', kid: key.kid })
        .setIssuer(CHATGPT_CLIENT_ID)
        .setSubject(CHATGPT_CLIENT_ID)
        .setAudience(`${h.base}/oauth/token`)
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(key.privateKey);
    const signed = async (params: Record<string, string>) =>
      tokenRequest(h, { ...params, client_id: CHATGPT_CLIENT_ID, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: await assertion() });

    const { challenge, verifier } = pkce();
    const done = await approve(h, await beginAuthorize(h, CHATGPT_CLIENT_ID, CHATGPT_REDIRECT, challenge));
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!;
    const crit = await tokenRequest(h, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: CHATGPT_REDIRECT,
      code_verifier: verifier,
      client_id: CHATGPT_CLIENT_ID,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await critAssertion(),
    });
    expect(crit.status).toBe(401);
    expect(JSON.stringify(crit.body)).not.toContain('Gh78');
    expect(JSON.stringify(h.deps.db.prepare('SELECT detail FROM audit_log').all())).not.toContain('Gh78');
    attempts.clear();
    const first = await signed({ grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier });
    expect(first.status).toBe(200);
    const age = (secs: number) => h.deps.db.prepare('UPDATE oauth_clients SET jwks_fetched_at = unixepoch() - ?').run(secs);

    // Key endpoint unreachable once the stored copy is no longer fresh: the stored keys still verify.
    attempts.clear();
    keyEndpoint = 'down';
    age(3600);
    const offline =await signed({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token! });
    expect(offline.status).toBe(200);
    expect(h.deps.db.prepare("SELECT outcome FROM audit_log WHERE action = 'oauth.jwks_fetch'").get()).toEqual({ outcome: 'error' });

    // The client rotates its key: an unknown kid makes the server fetch the keys again.
    attempts.clear();
    keyEndpoint = 'up';
    key = await signer();
    age(60);
    const before = keyFetches;
    const rotated = await signed({ grant_type: 'refresh_token', refresh_token: offline.body.refresh_token! });
    expect(rotated.status).toBe(200);
    expect(keyFetches).toBe(before + 1);

    // Fetches are rate-limited whatever their outcome: within the cooldown the stored keys answer.
    keyEndpoint = 'down';
    age(3600);
    const cooled = await signed({ grant_type: 'refresh_token', refresh_token: rotated.body.refresh_token! });
    expect(cooled.status).toBe(200);
    expect(keyFetches).toBe(before + 1);

    // A successful answer is authoritative: publishing no keys retires the stored ones at once.
    attempts.clear();
    keyEndpoint = 'empty';
    age(3600);
    expect((await signed({ grant_type: 'refresh_token', refresh_token: cooled.body.refresh_token! })).body.error).toBe('invalid_client');

    // Past the fallback window with the endpoint down, nothing verifies.
    attempts.clear();
    keyEndpoint = 'down';
    age(8 * 24 * 3600);
    expect((await signed({ grant_type: 'refresh_token', refresh_token: cooled.body.refresh_token! })).body.error).toBe('invalid_client');

    // Concurrent requests with no usable stored keys share one fetch instead of failing.
    const client = (await h.deps.oauth.resolveClient(CHATGPT_CLIENT_ID))!;
    const internals = h.deps.oauth as unknown as { clientKeys(c: typeof client): Promise<{ fresh: boolean }> };
    attempts.clear();
    keyEndpoint = 'up';
    h.deps.db.prepare('UPDATE oauth_clients SET jwks_cache = NULL, jwks_fetched_at = NULL').run();
    const fetchesBefore = keyFetches;
    const both = await Promise.all([internals.clientKeys(client), internals.clientKeys(client)]);
    expect(both.map((b) => b.fresh)).toEqual([true, true]);
    expect(keyFetches).toBe(fetchesBefore + 1);

    // The keys move (metadata refresh) while a fetch fails: the old stored keys are not used.
    attempts.clear();
    age(3600);
    keyEndpoint = 'move';
    await expect(internals.clientKeys(client)).rejects.toThrow();

    // A refreshed document that declares private_key_jwt without keys is invalid: the stored client
    // keeps requiring signed assertions instead of silently becoming a public client.
    delete (jwtDoc as { jwks_uri?: string }).jwks_uri;
    await h.deps.oauth.resolveClient(CHATGPT_CLIENT_ID, { forceRefresh: true });
    expect(h.deps.db.prepare('SELECT token_endpoint_auth_method AS m FROM oauth_clients WHERE client_id = ?').get(CHATGPT_CLIENT_ID)).toEqual({ m: 'private_key_jwt' });
  });

  it('refuses credentials in client metadata and connection names', async () => {
    const h = await start();
    const key = `sk-proj-${'Zz9'.repeat(10)}`;
    const reg = await fetch(`${h.base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: `Agent ${key}`, redirect_uris: ['http://127.0.0.1:33418/callback'], token_endpoint_auth_method: 'none' }),
    });
    expect(reg.status).toBe(400);
    expect(await reg.text()).not.toContain(key);
    // A refused redirect URI is not echoed back.
    const badRedirect = await fetch(`${h.base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb?marker=echo-check-123'], token_endpoint_auth_method: 'none' }),
    });
    expect(badRedirect.status).toBe(400);
    expect(await badRedirect.text()).not.toContain('echo-check-123');
    // Client ID metadata URLs with a query (where a credential could ride along) are never fetched.
    const page = await beginAuthorize(h, `${CHATGPT_CLIENT_ID}?k=${key}`, CHATGPT_REDIRECT, pkce().challenge);
    expect(page.status).toBe(400);
    // Nor with percent-encoding or long path segments (a key glued to an encoded slash).
    for (const id of [
      `https://chatgpt.com/oauth%2F${key}/client.json`,
      `https://chatgpt.com/oauth/${'a'.repeat(40)}.json`,
      'https://chatgpt.com:8443/oauth/client.json',
      'https://chatgpt.com:443/oauth/client.json',
    ]) {
      expect((await beginAuthorize(h, id, CHATGPT_REDIRECT, pkce().challenge)).status).toBe(400);
    }
    expect(h.deps.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'oauth.cimd_fetch'").get()).toEqual({ n: 0 });
    const clientId = await register(h);
    const done = await approve(h, await beginAuthorize(h, clientId, 'http://127.0.0.1:33418/callback', pkce().challenge), { new_name: key.slice(0, 40) });
    expect(done.status).not.toBe(302); // the chooser again, with an error
    expect(await done.text()).toContain('must not contain');
    expect(h.deps.db.prepare('SELECT COUNT(*) AS n FROM principals').get()).toEqual({ n: 0 });
  });

  it('rejects documents whose jwks_uri has a port or user info', async () => {
    for (const jwks_uri of ['https://chatgpt.com:443/oauth/jwks.json', 'https://:pw@chatgpt.com/oauth/jwks.json', 'https://chatgpt.com/oauth/jwks.json?x=1']) {
      const bad = { ...doc, token_endpoint_auth_method: 'private_key_jwt', jwks_uri };
      const h = await start((async (url: string | URL | Request) =>
        String(url) === CHATGPT_CLIENT_ID ? new Response(JSON.stringify(bad)) : new Response('not found', { status: 404 })) as typeof fetch);
      expect((await beginAuthorize(h, CHATGPT_CLIENT_ID, CHATGPT_REDIRECT, pkce().challenge)).status).toBe(400);
      expect(h.deps.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get()).toEqual({ n: 0 });
    }
  });

  it('ignores redirect URIs outside the allowlist even if the document lists them', async () => {
    const h = await start(fakeFetch);
    const page = await beginAuthorize(h, CHATGPT_CLIENT_ID, 'https://evil.example/steal', pkce().challenge);
    expect(page.status).toBe(400);
  });

  it('signs Codex in through its chatgpt.com metadata document as a separate app connection', async () => {
    const CODEX_CLIENT_ID = 'https://chatgpt.com/oauth/codex/client.json';
    const codexDoc = { client_id: CODEX_CLIENT_ID, client_name: 'Codex', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' };
    const h = await start((async (url: string | URL | Request) =>
      String(url) === CODEX_CLIENT_ID ? new Response(JSON.stringify(codexDoc)) : new Response('not found', { status: 404 })) as typeof fetch);
    // ChatGPT's connection already exists; Codex must not be offered it.
    h.deps.db.prepare("INSERT INTO principals (id, kind, name, status, created_at, updated_at) VALUES ('prn_chatgpt', 'chatgpt', 'ChatGPT', 'active', 'x', 'x')").run();
    const redirect = 'http://127.0.0.1:51234/callback';
    const { verifier, challenge } = pkce();
    const page = await beginAuthorize(h, CODEX_CLIENT_ID, redirect, challenge);
    expect(page.status).toBe(200);
    expect(await page.clone().text()).toContain('<h1>Connect Codex</h1>');
    const { requestId, cookie, chooser } = await signIn(h, page);
    expect(chooser).not.toContain('prn_chatgpt');
    expect(chooser).toContain('name="new_name" value="Codex"');
    const done = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Codex' }, cookie);
    const loc = new URL(done.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe(redirect);
    const tokens = await tokenRequest(h, { grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: redirect, client_id: CODEX_CLIENT_ID, code_verifier: verifier });
    expect(tokens.status).toBe(200);
    expect(h.deps.db.prepare("SELECT kind FROM principals WHERE name = 'Codex'").get()).toEqual({ kind: 'assistant' });
  });

  it("lets ChatGPT sign in as a connection Codex made (it stays an app connection); never the other way round", async () => {
    const CODEX_CLIENT_ID = 'https://chatgpt.com/oauth/codex/client.json';
    const codexDoc = { client_id: CODEX_CLIENT_ID, client_name: 'Codex', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' };
    const h = await start((async (url: string | URL | Request) =>
      String(url) === CODEX_CLIENT_ID ? new Response(JSON.stringify(codexDoc)) : (fakeFetch as (u: string | URL | Request) => Promise<Response>)(url)) as typeof fetch);
    const db = h.deps.db;
    db.prepare("INSERT INTO principals (id, kind, name, status, created_at, updated_at) VALUES ('prn_work', 'assistant', 'ChatGPT Work / Codex', 'active', 'x', 'x')").run();
    db.prepare("INSERT INTO principals (id, kind, name, status, created_at, updated_at) VALUES ('prn_chat', 'chatgpt', 'ChatGPT (Chat)', 'active', 'x', 'x')").run();
    // ChatGPT (its desktop app) is offered Codex's connection, labelled, and may choose it.
    const { verifier, challenge } = pkce();
    const page = await beginAuthorize(h, CHATGPT_CLIENT_ID, CHATGPT_REDIRECT, challenge);
    const { requestId, cookie, chooser } = await signIn(h, page);
    expect(chooser).toContain('<select name="principal"');
    expect(chooser).toContain('ChatGPT Work / Codex (made by another app; no memory imports)');
    const done = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'prn_work', new_name: '' }, cookie);
    expect(done.status).toBe(302);
    const loc = new URL(done.headers.get('location')!);
    const tokens = await tokenRequest(h, { grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: CHATGPT_REDIRECT, client_id: CHATGPT_CLIENT_ID, code_verifier: verifier });
    expect(tokens.status).toBe(200);
    expect(db.prepare("SELECT kind FROM principals WHERE id = 'prn_work'").get()).toEqual({ kind: 'assistant' });
    // Codex is neither offered ChatGPT's connection nor given it when it asks by id.
    const codexPage = await beginAuthorize(h, CODEX_CLIENT_ID, 'http://127.0.0.1:51234/callback', pkce().challenge);
    const codex = await signIn(h, codexPage);
    expect(codex.chooser).not.toContain('prn_chat');
    const refused = await postConsent(h, { request_id: codex.requestId, action: 'approve', principal: 'prn_chat', new_name: '' }, codex.cookie);
    expect(refused.status).not.toBe(302);
    expect(await refused.text()).toContain('That connection is not available.');
  });

  it('signs Claude Code in through its claude.ai metadata document (loopback callback)', async () => {
    const CLAUDE_CODE_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
    const doc = {
      client_id: CLAUDE_CODE_ID,
      client_name: 'Claude Code',
      client_uri: 'https://claude.ai',
      redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    const h = await start((async (url: string | URL | Request) =>
      String(url) === CLAUDE_CODE_ID ? new Response(JSON.stringify(doc)) : new Response('not found', { status: 404 })) as typeof fetch);
    const redirect = 'http://localhost:53682/callback';
    const { verifier, challenge } = pkce();
    const page = await beginAuthorize(h, CLAUDE_CODE_ID, redirect, challenge);
    expect(page.status).toBe(200);
    expect(await page.clone().text()).toContain('<h1>Connect Claude Code</h1>');
    const { requestId, cookie } = await signIn(h, page);
    const done = await postConsent(h, { request_id: requestId, action: 'approve', principal: 'new', new_name: 'Claude Code' }, cookie);
    const loc = new URL(done.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe(redirect);
    const tokens = await tokenRequest(h, { grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: redirect, client_id: CLAUDE_CODE_ID, code_verifier: verifier });
    expect(tokens.status).toBe(200);
    // An app of its own, as Codex is: not a ChatGPT connection.
    expect(h.deps.db.prepare("SELECT kind FROM principals WHERE name = 'Claude Code'").get()).toEqual({ kind: 'assistant' });
  });

  it('does not fetch metadata from hosts outside the allowlist', async () => {
    let fetched = false;
    const h = await start((async () => {
      fetched = true;
      return new Response('{}');
    }) as typeof fetch);
    const page = await beginAuthorize(h, 'https://evil.example/client.json', 'https://evil.example/cb', pkce().challenge);
    expect(page.status).toBe(400);
    expect(fetched).toBe(false);
  });
});
