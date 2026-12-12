import { afterEach, describe, expect, it } from 'vitest';
import { getSetting } from '../src/db.js';
import { planPass, PLAN } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// B2 consult 4, class U (QC-b2-rc4-4, rc4-7): "only my plan" is claimed only when proven. For every combination of the
// card's four TensorBank reads failing, read limits on the plan's connection or not, and the task routed to nobody, the
// plan alone, another assistant, or both: the card claims plan-only exactly when it is proven (the route is the plan's
// alone and its connection is known to have no limits); the paid warning shows for every pending task OpenRouter may take
// that isn't proven; and "Only my plan" succeeds only when the card could then claim it.

let h: Harness;
let f: FakeOpenAI;
afterEach(async () => {
  await h?.close();
  await f?.close();
});

const READS = ['/work', '/workers', '/openrouter', '/connections'] as const;

describe('U: plan-only proven, never assumed (consult 4)', () => {
  it('every combination of failed reads, limits and routes', async () => {
    f = await fakeOpenAI();
    h = await harness({ env: planEnv(f.base) });
    const bank = fakeBank([{ work_id: 'wrk_d', task: 'digest' }], [], { openRouter: { enabled: true, has_key: true } });
    (h.sq as unknown as { bank: unknown }).bank = bank;
    const s = await h.api('POST', '/api/v1/plan/sign-in');
    const url = new URL(s.body.url as string);
    const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
    const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
    await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
    await planPass(h.sq);
    const me = getSetting(h.sq.db, PLAN.principal)!;
    const ROUTES: Record<string, string[] | undefined> = { nobody: undefined, plan: [me], other: ['prn_other'], both: [me, 'prn_other'] };
    let n = 0;
    for (let mask = 0; mask < 16; mask++)
      for (const limited of [false, true])
        for (const [routeName, workers] of Object.entries(ROUTES)) {
          const failing = READS.filter((_, i) => mask & (1 << i));
          const label = `failing [${failing.join(' ')}], ${limited ? 'limited' : 'no limits'}, routed to ${routeName}`;
          bank.failing.clear();
          for (const r of failing) bank.failing.add(r);
          bank.limits.clear();
          if (limited) bank.limits.set(me, JSON.stringify([{ kind: 'project', value: 'private' }]));
          if (workers) bank.routes.set('digest', workers);
          else bank.routes.delete('digest');
          const v = (await h.api('GET', '/api/v1/plan')).body as { bank: { plan_only: string[]; overlap: string[]; limits: string; paid: string } | null };
          const proven = !failing.includes('/workers') && !failing.includes('/connections') && !limited && routeName === 'plan';
          if (failing.includes('/work')) {
            // No work list: nothing to show, and no routing claim.
            expect(v.bank, label).toBeNull();
          } else {
            expect(v.bank!.plan_only.includes('digest'), `${label}: plan-only claimed`).toBe(proven);
            // OpenRouter is on (or unknown): the warning shows whenever it isn't proven.
            expect(v.bank!.overlap.includes('digest'), `${label}: paid warning`).toBe(!proven);
            expect(v.bank!.limits, label).toBe(failing.includes('/connections') ? 'unknown' : limited ? 'limited' : 'none');
          }
          // "Only my plan" succeeds only when the card could then claim it (the limits known to be none), and only when
          // TensorBank's routes can be read back to show it kept the write (rc5-2).
          const r = await h.api('POST', '/api/v1/plan/route-only', { task: 'digest' });
          const mayClaim = !failing.includes('/connections') && !failing.includes('/workers') && !limited;
          expect(r.status === 200, `${label}: route-only`).toBe(mayClaim);
          if (r.status === 200) {
            bank.failing.clear();
            const after = (await h.api('GET', '/api/v1/plan')).body as { bank: { plan_only: string[] } };
            expect(after.bank.plan_only, `${label}: claimed after`).toContain('digest');
          }
          n++;
        }
    expect(n).toBe(128);
  }, 120_000);
});
