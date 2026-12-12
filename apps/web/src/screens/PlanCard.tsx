import { useEffect, useState } from 'react';
// The reason table alone (the package's index carries server-only code: node:crypto).
import { PLAN_REASONS, planReasonText, type PlanReason } from '@tensorsquare/contracts/plan-reasons';
import { Badge, Button, Dialog, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';

// Use your ChatGPT plan (B2): one card, two routes. The wording is for the owner to approve with the
// screens. The card never sees a token: it starts sign-ins, records choices, and shows what the worker reports.

type Route = 'official' | 'codex';
/** Every reason the worker can stop on, from the shared table (B2 consult 4), and "ok". */
type StateName = PlanReason | 'ok';

interface PlanView {
  route: Route | null;
  codex_acknowledged: boolean;
  signed_in: boolean;
  signing_in: boolean;
  sign_out_pending: boolean;
  sign_out_result: { remote: boolean | 'not_supported'; route: Route | null; at: string } | null;
  account: string | null;
  restored: boolean;
  state: { state: StateName; detail: string; at: string } | null;
  retry_at: string | null;
  paused: boolean;
  assistant: { id: string; active: boolean } | null;
  /** Background work isn't offered in this release: the switch shows only when this is true. */
  background_offered: boolean;
  background: boolean;
  tasks: string[];
  available_tasks: string[];
  hourly_cap: number;
  /** The model a call uses, where it comes from, the suggestions, and whether OpenAI refused it (one answer, consult U). */
  model: string | null;
  model_source: 'chosen' | 'default' | 'none';
  /** The sign-in the model shown belongs to; a change is saved only under it. */
  model_key: string | null;
  models: string[];
  model_refused: boolean;
  welcomed: boolean;
  /** Asks, not calls (each ask once). */
  last_30_days: { done: number; not_done: number };
  uncertain: { work_id: string; task: string; finished_at: string }[];
  /** Asks not yet attempted, and how the last ones ended. */
  queued: string[];
  /** Asks that ended, as the journal says now: Done, Sending (waiting for TensorBank to take it), Not done. */
  outcomes: { id: string; work_id: string | null; task: string | null; status: 'done' | 'sending' | 'not_done'; text: string; at: string }[];
  attempt: { id: string; route: Route | 'import'; state: string; user_code: string | null; verify_url: string | null; error: string | null; helper: boolean } | null;
  confirm: { attempt: string; account: string | null } | null;
  local: boolean;
  usage_url: string;
  /** From TensorBank (absent when it didn't answer): items to do now, and where OpenRouter (paid) would also take a task. */
  bank?: { pending: { work_id: string; task: string; created_at: string }[]; window_full?: boolean; overlap: string[]; plan_only: string[]; limits: 'none' | 'limited' | 'unknown'; paid: 'on' | 'off' | 'unknown' } | null;
}

const TASK_WORDS: Record<string, string> = {
  answer: 'answers you ask for',
  briefing: 'briefings',
  brief: 'project briefs',
  digest: 'digests',
  commitments: 'commitments',
  summarize: 'summaries',
  'voice-distill': 'your voice guide',
  'bot-index': 'bot indexes',
  librarian: 'the librarian',
  learn: 'lessons from your corrections',
  conflicts: 'conflicts to review',
  'doc-press': 'document updates',
};
const ITEM_WORDS: Record<string, string> = {
  answer: 'An answer you asked for',
  briefing: 'A briefing',
  brief: 'A project brief',
  digest: 'A digest',
  commitments: 'Commitments in a record',
  summarize: 'A summary',
  'voice-distill': 'Your voice guide',
  'bot-index': 'A bot’s index',
  librarian: 'A librarian brief',
  learn: 'Lessons from your corrections',
  conflicts: 'Conflicts to review',
  'doc-press': 'A document update',
};

const RISK = 'This uses your ChatGPT plan the way the Codex tool does. OpenAI has not approved it for other apps and may stop it or restrict accounts.';
// helper.ps1 isn't on PATH: the whole command, in the form the Desktop helper card gives (rpub4-18).
const PLAN_SIGNIN = 'powershell -NoProfile -ExecutionPolicy Bypass -File $env:LOCALAPPDATA\\TensorSquare\\helper.ps1 plan-signin';
const TERMS = '“Any persistent storage of Authentication Tokens must be local and under the user’s control, not in a remote or managed environment.”';

/**
 * The status line: the reason's one sentence from the shared table and at most one action, for every reason
 * (no default: a reason without a sentence doesn't compile). The usage-limit line says nothing moves to a paid key only
 * when TensorBank proved it for every item shown (consult 4).
 */
function stateLine(s: PlanReason, v: PlanView): { tone: 'warn' | 'info'; text: string; action: 'signin' | 'usage' | null } {
  const r = PLAN_REASONS[s];
  // The one promise that can be proven: OpenRouter known off (round b2-rc6 triage). Otherwise the paid warning.
  const paidLine = s !== 'usage_limit' ? '' : v.bank?.paid === 'off' ? ' Nothing moves to a paid key.' : ' OpenRouter (paid) may do some of the waiting work meanwhile, at your cost.';
  return { tone: r.tone, text: planReasonText(s, { model: v.model, cap: v.hourly_cap }) + paidLine, action: r.action };
}

export function PlanCard() {
  const q = useApi<PlanView>('/plan', { pollMs: 5_000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [confirmOut, setConfirmOut] = useState(false);
  const [risk, setRisk] = useState(false);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  const v = q.data;
  const put = (body: Record<string, unknown>, done?: string) => void run('put', async () => (await api.put('/plan', body), q.reload()), done);
  const signIn = (onMyComputer = false) =>
    void run(onMyComputer ? 'signin-helper' : 'signin', async () => {
      const out = await api.post<{ url?: string }>('/plan/sign-in', onMyComputer ? { on_my_computer: true } : {});
      if (out.url) window.open(out.url, '_blank', 'noopener');
      q.reload();
    });
  const cancel = (id: string) => void run('cancel', async () => (await api.post(`/plan/sign-in/${id}/cancel`), q.reload()), 'Sign-in cancelled');
  const line = v?.state && v.state.state !== 'ok' ? stateLine(v.state.state, v) : null;
  return (
    <section className="card" id="chatgpt-plan" style={{ marginBottom: 16 }}>
      <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h2 style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <Icon name="sparkles" /> Use your ChatGPT plan
        </h2>
        {v?.signed_in ? <Badge tone="ok">Using ChatGPT plan</Badge> : null}
      </div>
      <p className="muted small">Let ChatGPT do the TensorBank work you choose, with the plan you already pay for. Free in TensorSquare.</p>
      {!v ? (
        <Skeleton lines={3} />
      ) : (
        <>
          {v.paused || (v.assistant && !v.assistant.active) ? (
            <p className="small" role="status">
              <Badge tone="warn">Paused</Badge> {v.paused ? 'Your Square is paused: no plan work runs.' : 'The built-in assistant is switched off in Agents: no plan work runs.'}
            </p>
          ) : null}
          {line ? (
            <p className="small" role="status" style={{ overflowWrap: 'anywhere' }}>
              <Badge tone={line.tone === 'warn' ? 'warn' : 'neutral'}>{line.tone === 'warn' ? 'Needs you' : 'Note'}</Badge> {line.text}{' '}
              {v.retry_at ? (
                <>
                  {/* When the next plan call may go, not a promise to retry an ask that ended (rc7-3). */}
                  Plan calls resume <Time value={v.retry_at} />.{' '}
                </>
              ) : null}
              {line.action === 'signin' ? (
                <Button size="sm" busy={busy === 'signin'} onClick={() => signIn(!v.local && v.route !== 'codex')}>
                  Sign in again
                </Button>
              ) : line.action === 'usage' ? (
                <a href={v.usage_url} target="_blank" rel="noopener noreferrer">
                  Manage usage
                </a>
              ) : null}
            </p>
          ) : null}
          {v.confirm ? (
            <div className="card" role="status" style={{ marginBottom: 8 }}>
              <p className="small" style={{ overflowWrap: 'anywhere' }}>
                <strong>Use this ChatGPT account?</strong> OpenAI says the sign-in you sent is {v.confirm.account ? <strong>{v.confirm.account}</strong> : 'an account with no email shown'}. Nothing runs on
                it until you say so.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <Button size="sm" variant="primary" busy={busy === 'confirm'} disabled={!v.confirm.account} onClick={() => void run('confirm', async () => (await api.post('/plan/confirm', { attempt: v.confirm!.attempt, use: true }), q.reload()), 'Account confirmed')}>
                  Use this account
                </Button>
                <Button size="sm" busy={busy === 'refuse'} onClick={() => void run('refuse', async () => (await api.post('/plan/confirm', { attempt: v.confirm!.attempt, use: false }), q.reload()), 'Not used: it is forgotten')}>
                  Not this one
                </Button>
              </div>
            </div>
          ) : null}
          {v.confirm ? null : v.signed_in ? (
            <SignedIn v={v} put={put} busy={busy} onSignOut={() => setConfirmOut(true)} reload={q.reload} />
          ) : (
            <SignedOut v={v} busy={busy} risk={risk} setRisk={setRisk} put={put} signIn={signIn} cancel={cancel} />
          )}
          {/* Signed out or confirming: the asks that ended stay in view (rc4-22); signed in, they show in their place. */}
          {v.signed_in ? null : <Outcomes v={v} />}
        </>
      )}
      <Dialog
        open={!!v?.signed_in && !v.welcomed}
        onClose={() => put({ welcomed: true })}
        title="You’re using your ChatGPT plan"
        footer={
          <Button variant="primary" onClick={() => put({ welcomed: true })}>
            Got it
          </Button>
        }
      >
        <p>
          TensorBank work you choose on this card now uses your ChatGPT plan: press “Do this now with my plan” on an item. Nothing runs without you asking. You can manage
          usage in{' '}
          <a href={v?.usage_url} target="_blank" rel="noopener noreferrer">
            ChatGPT settings
          </a>
          .
        </p>
      </Dialog>
      <Dialog
        open={confirmOut}
        onClose={() => setConfirmOut(false)}
        title="Sign out of your ChatGPT plan?"
        footer={
          <>
            <Button onClick={() => setConfirmOut(false)}>Cancel</Button>
            <Button variant="danger" busy={busy === 'out'} onClick={() => void run('out', async () => (await api.post('/plan/sign-out'), setConfirmOut(false), q.reload()))}>
              Sign out
            </Button>
          </>
        }
      >
        <p>TensorSquare stops using your plan, and any sign-in still under way ends. Work waits until you sign in again.</p>
      </Dialog>
    </section>
  );
}

function SignedOut({
  v,
  busy,
  risk,
  setRisk,
  put,
  signIn,
  cancel,
}: {
  v: PlanView;
  busy: string | null;
  risk: boolean;
  setRisk: (b: boolean) => void;
  put: (b: Record<string, unknown>, done?: string) => void;
  signIn: (onMyComputer?: boolean) => void;
  cancel: (id: string) => void;
}) {
  const route: Route = v.route ?? 'official';
  const a = v.attempt;
  const waiting = a && ['pending', 'code_received', 'awaiting_upload', 'uploaded', 'exchanging', 'device_starting', 'device_waiting'].includes(a.state);
  const cancelButton = a ? (
    <Button size="sm" busy={busy === 'cancel'} onClick={() => cancel(a.id)}>
      Cancel
    </Button>
  ) : null;
  return (
    <>
      {v.sign_out_pending ? <p className="small">Signing out…</p> : null}
      {v.sign_out_result && !v.sign_out_pending ? (
        <p className="small" role="status" style={{ overflowWrap: 'anywhere' }}>
          {v.sign_out_result.remote === true
            ? 'Signed out. OpenAI confirmed.'
            : v.sign_out_result.remote === 'not_supported'
              ? 'Signed out here. To cut the link entirely, remove the device in your ChatGPT security settings.'
              : 'Signed out here, but OpenAI didn’t confirm. Remove TensorSquare in ChatGPT settings to be sure.'}
        </p>
      ) : v.restored ? (
        <p className="small" role="status">
          Signed out after a restore. Sign in again.
        </p>
      ) : !v.sign_out_result && v.account && !v.signing_in && !v.confirm && (!v.state || v.state.state === 'signed_out') ? (
        // Only when the status line above gives no reason of its own: never beside "can't use its plan" or
        // "refused to renew" (b2-close).
        <p className="small" role="status">
          ChatGPT ended the sign-in. Sign in again.
        </p>
      ) : null}
      <fieldset className="field" style={{ border: 0, padding: 0, margin: '8px 0' }}>
        <legend className="small">How to sign in</legend>
        <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', overflowWrap: 'anywhere' }}>
          <input type="radio" name="plan-route" checked={route === 'official'} onChange={() => put({ route: 'official' })} /> Sign in with ChatGPT (OpenAI’s official way)
        </label>
        <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', overflowWrap: 'anywhere' }}>
          <input type="radio" name="plan-route" checked={route === 'codex'} disabled={!v.codex_acknowledged && !risk} onChange={() => put({ route: 'codex', acknowledge_risk: true })} /> Codex sign-in (works anywhere; not approved by
          OpenAI)
        </label>
        {!v.codex_acknowledged ? (
          <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', overflowWrap: 'anywhere', marginTop: 4 }}>
            <input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> {RISK} I understand.
          </label>
        ) : route === 'codex' ? (
          <p className="small" style={{ overflowWrap: 'anywhere' }}>{RISK}</p>
        ) : null}
      </fieldset>
      {route === 'codex' ? (
        waiting && a?.route === 'codex' ? (
          <div className="card" role="status" style={{ marginBottom: 8 }}>
            {a.user_code ? (
              <>
                <p className="small">Enter this code at OpenAI’s page:</p>
                <p style={{ fontSize: 22, fontWeight: 650, letterSpacing: '0.08em' }}>{a.user_code}</p>
                <p className="small" style={{ overflowWrap: 'anywhere' }}>
                  <a href={a.verify_url ?? '#'} target="_blank" rel="noopener noreferrer">
                    Open OpenAI’s device page
                  </a>{' '}
                  · Waiting for you…
                </p>
              </>
            ) : (
              <p className="small">Starting the device sign-in…</p>
            )}
            {cancelButton}
          </div>
        ) : (
          <Button variant="primary" busy={busy === 'signin'} onClick={() => signIn()}>
            Start the Codex sign-in
          </Button>
        )
      ) : v.local ? (
        waiting && a?.route === 'official' ? (
          <p className="small" role="status" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span>{a.state === 'code_received' || a.state === 'exchanging' || v.signing_in ? 'Finishing the sign-in…' : 'Waiting for you to finish in your browser…'}</span>
            {cancelButton}
          </p>
        ) : waiting && a?.route === 'import' ? (
          <p className="small" role="status" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', overflowWrap: 'anywhere' }}>
            <span>
              {a.state === 'awaiting_upload' ? (
                <>
                  Waiting for your desktop helper: within 10 minutes, run <code>{PLAN_SIGNIN}</code> on your computer.
                </>
              ) : (
                'Finishing the sign-in…'
              )}
            </span>
            {cancelButton}
          </p>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <Button variant="primary" busy={busy === 'signin'} onClick={() => signIn()}>
              Continue with ChatGPT
            </Button>
            <Button size="sm" busy={busy === 'signin-helper'} onClick={() => signIn(true)}>
              Or sign in with the desktop helper
            </Button>
          </div>
        )
      ) : (
        <div className="small" style={{ overflowWrap: 'anywhere' }}>
          <p>
            Sign in on your computer. OpenAI’s terms say: {TERMS} OpenAI’s guide for self-hosted machines describes signing in locally and moving the sign-in to your
            server; whether a hosting service counts is not confirmed. You decide.
          </p>
          {waiting && a?.route === 'import' ? (
            <div className="card" role="status" style={{ marginBottom: 8 }}>
              <p>
                {a.state === 'awaiting_upload' ? (
                  <>
                    Waiting for your desktop helper: on your computer, within 10 minutes, run <code>{PLAN_SIGNIN}</code> and sign in when your browser opens.
                  </>
                ) : (
                  'Finishing the sign-in…'
                )}
              </p>
              {cancelButton}
            </div>
          ) : (
            <>
              <p>
                With the TensorSquare desktop helper on your computer, set up and run once (Settings, Desktop helper) so it has your Square’s address and its key: press
                the button (it asks you to confirm it’s you), then run <code>{PLAN_SIGNIN}</code> there and sign in when your browser opens. The helper sends the sign-in here and keeps no copy; then you confirm the account here.
              </p>
              <Button variant="primary" busy={busy === 'signin-helper'} onClick={() => signIn(true)}>
                Sign in with the desktop helper
              </Button>
            </>
          )}
        </div>
      )}
      <p className="muted small">Free for everyone: TensorSquare never checks which ChatGPT plan you have.</p>
    </>
  );
}

/** Every ask that ended, ten a page, as the server keeps them (rc3-29), signed in or not (rc4-22). */
function Outcomes({ v }: { v: PlanView }) {
  const [donePage, setDonePage] = useState(0);
  const donePages = Math.max(1, Math.ceil(v.outcomes.length / 10));
  const dAt = Math.min(donePage, donePages - 1);
  return (
    <>
      {v.outcomes.length ? (
        <div className="card" style={{ marginBottom: 8 }}>
          <p className="small">What you asked for lately:</p>
          {v.outcomes.slice(dAt * 10, dAt * 10 + 10).map((o) => (
            <p key={`${o.id}-${o.at}`} className="small" style={{ overflowWrap: 'anywhere', marginTop: 4 }}>
              <Badge tone={o.status === 'done' ? 'ok' : 'neutral'}>{o.status === 'done' ? 'Done' : o.status === 'sending' ? 'Sending' : 'Not done'}</Badge> {o.task ? (ITEM_WORDS[o.task] ?? o.task) : 'An item'} · {o.text} ·{' '}
              <Time value={o.at} />
            </p>
          ))}
          {v.outcomes.length > 10 ? (
            <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 6 }}>
              <Button size="sm" disabled={dAt === 0} onClick={() => setDonePage(dAt - 1)}>
                Newer
              </Button>
              <span className="muted">
                {dAt * 10 + 1}–{Math.min(v.outcomes.length, dAt * 10 + 10)} of {v.outcomes.length}
              </span>
              <Button size="sm" disabled={dAt >= donePages - 1} onClick={() => setDonePage(dAt + 1)}>
                Older
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/**
 * The one model control (consult U): always shown when signed in, on both routes. A field with the plan's models as
 * suggestions, "Use it", and "Use the default" once a model was chosen. A typo shows as "not offered" on the first call.
 */
function ModelControl({ v, put, busy }: { v: PlanView; put: (b: Record<string, unknown>, done?: string) => void; busy: string | null }) {
  const [typed, setTyped] = useState<string | null>(null);
  // Typed for one sign-in: dropped when the card shows another (rc4-23).
  useEffect(() => setTyped(null), [v.model_key]);
  const value = typed ?? v.model ?? '';
  return (
    <form
      className="small"
      style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '4px 0' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim() && value.trim() !== v.model) (put({ model: value.trim(), model_key: v.model_key }, 'Model saved'), setTyped(null));
      }}
    >
      <label htmlFor="plan-model">
        {v.model_source === 'none' ? (v.models.length ? 'Choose the model to use:' : 'TensorSquare is asking OpenAI which models your plan offers. Or name one:') : 'Model:'}
      </label>
      <input id="plan-model" list="plan-model-choices" value={value} maxLength={64} onChange={(e) => setTyped(e.target.value)} style={{ width: 180 }} />
      <datalist id="plan-model-choices">
        {v.models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      <Button size="sm" type="submit" busy={busy === 'put'} disabled={!value.trim() || value.trim() === v.model}>
        Use it
      </Button>
      {v.model_source === 'chosen' ? (
        <Button size="sm" busy={busy === 'put'} onClick={() => (put({ model: null, model_key: v.model_key }, 'Using the default model'), setTyped(null))}>
          Use the default
        </Button>
      ) : v.model_source === 'default' ? (
        <span className="muted">the default</span>
      ) : null}
    </form>
  );
}

function SignedIn({ v, put, busy, onSignOut, reload }: { v: PlanView; put: (b: Record<string, unknown>, done?: string) => void; busy: string | null; onSignOut: () => void; reload: () => void }) {
  const toast = useToast();
  const { busy: runBusy, run } = useAction(toast);
  const [page, setPage] = useState(0);
  const tick = (t: string, on: boolean) => put({ tasks: on ? [...v.tasks, t] : v.tasks.filter((x) => x !== t) });
  const ask = (key: string, ids: string[]) =>
    void run(key, async () => {
      const out = await api.post<{ accepted: string[]; refused: string[] }>('/plan/run', { work_ids: ids });
      toast(out.accepted.length ? 'ok' : 'err', out.accepted.length ? (ids.length === 1 ? 'Asked: your plan does it on its next pass.' : `Asked for ${out.accepted.length}: your plan does them in turn.`) : 'Too many asks are waiting: try again later.');
      reload();
    });
  const bank = v.bank;
  const pending = bank?.pending ?? [];
  // The page stays inside the list as it shrinks (rc2-24).
  const pages = Math.max(1, Math.ceil(pending.length / 10));
  const at = Math.min(page, pages - 1);
  const shown = pending.slice(at * 10, at * 10 + 10);
  const notAsked = shown.filter((p) => !v.queued.includes(p.work_id)).map((p) => p.work_id);
  return (
    <>
      <p className="small" style={{ overflowWrap: 'anywhere' }}>
        Signed in{v.account ? ` as ${v.account}` : ''} · {v.route === 'codex' ? 'Codex sign-in' : 'Sign in with ChatGPT'} · uses <strong>{v.model ?? 'no model yet'}</strong> ·{' '}
        <a href={v.usage_url} target="_blank" rel="noopener noreferrer">
          Manage usage
        </a>
      </p>
      <ModelControl v={v} put={put} busy={busy} />
      <div className="card" style={{ margin: '8px 0' }}>
        {v.background_offered ? (
          <>
            <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', overflowWrap: 'anywhere' }}>
              <input type="checkbox" checked={v.background} onChange={(e) => put({ background: e.target.checked }, e.target.checked ? 'Background work on' : 'Background work off')} />
              <span>
                <strong>Let ChatGPT do my TensorBank work in the background.</strong> When this is on, TensorSquare uses your ChatGPT plan on a schedule, without asking each
                time: summaries, digests, briefings and the other tasks you tick. It never does work that came from other people unless you say so.
              </span>
            </label>
            <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', marginTop: 6 }}>
              {v.available_tasks.map((t) => (
                <label key={t} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" checked={v.tasks.includes(t)} disabled={!v.background} onChange={(e) => tick(t, e.target.checked)} /> {TASK_WORDS[t] ?? t}
                </label>
              ))}
            </div>
          </>
        ) : (
          <p className="small" style={{ overflowWrap: 'anywhere' }}>
            Your plan does what you ask for here, one item at a time: press “Do this now with my plan” on an item below, or “Do all shown”. Nothing runs by itself.
          </p>
        )}
        {bank?.overlap.length
          ? bank.overlap.map((t) => (
              <p key={t} className="small" role="status" style={{ overflowWrap: 'anywhere', marginTop: 6 }}>
                <Badge tone="warn">Paid</Badge>{' '}
                {bank.paid === 'unknown'
                  ? `TensorBank didn’t say whether OpenRouter (paid) is on, so a paid key may take ${TASK_WORDS[t] ?? t} before you ask your plan.`
                  : `OpenRouter (paid) is also set to do ${TASK_WORDS[t] ?? t}: it may take items before you ask your plan, at your cost.`}{' '}
                {bank.limits === 'limited' ? (
                  // TensorBank can't keep work for a connection with read limits (rc3-2): no button that would promise it.
                  <span className="muted">Your plan’s TensorBank connection has read limits, so TensorBank can’t keep this work for your plan alone.</span>
                ) : bank.limits === 'unknown' ? (
                  // Couldn't check: nothing promised (consult 4).
                  <span className="muted">TensorBank didn’t answer about read limits, so this can’t be kept for your plan alone right now.</span>
                ) : (
                  <Button size="sm" busy={runBusy === `only-${t}`} onClick={() => void run(`only-${t}`, async () => (await api.post('/plan/route-only', { task: t }), reload()), `Only your plan does ${TASK_WORDS[t] ?? t} now`)}>
                    Only my plan does {TASK_WORDS[t] ?? t}
                  </Button>
                )}
              </p>
            ))
          : null}
        <label className="small">
          At most{' '}
          <input type="number" min={1} max={300} value={v.hourly_cap} style={{ width: 72 }} aria-label="Plan calls an hour, at most" onChange={(e) => Number(e.target.value) >= 1 && put({ hourly_cap: Math.min(300, Math.floor(Number(e.target.value))) })} /> plan calls an hour
        </label>
      </div>
      {pending.length || bank?.window_full ? (
        <div className="card" style={{ marginBottom: 8 }}>
          <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', overflowWrap: 'anywhere' }}>
            <span>Waiting in TensorBank:</span>
            {notAsked.length > 1 ? (
              <Button size="sm" busy={runBusy === 'all'} onClick={() => ask('all', notAsked)}>
                Do all shown with my plan ({notAsked.length})
              </Button>
            ) : null}
          </div>
          {shown.map((p) => (
            <div key={p.work_id} className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 4 }}>
              <span>
                {ITEM_WORDS[p.task] ?? p.task} · <Time value={p.created_at} />
              </span>
              {v.queued.includes(p.work_id) ? (
                <Badge tone="neutral">Asked</Badge>
              ) : (
                <Button size="sm" busy={runBusy === p.work_id} onClick={() => ask(p.work_id, [p.work_id])}>
                  Do this now with my plan
                </Button>
              )}
            </div>
          ))}
          {pending.length > 10 ? (
            // Every waiting item, ten at a time, oldest first (QC-b2-rc-27).
            <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 6 }}>
              <Button size="sm" disabled={at === 0} onClick={() => setPage(at - 1)}>
                Earlier
              </Button>
              <span className="muted">
                {at * 10 + 1}–{Math.min(pending.length, at * 10 + 10)} of {pending.length}
              </span>
              <Button size="sm" disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>
                Later
              </Button>
            </div>
          ) : null}
          {bank?.window_full ? <p className="muted small">TensorBank lists its 200 newest items here; older ones waiting are in TensorBank’s work queue.</p> : null}
        </div>
      ) : null}
      <Outcomes v={v} />
      <p className="small">
        Last 30 days: {v.last_30_days.done} done with your plan{v.last_30_days.not_done ? `, ${v.last_30_days.not_done} not done` : ''}.
      </p>
      {v.uncertain.length ? (
        <div className="card" role="status" style={{ marginBottom: 8 }}>
          <p className="small" style={{ overflowWrap: 'anywhere' }}>
            {v.uncertain.length === 1 ? 'One item was' : `${v.uncertain.length} items were`} cut short (TensorSquare restarted, or the answer stopped mid-way). The call may
            have used your plan, so they aren’t tried again unless you ask.
          </p>
          {v.uncertain.map((u) => (
            <div key={u.work_id} className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <span>
                {TASK_WORDS[u.task] ?? u.task} · <Time value={u.finished_at} />
              </span>
              <Button size="sm" busy={runBusy === u.work_id} onClick={() => ask(u.work_id, [u.work_id])}>
                Try again with my plan
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button size="sm" variant="danger" busy={busy === 'out'} onClick={onSignOut}>
          Sign out
        </Button>
      </div>
    </>
  );
}
