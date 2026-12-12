import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codex, codexDevicePoll, codexDeviceStart } from '../src/plan/codex.js';
import { official, officialAuthorizeUrl, officialExchange } from '../src/plan/official.js';
import { pkce, PlanError, planHttp } from '../src/plan/route.js';
import { dropIncoming, hostId, planDir, readIncoming, saveIncoming, takeLock, releaseLock, type TokenSet } from '../src/plan/store.js';
import { clearTokens, loadTokens, saveTokens } from '../src/plan/tokens.js';
import { harness, type Harness } from './helpers.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// B2 step 2-3: the plan's token store (sealed, atomic, one refresher) and both routes against a fake OpenAI. No test
// calls OpenAI.

let h: Harness;
let f: FakeOpenAI;
afterEach(async () => {
  await h?.close();
  await f?.close();
});

async function setup() {
  f = await fakeOpenAI();
  h = await harness({ env: planEnv(f.base) });
}

/** What the browser's trip to /authorize would give back, then the worker's exchange. */
async function signIn(nonce = 'n1', clientId = 'oaiapp_test') {
  const { verifier, challenge } = pkce();
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=${clientId}&nonce=${nonce}&challenge=${challenge}`)).json()) as { code: string }).code;
  return officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier, client_id: clientId, nonce, redirect_uri: 'http://127.0.0.1:7745/auth/callback' });
}

const everything = (dir: string): string => {
  let out = '';
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out += fs.readFileSync(path.join(e.parentPath ?? (e as unknown as { path: string }).path, e.name)).toString('latin1');
  }
  return out;
};

describe('B2: the token store', () => {
  it('seals tokens under the vault-derived key, in plan/ only, 0600, never in square.db; hand-off is taken once', async () => {
    await setup();
    const t: TokenSet = { route: 'official', access_token: 'at_SECRETACCESS', refresh_token: 'rt_SECRETREFRESH', id_token: null, expires_at_ms: h.sq.now() + 3600_000, earliest_refresh_ms: null, scopes: ['x'], client_id: 'oaiapp_test', account_label: 'owner@example.com', account_id: null, residency: null };
    saveTokens(h.sq, t);
    expect(loadTokens(h.sq)).toEqual(t);
    const file = path.join(planDir(h.sq), 'tokens.v1');
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain('SECRETACCESS');
    expect(raw).not.toContain('SECRETREFRESH');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(planDir(h.sq)).mode & 0o777).toBe(0o700);
    // Not readable under seal.key (the key beside it in every backup): a different key.
    expect(everything(h.dir)).not.toContain('SECRETREFRESH');
    // A hand-off is staged per attempt, kept until dropped, and an attempt takes one (QC-b2-34).
    const at = `pla_${'a'.repeat(26)}`;
    saveIncoming(h.sq, { kind: 'import', attempt: at, tokens: { refresh_token: 'rt_IMPORTEDSECRET', client_id: 'oaiapp_test' } });
    expect(() => saveIncoming(h.sq, { kind: 'import', attempt: at, tokens: { refresh_token: 'rt_OTHER', client_id: 'oaiapp_test' } })).toThrow();
    expect(readIncoming(h.sq, at)?.kind).toBe('import');
    expect(readIncoming(h.sq, at)?.kind).toBe('import');
    expect(everything(h.dir)).not.toContain('IMPORTEDSECRET');
    dropIncoming(h.sq, at);
    expect(readIncoming(h.sq, at)).toBeNull();
    clearTokens(h.sq);
    expect(loadTokens(h.sq)).toBeNull();
  });

  it('one host id per install; one refresher at a time across processes', async () => {
    await setup();
    const id = hostId(h.sq);
    expect(id).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(hostId(h.sq)).toBe(id);
    expect(takeLock(h.sq, 'refresh', 'proc-a')).toBe(true);
    expect(takeLock(h.sq, 'refresh', 'proc-b')).toBe(false);
    expect(takeLock(h.sq, 'refresh', 'proc-a')).toBe(true);
    h.clock.advance(121_000);
    expect(takeLock(h.sq, 'refresh', 'proc-b')).toBe(true);
    releaseLock(h.sq, 'refresh', 'proc-b');
    expect(takeLock(h.sq, 'refresh', 'proc-a')).toBe(true);
  });
});

describe('B2: route 1, Sign in with ChatGPT', () => {
  it('asks with the dynamic client first, then the issued one; PKCE, host id, scopes, resource, state, nonce', async () => {
    await setup();
    const first = new URL(officialAuthorizeUrl(h.sq, { state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1:7745/auth/callback', clientId: null, hostId: hostId(h.sq) }));
    expect(Object.fromEntries(first.searchParams)).toMatchObject({ client_id: 'dynamic_agent_client', agent_name_hint: 'TensorSquare', response_type: 'code', code_challenge_method: 'S256', resource: 'https://api.openai.com/v1', state: 's', nonce: 'n' });
    expect(first.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
    expect(first.searchParams.get('ext_agent_host_id')).toBe(hostId(h.sq));
    const again = new URL(officialAuthorizeUrl(h.sq, { state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1:7745/auth/callback', clientId: 'oaiapp_test', hostId: hostId(h.sq) }));
    expect(again.searchParams.get('client_id')).toBe('oaiapp_test');
    expect(again.searchParams.has('agent_name_hint')).toBe(false);
  });

  it('exchanges with the ID token verified (issuer, audience, nonce); refuses a sign-in without the plan scope', async () => {
    await setup();
    const t = await signIn();
    expect(t).toMatchObject({ route: 'official', client_id: 'oaiapp_test', account_label: 'owner@example.com' });
    await expect(signIn('right', 'oaiapp_test').then(() => undefined)).resolves.toBeUndefined();
    // A wrong nonce: the code is bound to another sign-in.
    const { verifier, challenge } = pkce();
    const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=other&challenge=${challenge}`)).json()) as { code: string }).code;
    await expect(officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier, client_id: 'oaiapp_test', nonce: 'mine', redirect_uri: 'http://127.0.0.1:7745/auth/callback' })).rejects.toThrow(/not for this sign-in/);
    f.set({ omitPlanScope: true });
    await expect(signIn()).rejects.toMatchObject({ state: 'not_enabled' });
  });

  it('refresh rotates; a reused refresh token means sign in again', async () => {
    await setup();
    const t = await signIn();
    const t2 = await official.refresh(h.sq, t);
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    expect(t2.earliest_refresh_ms).toBeGreaterThan(0);
    await expect(official.refresh(h.sq, t)).rejects.toMatchObject({ state: 'sign_in_again' });
    // The family is void: the newer one is refused too.
    await expect(official.refresh(h.sq, t2)).rejects.toMatchObject({ state: 'sign_in_again' });
  });

  it('answers only at response.completed; each failure maps to its card state; no token in any error', async () => {
    await setup();
    const t = await signIn();
    const req = { model: 'gpt-test', instructions: 'I', input: 'X' };
    expect((await official.respond(h.sq, t, req)).text).toBe('{"title":"T","summary_md":"S"}');
    const sent = JSON.parse(f.requests.filter((r) => r.path === '/v1/responses').at(-1)!.body) as Record<string, unknown>;
    expect(sent).toMatchObject({ store: false, stream: true, instructions: 'I' });
    const cases: [Parameters<FakeOpenAI['set']>[0]['responses'], string][] = [
      ['usage_limit', 'usage_limit'],
      ['admission_401', 'sign_in_again'],
      ['admission_403', 'blocked'],
      ['admission_503', 'unavailable'],
      ['unsupported_400', 'unsupported'],
      ['not_eligible', 'not_eligible'],
      ['cut', 'failed'],
    ];
    for (const [mode, state] of cases) {
      f.set({ responses: mode });
      const e = (await official.respond(h.sq, t, req).catch((x: unknown) => x)) as PlanError;
      expect(e, mode).toBeInstanceOf(PlanError);
      expect(e.state, mode).toBe(state);
      for (const token of f.issued) expect(`${e.message} ${e.code} ${e.requestId}`).not.toContain(token);
    }
    expect(await official.models(h.sq, t)).toEqual(['gpt-test']);
    expect((await official.signOut(h.sq, t)).remoteRevoked).toBe(true);
    // Nothing sent a token in a URL.
    for (const r of f.requests) for (const token of f.issued) expect(r.path).not.toContain(token);
  });
});

