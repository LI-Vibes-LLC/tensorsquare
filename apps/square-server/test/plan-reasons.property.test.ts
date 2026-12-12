import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLAN_REASONS, type PlanReason } from '@tensorsquare/contracts';
import { official } from '../src/plan/official.js';
import { PlanError, type PlanState } from '../src/plan/route.js';
import { saveTokens, loadTokens } from '../src/plan/tokens.js';
import { planPass } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';
import { officialExchange } from '../src/plan/official.js';
import { pkce } from '../src/plan/route.js';

// B2 consult 4, class U (QC-b2-rc4-12, rc4-13): every reason in the shared table, raised at every stage that can raise
// it (an imported sign-in, an exchange, a refresh, a plan call), signed out and signed in. Compared at the failing pass
// itself: the card's state is the reason the pass reports, and the reason the step met is the one shown (no whitelist,
// no "signed out" in its place). Every state the card can be given has a sentence in the table.

let h: Harness;
let f: FakeOpenAI;
const realRefresh = official.refresh;
const realRespond = official.respond;
afterEach(async () => {
  official.refresh = realRefresh;
  official.respond = realRespond;
  await h?.close();
  await f?.close();
});

const STATES = Object.keys(PLAN_REASONS).filter((s) => !['signed_out', 'confirm', 'no_model', 'cap'].includes(s)) as PlanState[];
const boom = (s: PlanState) => new PlanError(s, `Injected: ${s}.`, null, null, null, false, null);

async function setup() {
  f = await fakeOpenAI();
  h = await harness({ env: planEnv(f.base) });
  const bank = fakeBank([{ work_id: 'wrk_r1', task: 'summarize' }]);
  (h.sq as unknown as { bank: unknown }).bank = bank;
  return bank;
}
async function signIn() {
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
  await planPass(h.sq);
}
const view = async () => (await h.api('GET', '/api/v1/plan')).body as { signed_in: boolean; state: { state: string } };

/** The property, at the failing pass: the card shows the pass's reason, and the reason met. */
function check(label: string, why: string | null, shown: string, expected: string) {
  if (why && why in PLAN_REASONS) expect(shown, `${label}: the card vs the pass`).toBe(why);
  if (shown !== 'ok') expect(why, `${label}: the pass vs the card`).toBe(shown);
  expect(shown, `${label}: the reason met`).toBe(expected);
  expect(shown === 'ok' || shown in PLAN_REASONS, `${label}: a sentence for it`).toBe(true);
}

describe('U: every reason, at every stage, reaches the card as the pass reports it (consult 4)', () => {
  for (const s of STATES) {
    it(`an imported sign-in refused with ${s} (signed out)`, async () => {
      await setup();
      const { verifier, challenge } = pkce();
      const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=n&challenge=${challenge}`)).json()) as { code: string }).code;
      const pc = await officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier, client_id: 'oaiapp_test', nonce: 'n', redirect_uri: 'http://127.0.0.1:1/auth/callback' });
      const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
      await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test' });
      official.refresh = async () => {
        throw boom(s);
      };
      const pass = await planPass(h.sq);
      const v = await view();
      expect(v.signed_in).toBe(false);
      // A sign-in that met an outage is over, not retried: its own sentence (rc7-2).
      check(`import/${s}`, pass.why, v.state.state, s === 'unavailable' ? 'signin_unavailable' : s);
      // A new attempt hides it: the owner is trying again.
      await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true });
      expect((await view()).state.state).toBe('signed_out');
    });

    it(`a refresh refused with ${s} (signed in, an ask waiting)`, async () => {
      await setup();
      await signIn();
      await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_r1'] });
      saveTokens(h.sq, { ...loadTokens(h.sq)!, expires_at_ms: h.sq.now() });
      official.refresh = async () => {
        throw boom(s);
      };
      const pass = await planPass(h.sq);
      const v = await view();
      // A sign-in refusal signs out and says why; a reason with a wait after it shows while the wait lasts.
      // OpenAI refusing to renew outright (unsupported) ends the sign-in with its own reason, never retried (rc5-5).
      check(`refresh/${s}`, pass.why, v.state.state, s === 'unsupported' ? 'renew_refused' : s);
    });

    it(`a plan call refused with ${s} (signed in)`, async () => {
      await setup();
      await signIn();
      await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_r1'] });
      official.respond = async () => {
        throw boom(s);
      };
      const pass = await planPass(h.sq);
      const v = await view();
      check(`call/${s}`, pass.why, v.state.state, s === 'unsupported' ? 'ok' : s);
    });
  }

  it('an exchange whose sign-in lacks the plan scope: "not enabled", shown while signed out', async () => {
    await setup();
    f.set({ omitPlanScope: true });
    const s = await h.api('POST', '/api/v1/plan/sign-in');
    const url = new URL(s.body.url as string);
    const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
    const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
    await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
    const pass = await planPass(h.sq);
    const v = await view();
    expect(v.signed_in).toBe(false);
    check('exchange/not_enabled', pass.why, v.state.state, 'not_enabled');
  });

  it('the card\'s status line is a lookup in the shared table, with no default; every reason has a sentence and a tone', () => {
    const card = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/src/screens/PlanCard.tsx'), 'utf8');
    const line = card.slice(card.indexOf('function stateLine('), card.indexOf('\n}\n', card.indexOf('function stateLine(')));
    expect(line).toContain('PLAN_REASONS[s]');
    expect(line).not.toMatch(/switch|default:/);
    for (const [k, r] of Object.entries(PLAN_REASONS) as [PlanReason, (typeof PLAN_REASONS)[PlanReason]][]) {
      expect(r.text.length, k).toBeGreaterThan(10);
      expect(['info', 'warn'], k).toContain(r.tone);
    }
    // No state name written as a string literal in the worker's readiness: the pass reports blocker's state.
    const worker = fs.readFileSync(path.resolve(import.meta.dirname, '../src/plan/worker.ts'), 'utf8');
    expect(worker).not.toMatch(/why: 'signed_out'|why: 'signed out'/);
  });
});
