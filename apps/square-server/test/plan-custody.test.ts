import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planPass } from '../src/plan/worker.js';
import { hasTokens } from '../src/plan/tokens.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// B2 consult 4, class T (QC-b2-rc4-1): only the worker holds tokens (OS-12). The server and the card learn what they
// need from the worker's status record, never from tokens.v1: no server module can reach the token functions, and with
// the file's reads made to fail every plan route still answers the same.

const SRC = path.resolve(import.meta.dirname, '../src');

/** Every module a file reaches through its relative imports (static and dynamic), as source paths. */
function reach(from: string, seen = new Set<string>()): Set<string> {
  if (seen.has(from)) return seen;
  seen.add(from);
  const text = fs.readFileSync(from, 'utf8');
  for (const m of text.matchAll(/(?:from|import\()\s*'(\.{1,2}\/[^']+)'/g)) {
    const target = path.resolve(path.dirname(from), m[1]!.replace(/\.js$/, '.ts'));
    if (fs.existsSync(target)) reach(target, seen);
  }
  return seen;
}

let h: Harness;
let f: FakeOpenAI;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  await f?.close();
});

describe('T: the token file stays the worker\'s (consult 4, QC-b2-rc4-1)', () => {
  it('from the server (app.ts) no import path reaches plan/tokens.ts or plan/worker.ts; only plan/worker.ts imports plan/tokens.ts', () => {
    const fromApp = [...reach(path.join(SRC, 'app.ts'))].map((p) => path.relative(SRC, p).replaceAll('\\', '/'));
    expect(fromApp).toContain('plan/routes.ts');
    expect(fromApp).toContain('plan/status.ts');
    expect(fromApp.filter((p) => p === 'plan/tokens.ts' || p === 'plan/worker.ts')).toEqual([]);
    // Every file whose own relative imports resolve to plan/tokens.ts.
    const tokens = path.join(SRC, 'plan', 'tokens.ts');
    const importers = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .map(String)
      .filter((p) => p.endsWith('.ts'))
      .filter((p) => [...fs.readFileSync(path.join(SRC, p), 'utf8').matchAll(/(?:from|import\()\s*'(\.{1,2}\/[^']+)'/g)].some((m) => path.resolve(path.dirname(path.join(SRC, p)), m[1]!.replace(/\.js$/, '.ts')) === tokens))
      .map((p) => p.replaceAll('\\', '/'));
    expect(importers).toEqual(['plan/worker.ts']);
  });

  it('with tokens.v1 present and every read of it failing, every plan route the card uses answers, and the view is unchanged', async () => {
    f = await fakeOpenAI();
    h = await harness({ env: planEnv(f.base) });
    (h.sq as unknown as { bank: unknown }).bank = fakeBank([{ work_id: 'wrk_c', task: 'summarize' }]);
    const s = await h.api('POST', '/api/v1/plan/sign-in');
    const url = new URL(s.body.url as string);
    const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
    const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
    await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(true);
    const before = (await h.api('GET', '/api/v1/plan')).body as Record<string, unknown>;
    expect(before).toMatchObject({ signed_in: true });
    // From here, any touch of the token file throws, in this (the server's) process.
    const isTokens = (p: unknown) => String(p).endsWith(`${path.sep}tokens.v1`) || String(p).endsWith('/tokens.v1');
    const touched: string[] = [];
    for (const fn of ['readFileSync', 'existsSync', 'statSync', 'openSync', 'accessSync'] as const) {
      const real = fs[fn] as (...a: unknown[]) => unknown;
      vi.spyOn(fs, fn).mockImplementation(((...a: unknown[]) => {
        if (isTokens(a[0])) {
          touched.push(fn);
          throw new Error('the server touched tokens.v1');
        }
        return real.apply(fs, a);
      }) as never);
    }
    const after = (await h.api('GET', '/api/v1/plan')).body as Record<string, unknown>;
    expect(after).toEqual(before);
    expect((await h.api('GET', '/api/v1/plan?brief=1')).status).toBe(200);
    const model = await h.api('PUT', '/api/v1/plan', { model: 'gpt-test', model_key: before.model_key });
    expect(model.status, JSON.stringify(model.body)).toBe(200);
    expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_c'] })).status).toBe(200);
    expect((await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true })).status).toBe(200);
    expect((await h.api('POST', '/api/v1/plan/sign-out')).status).toBe(200);
    expect(touched).toEqual([]);
  });
});