describe('B2: route 2, the Codex sign-in', () => {
  it('device sign-in waits for the owner, then signs in; requests carry our own originator, the account and residency', async () => {
    await setup();
    const d = await codexDeviceStart(h.sq);
    expect(d).toMatchObject({ user_code: 'ABCD-1234', verify_url: `${f.base}/codex/device` });
    expect(await codexDevicePoll(h.sq, d)).toBeNull();
    f.set({ deviceApproved: true });
    const t = (await codexDevicePoll(h.sq, d))!;
    expect(t).toMatchObject({ route: 'codex', client_id: 'app_codex_test', account_id: 'acct-123', residency: 'eu' });
    expect((await codex.respond(h.sq, t, { model: 'gpt-test', instructions: 'I', input: 'X' })).text).toContain('summary_md');
    const r = f.requests.filter((x) => x.path === '/backend-api/codex/responses').at(-1)!;
    expect(r.headers['user-agent']).toMatch(/^TensorSquare\//);
    const t2 = await codex.refresh(h.sq, t);
    expect(t2.account_id).toBe('acct-123');
    f.set({ responses: 'admission_403' });
    await expect(codex.respond(h.sq, t2, { model: 'gpt-test', instructions: 'I', input: 'X' })).rejects.toMatchObject({ state: 'route_closed' });
    f.set({ responses: 'admission_401' });
    await expect(codex.respond(h.sq, t2, { model: 'gpt-test', instructions: 'I', input: 'X' })).rejects.toMatchObject({ state: 'sign_in_again' });
    expect((await codex.signOut(h.sq, t2)).remoteRevoked).toBe('not_supported');
  });

  it('reaches only OpenAI\'s configured hosts', async () => {
    await setup();
    // Any other host is refused before anything is sent.
    expect(await planHttp(h.sq, 'http://127.0.0.1:9/elsewhere', {}).catch((x: unknown) => x)).toMatchObject({ state: 'unavailable' });
    expect(f.requests.length).toBe(0);
  });
});
