import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { api } from '../api';
import { googleOn } from '../features';
import { useAction, useApi } from '../hooks';
import { useRoster } from '../roster';
import { BankLink } from '../components/Signpost';
import { HallSeen } from '../hall/seen';
import { IntakeCard } from './IntakeCard';
import { PlanCard } from './PlanCard';

// Connections: mail and Drive, agent-native sites, model endpoints and APIs, each added through one
// wizard (Type → Name → Access → Connect → Test). Credentials go into the vault through a one-time link the owner opens
// themselves; nothing on this screen ever shows one. Agents are added on Agents, Roads on Roads.

type Cap = 'off' | 'on' | 'held';
type Provider = 'google' | 'site' | 'model' | 'api';

interface CapDef {
  label: string;
  values: Cap[];
  unavailable?: string;
}
interface ProviderDef {
  class: string;
  label: string;
  identity: 'as_owner' | 'own';
  capabilities: Record<string, CapDef>;
  secrets: { name: string; label: string; optional?: boolean }[];
}
interface Check {
  path: 'read' | 'write' | 'deny';
  ok: boolean;
  detail: string;
}
interface SecretRequest {
  id: string;
  name: string;
  label: string;
  why: string;
  requested_by: string;
  created_at: string;
}
export interface ConnectionView {
  id: string;
  provider: Provider;
  provider_label: string;
  name: string;
  account: string | null;
  identity: 'as_owner' | 'own';
  status: 'setup' | 'connected' | 'disconnected';
  config: Record<string, unknown>;
  capabilities: Record<string, Cap>;
  capability_defs: Record<string, CapDef>;
  agents: string[];
  qualification: { at: string; ok: boolean; checks: Check[] } | null;
  secrets: { name: string; label: string; optional?: boolean; set: boolean; updated_at: string | null; last_used_at: string | null }[];
  signed_in: boolean | null;
  ops: { id: string; title: string; capability: string; held: boolean }[];
  usage: { calls: number; tokens: number; tokens_estimated: number } | null;
  secret_requests: SecretRequest[];
  rev: number;
  created_at: string;
}
export interface EffectView {
  id: string;
  op: string;
  title: string;
  args: Record<string, unknown>;
  args_hash: string;
  status: string;
  note: string | null;
  receipt: Record<string, unknown> | null;
  connection_name: string;
  actor_name: string;
  created_at: string;
  /** When it last changed (an effect held again starts a new wait: TensorHall's beacon counts each). */
  updated_at?: string;
}

const CAP_LABEL: Record<Cap, string> = { off: 'Off', on: 'Yes', held: 'With my approval' };
const STATUS_TONE = { setup: 'warn', connected: 'ok', disconnected: 'neutral' } as const;
const STATUS_LABEL = { setup: 'not tested yet', connected: 'connected', disconnected: 'disconnected' } as const;

const PROVIDERS: Provider[] = ['google', 'site', 'model', 'api'];

export function Connections() {
  const q = useApi<{ connections: ConnectionView[]; providers: Record<Provider, ProviderDef>; redirect_uri: string | null }>('/connections');
  // The wizard is in the address (?add=1, and ?type= for the kind of connection), so the palette, Setup and Today open
  // it at the step asked for (B24).
  const loc = useLocation();
  const adding = loc.query.get('add') === '1';
  const askedType = loc.query.get('type');
  const startType = PROVIDERS.find((p) => p === askedType && (p !== 'google' || googleOn())) ?? null;
  const setAdding = (on: boolean) => navigate(withQuery(loc, { add: on ? '1' : null, type: null }), { replace: !on });
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Connections</h1>
          <p className="muted">Accounts and services your agents may use for you. Credentials stay in the vault: your agents never see them.</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
          Add a connection
        </Button>
      </div>
      <p className="muted small">
        Agents are on <Link to="/agents">Agents</Link>, other Squares on <Link to="/roads">Roads</Link>, and TensorBank’s collectors under <BankLink to="/bank/sources" place="Sources" />.
      </p>
      {!q.data ? (
        <Skeleton lines={4} />
      ) : q.data.connections.length === 0 ? (
        <Empty icon="connections" title="Nothing connected yet">
          Connect {googleOn() ? 'a Google account, ' : ''}an agent-native site, a model endpoint or an API, and choose which of your agents may use it.
        </Empty>
      ) : (
        q.data.connections.map((c) => <ConnectionCard key={c.id} c={c} redirectUri={q.data!.redirect_uri ?? ''} onChanged={q.reload} />)
      )}
      <IntakeCard />
      <PlanCard />
      {q.data ? <AddConnection open={adding} startType={startType} onClose={() => setAdding(false)} providers={q.data.providers} redirectUri={q.data.redirect_uri ?? ''} onAdded={q.reload} /> : null}
    </div>
  );
}

/** Opens a one-time credential link (URL-mode entry): the owner types the value on their own page, never in a chat. */
function useEntryLink() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const open = (connectionId: string, name: string) =>
    void run(`enter:${name}`, async () => {
      const out = await api.post<{ url: string }>(`/connections/${connectionId}/secret-link`, { name });
      window.open(out.url, '_blank', 'noopener');
    });
  const openRequest = (requestId: string) =>
    void run(`req:${requestId}`, async () => {
      const out = await api.post<{ url: string }>(`/secret-requests/${requestId}/link`);
      window.open(out.url, '_blank', 'noopener');
    });
  return { busy, open, openRequest };
}

function Secrets({ c, onChanged }: { c: ConnectionView; onChanged: () => void }) {
  const { busy, open } = useEntryLink();
  if (c.secrets.length === 0) return null;
  return (
    <div className="field">
      <span>Credentials (in the vault)</span>
      <ul className="plain-list">
        {c.secrets.map((s) => (
          <li key={s.name} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Icon name={s.set ? 'lock' : 'key'} size={13} /> {s.label}
            {s.set ? (
              <span className="muted small">
                set <Time value={s.updated_at} />
                {s.last_used_at ? (
                  <>
                    , last used <Time value={s.last_used_at} />
                  </>
                ) : null}
              </span>
            ) : (
              <Badge tone={s.optional ? 'neutral' : 'warn'}>{s.optional ? 'optional' : 'needed'}</Badge>
            )}
            <Button size="sm" icon="key" busy={busy === `enter:${s.name}`} onClick={() => open(c.id, s.name)}>
              {s.set ? 'Replace' : 'Enter'}
            </Button>
          </li>
        ))}
      </ul>
      <p className="muted small">
        The link opens a page of your own Square, valid for 30 minutes and once. After entering it, <Button size="sm" variant="ghost" icon="refresh" onClick={onChanged}>refresh</Button>.
      </p>
    </div>
  );
}

function Checks({ q }: { q: ConnectionView['qualification'] }) {
  if (!q) return <p className="muted small">Not tested yet.</p>;
  return (
    <ul className="plain-list">
      {q.checks.map((x, i) => (
        <li key={i}>
          <Icon name={x.ok ? 'check' : 'x'} size={13} /> <strong>{x.path}</strong> {x.detail}
        </li>
      ))}
      <li className="muted small">
        Tested <Time value={q.at} />
      </li>
    </ul>
  );
}

/** Whether TensorBank reads Gmail, Drive and Calendar through this connection (server: bank/google.ts, B16). */
function BankGoogleBadge({ id }: { id: string }) {
  const q = useApi<{ state: 'off' | 'several' | 'needs_signin' | 'linking' | 'linked'; connection_id: string | null }>('/bank/google', { pollMs: 30_000 });
  const st = q.data;
  if (!st) return null;
  if (st.state === 'several') return <Badge tone="warn">more than one Google connection is marked: TensorBank reads none until one is</Badge>;
  if (st.state === 'needs_signin') return <Badge tone="warn">sign in again to let TensorBank read Gmail, Drive and Calendar</Badge>;
  if (st.connection_id !== id) return null;
  return st.state === 'linked' ? <Badge tone="ok">TensorBank reads through this</Badge> : <Badge tone="info">linking TensorBank…</Badge>;
}

function ConnectionCard({ c, redirectUri, onChanged }: { c: ConnectionView; redirectUri: string; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const { byId } = useRoster();
  const entry = useEntryLink();
  const [confirmOff, setConfirmOff] = useState(false);
  // Google off (N2, QC2-3): an existing Google connection is shown only as what it is and how to remove it; nothing
  // that sets it up, widens it, tests it or says what it would do.
  const inert = c.provider === 'google' && !googleOn();
  const caps = inert ? [] : Object.entries(c.capability_defs).filter(([, d]) => !d.unavailable);
  return (
    <section className="card" id={`connection-${c.id}`} style={{ marginBottom: 16 }}>
      <div className="card-head">
        <h2>
          <Icon name={c.provider === 'google' ? 'mail' : c.provider === 'model' ? 'sparkles' : c.provider === 'site' ? 'link' : 'database'} /> {c.name}{' '}
          <span className="muted small">
            {inert ? 'Google account, switched off' : c.provider_label}
            {c.account ? ` · ${c.account}` : ''}
          </span>
        </h2>
        <Badge tone={STATUS_TONE[c.status]}>{STATUS_LABEL[c.status]}</Badge>
      </div>
      <p className="muted small">
        Acts {c.identity === 'as_owner' ? 'as you' : 'under its own identity'} ·{' '}
        {c.agents.length ? `used by ${c.agents.map((a) => byId.get(a)?.name ?? 'a removed agent').join(', ')}` : 'no agent may use it yet'}
        {c.usage ? ` · today ${c.usage.calls} calls, ${c.usage.tokens.toLocaleString()} tokens` : ''}
      </p>
      {c.usage && (c.usage.calls > 0 || c.usage.tokens > 0) ? (
        <p className="muted small">
          {c.usage.tokens_estimated > 0
            ? `${(c.usage.tokens - c.usage.tokens_estimated).toLocaleString()} reported by the endpoint, ${c.usage.tokens_estimated.toLocaleString()} the Square’s own upper estimate (no usage came back). `
            : 'All reported by the endpoint. '}
          The budget is a ceiling your agents are held to, not a promise about the bill: your provider’s own figures are what you pay.
        </p>
      ) : null}
      <ul className="plain-list small">
        {caps.map(([k, d]) => (
          <li key={k}>
            <Icon name={c.capabilities[k] === 'off' ? 'x' : 'check'} size={12} /> {d.label}: {CAP_LABEL[c.capabilities[k] ?? 'off']}
            {k === 'collect' && c.capabilities.collect === 'on' && googleOn() ? <BankGoogleBadge id={c.id} /> : null}
          </li>
        ))}
      </ul>
      {c.status !== 'disconnected' && !inert ? <EditAccess c={c} onChanged={onChanged} /> : null}
      {(inert ? [] : c.secret_requests).map((r) => (
        <div key={r.id} className="callout tone-warn" style={{ marginBottom: 8 }}>
          <Icon name="key" />
          <div className="callout-body">
            <div className="callout-title">An agent needs {r.label.toLowerCase()}</div>
            {r.why ? <span className="untrusted">“{r.why}”</span> : null}{' '}
            <Button size="sm" busy={entry.busy === `req:${r.id}`} onClick={() => entry.openRequest(r.id)}>
              Enter it
            </Button>
          </div>
        </div>
      ))}
      {inert ? null : <Secrets c={c} onChanged={onChanged} />}
      {inert ? (
        // Google off (N2): the connection stays, doing nothing, until it is disconnected (which also revokes it at Google).
        <p className="muted small">Google is switched off on this Square: this connection does nothing. Disconnect it to remove your Square’s access at Google.</p>
      ) : c.provider === 'google' ? (
        <div className="field">
          <span>Google sign-in</span>
          <p className="small">
            {c.signed_in ? (
              <>
                <Icon name="check" size={13} /> Signed in{c.account ? ` as ${c.account}` : ''}. Turning on more below asks Google for those permissions when you sign in again.
              </>
            ) : (
              'Not signed in yet. Enter your OAuth app’s client ID and secret first.'
            )}
          </p>
          <p className="muted small">
            In your Google OAuth app, the authorized redirect URI is <code>{redirectUri}</code>.
          </p>
          <Button
            size="sm"
            icon="external"
            disabled={!c.secrets.every((s) => s.set || s.optional)}
            busy={busy === 'google'}
            onClick={() => void run('google', async () => void (window.location.href = (await api.post<{ url: string }>(`/connections/${c.id}/google/start`)).url))}
          >
            {c.signed_in ? 'Sign in again' : 'Sign in with Google'}
          </Button>
        </div>
      ) : null}
      {inert ? null : (
        <div className="field">
          <span>Test</span>
          <Checks q={c.qualification} />
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        {inert ? null : (
          <Button icon="flask" busy={busy === 'test'} onClick={() => void run('test', async () => (await api.post(`/connections/${c.id}/test`), onChanged()))}>
            Run the test
          </Button>
        )}
        <Button variant="ghost" icon="x" onClick={() => setConfirmOff(true)}>
          Disconnect
        </Button>
      </div>
      <Effects connectionId={c.id} />
      <Dialog
        open={confirmOff}
        onClose={() => setConfirmOff(false)}
        title={`Disconnect ${c.name}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmOff(false)}>
              Cancel
            </Button>
            <Button variant="primary" busy={busy === 'off'} onClick={() => void run('off', async () => (await api.post(`/connections/${c.id}/disconnect`), setConfirmOff(false), onChanged()), 'Disconnected.')}>
              Disconnect
            </Button>
          </>
        }
      >
        <p>It stops at once. Its credentials are destroyed, anything waiting for your approval is canceled{c.provider === 'google' ? ', and your Square’s access is revoked at Google' : ''}. To use it again, add it again.</p>
      </Dialog>
    </section>
  );
}

/**
 * Change what an existing connection lets which agents do (QC16-21), and a model endpoint's budget. Showing more is
 * admitted to history first on the server; changes waiting for you that no longer fit are canceled. For Google, new
 * permissions take effect when you sign in again.
 */
function EditAccess({ c, onChanged }: { c: ConnectionView; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const { list } = useRoster();
  const agents = list.filter((p) => p.kind === 'agent' && p.status !== 'removed');
  const [open, setOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(c.rev);
  const [caps, setCaps] = useState<Record<string, Cap>>(c.capabilities);
  const [who, setWho] = useState<string[]>(c.agents);
  const budget = (c.config.budget ?? null) as { calls_per_day: number; tokens_per_day: number; max_tokens_per_call: number } | null;
  const [calls, setCalls] = useState(budget?.calls_per_day ?? 0);
  const [tokens, setTokens] = useState(budget?.tokens_per_day ?? 0);
  useEffect(() => {
    if (!open) {
      setOpenedAt(c.rev);
      setCaps(c.capabilities);
      setWho(c.agents);
      setCalls(budget?.calls_per_day ?? 0);
      setTokens(budget?.tokens_per_day ?? 0);
    }
  }, [open, c, budget?.calls_per_day, budget?.tokens_per_day]);
  if (!open)
    return (
      <Button size="sm" variant="ghost" icon="edit" onClick={() => setOpen(true)}>
        Change access
      </Button>
    );
  const save = () =>
    void run('save', async () => {
      // The revision this editor was opened on: changed elsewhere meanwhile, the save is refused (QC17-14).
      await api.patch(`/connections/${c.id}`, {
        expected_rev: openedAt,
        capabilities: caps,
        agents: who,
        ...(c.provider === 'model' && budget ? { config: { ...c.config, budget: { ...budget, calls_per_day: calls, tokens_per_day: tokens } } } : {}),
      });
      setOpen(false);
      onChanged();
    }, c.provider === 'google' ? 'Saved. Sign in again to give Google any new permission.' : 'Saved.');
  return (
    <div className="field">
      <span>Access</span>
      {Object.entries(c.capability_defs).map(([k, d]) => (
        <label key={k} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ minWidth: 300 }}>{d.label}</span>
          <select value={caps[k] ?? 'off'} disabled={!!d.unavailable} onChange={(e) => setCaps({ ...caps, [k]: e.target.value as Cap })}>
            {d.values.map((v) => (
              <option key={v} value={v}>
                {CAP_LABEL[v]}
              </option>
            ))}
          </select>
        </label>
      ))}
      <div className="checks">
        {agents.map((a) => (
          <label key={a.id}>
            <input type="checkbox" checked={who.includes(a.id)} onChange={() => setWho(who.includes(a.id) ? who.filter((x) => x !== a.id) : [...who, a.id])} /> {a.name}
          </label>
        ))}
      </div>
      {c.provider === 'model' && budget ? (
        <div style={{ display: 'flex', gap: 12 }}>
          <label className="field">
            <span>Calls a day</span>
            <input type="number" min={1} max={10000} value={calls} onChange={(e) => setCalls(Number(e.target.value))} />
          </label>
          <label className="field">
            <span>Tokens a day</span>
            <input type="number" min={1000} max={10000000} step={1000} value={tokens} onChange={(e) => setTokens(Number(e.target.value))} />
          </label>
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 8 }}>
        <Button size="sm" variant="primary" busy={busy === 'save'} onClick={save}>
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Effects({ connectionId }: { connectionId: string }) {
  const q = useApi<{ effects: EffectView[] }>(`/connections/${connectionId}`);
  const list = q.data?.effects ?? [];
  if (list.length === 0) return null;
  return (
    <details style={{ marginTop: 12 }}>
      <summary className="small">Changes made through it ({list.length})</summary>
      <ul className="plain-list small">
        {list.map((e) => (
          <li key={e.id}>
            <Badge tone={e.status === 'done' ? 'ok' : e.status === 'held' ? 'warn' : e.status === 'unknown' || e.status === 'failed' ? 'err' : 'neutral'}>{e.status}</Badge> {e.title} by {e.actor_name} · <Time value={e.created_at} />
            {e.note ? <span className="muted"> · {e.note}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** A held change, for Today: what it would do, word for word, with Approve and Reject. */
/** A held change's arguments as lines to read, every one of them and each whole: a request ("PUT /docs/1") first, then
 * each value by its name, nested ones by the names on the way ("Body › Title"), at any depth. A list of plain values
 * reads as one line; an empty value says so. Nothing being approved is left out or cut short. */
export function effectLines(args: Record<string, unknown>): { name: string; value: string; empty?: boolean }[] {
  const cap = (k: string) => (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ');
  const out: { name: string; value: string; empty?: boolean }[] = [];
  const nested: typeof out = [];
  const request = typeof args.method === 'string' && typeof args.path === 'string';
  if (request) out.push({ name: 'Request', value: `${String(args.method)} ${String(args.path)}` });
  const plain = (v: unknown) => v === null || typeof v !== 'object';
  const walk = (o: Record<string, unknown> | unknown[], at: string[]) => {
    const entries = Array.isArray(o) ? o.map((v, i): [string, unknown] => [String(i + 1), v]) : Object.entries(o);
    for (const [k, v] of entries) {
      if (!at.length && request && (k === 'method' || k === 'path')) continue;
      const path = [...at, k];
      const name = path.map(cap).join(' › ');
      const into = at.length ? nested : out;
      if (v !== null && typeof v === 'object' && Object.keys(v).length && !(Array.isArray(v) && v.every(plain))) walk(v as Record<string, unknown>, path);
      else if (Array.isArray(v)) into.push(v.length ? { name, value: v.map(String).join(', ') } : { name, value: 'none', empty: true });
      else if (v !== null && typeof v === 'object') into.push({ name, value: 'none', empty: true });
      else if (v === '' || v === null) into.push({ name, value: v === '' ? 'empty' : 'none', empty: true });
      else into.push({ name, value: String(v) });
    }
  };
  walk(args, []);
  return [...out, ...nested];
}

/**
 * A held change that is a request to a website or an API ("PUT /docs/1"), as a person reads it before the request
 * itself: what it would do to which address, each value it would send, whole, and the condition it carries. Only what
 * the request says: never what is there now, which the Square doesn't know. Null for a change that isn't a request (a
 * mail, a share), whose details already read as plain lines.
 */
function requestWords(args: Record<string, unknown>, actor: string): { what: string; does: string; sends: ReturnType<typeof effectLines>; guard: string | null } | null {
  const { method, path, target, body, precondition, ...rest } = args;
  if (typeof method !== 'string' || typeof path !== 'string') return null;
  const m = method.toUpperCase();
  const where = typeof target === 'string' && target ? `${path} in “${target}”` : path;
  const does = m === 'DELETE' ? `It would delete ${where}.` : m === 'POST' ? `It would add this to ${where}:` : m === 'PATCH' ? `It would change ${where}, setting:` : `It would replace ${where} with:`;
  const sends = [
    ...(body !== null && typeof body === 'object' ? effectLines(body as Record<string, unknown>) : body === undefined || body === null || body === '' ? [] : [{ name: 'Content', value: String(body) }]),
    ...effectLines(rest),
  ];
  const etag = precondition !== null && typeof precondition === 'object' ? (precondition as Record<string, unknown>).etag : undefined;
  const guard =
    typeof etag === 'string' && etag
      ? `Only if it hasn’t changed since ${actor} read it (version ${etag.replace(/^"|"$/g, '')}).`
      : precondition !== undefined && precondition !== null
        ? `Only on this condition: ${effectLines({ precondition }).map((l) => `${l.name.replace(/^Precondition › /, '')} ${l.value}`).join(', ')}.`
        : null;
  return { what: typeof target === 'string' && target ? `change “${target}”` : `send ${m} ${path}`, does, sends, guard };
}

/** What became of a held change once the owner decided it, from the change the Square answered with: done only when it
 * is; anything else says what it is and where its details are. */
function decidedWords(e: EffectView, now: EffectView | undefined, approve: boolean): ['ok' | 'err' | 'info', string] {
  const change = `${e.actor_name}’s change through ${e.connection_name}`;
  const why = now?.note ? `: ${now.note.replace(/[.\s]*$/, '.')}` : '.';
  const where = `Its details are under Connections › ${e.connection_name}, Changes made through it.`;
  switch (now?.status) {
    case 'done':
      return ['ok', `Done: ${change} was made.`];
    case 'executing':
      return ['info', `Approved: ${change} is being made. ${where}`];
    case 'rejected':
      return approve ? ['err', `Not made: ${change} was rejected${why}`] : ['ok', `Rejected: ${change} was not made.`];
    case 'held':
      return ['err', `Not made: ${change} needs your approval again${why}`];
    case 'failed':
      return ['err', `Failed: ${change} was not made${why} ${where}`];
    case 'canceled':
      return ['err', `Cancelled: ${change} was not made${why} ${where}`];
    case 'unknown':
      return ['err', `Unclear: ${change} may or may not have happened${why} Check at ${e.connection_name}. ${where}`];
    default:
      return approve ? ['info', `Approved: ${change}. ${where}`] : ['ok', `Rejected: ${change} was not made.`];
  }
}

/**
 * A change an agent asked for, held for the owner. `summary` (Today's Needs you): what it would do, in plain words first
 * (a request to an API as what it changes and each value it sends, whole), then the same as the exact request and its raw
 * arguments, one step away. Nothing being approved is left out or cut short.
 */
export function HeldEffect({ e, onDone, summary }: { e: EffectView; onDone: () => void; summary?: boolean }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  // Said as it ended (QC1-11): the Square answers with the change as it is now, which isn't always done (approval
  // needed again, failed, cancelled, or unclear whether it happened).
  const decide = (approve: boolean) =>
    void run(approve ? 'yes' : 'no', async () => {
      const out = await api.post<{ effect?: EffectView }>(`/effects/${e.id}/decide`, { approve, args_hash: e.args_hash });
      onDone();
      const [tone, text] = decidedWords(e, out.effect, approve);
      toast(tone, text);
    });
  const [details, setDetails] = useState(false);
  if (summary) {
    const lines = effectLines(e.args);
    const plain = requestWords(e.args, e.actor_name);
    const wants = `${e.actor_name} wants to ${plain ? plain.what : e.title.toLowerCase()}`;
    const dl = (list: typeof lines) => (
      <dl className="effect-lines">
        {list.map((l) => (
          <div key={l.name}>
            <dt>{l.name}</dt>
            <dd className={l.empty ? 'effect-empty' : undefined}>{l.value}</dd>
          </div>
        ))}
      </dl>
    );
    return (
      <article className="held-card held-effect" aria-label={wants} data-focus-ctx={`effect:${e.id}`}>
        <HallSeen kind="effect" id={e.id} episode={e.updated_at} />
        <div className="held-title">
          <Icon name="send" size={15} />
          <span>{wants}</span>
          <span className="muted small held-effect-through">through {e.connection_name}</span>
          <span className="grow" />
          <span className="muted small">
            <Time value={e.created_at} />
          </span>
        </div>
        {e.note ? <p className="callout tone-warn small">{e.note}</p> : null}
        {plain ? (
          <div className="effect-plain">
            <p>{plain.does}</p>
            {plain.sends.length ? dl(plain.sends) : null}
            {plain.guard ? <p className="effect-guard">{plain.guard}</p> : null}
          </div>
        ) : lines.length ? (
          dl(lines)
        ) : null}
        <details className="effect-details" onToggle={(ev) => setDetails(ev.currentTarget.open)}>
          <summary>
            {plain ? (details ? 'Hide the exact request' : 'Show the exact request') : details ? 'Hide details' : 'Show details'}
            <span className="muted small">
              <span aria-hidden="true"> · </span>
              <span className="sr-only">: </span>
              {plain ? `${String(e.args.method).toUpperCase()} ${String(e.args.path)}` : 'the same, as the raw arguments it would send'}
            </span>
          </summary>
          {plain ? dl(lines) : null}
          <pre className="preview-pre">{JSON.stringify(e.args, null, 2)}</pre>
        </details>
        <div className="held-actions">
          <Button variant="primary" size="sm" icon="check" busy={busy === 'yes'} onClick={() => decide(true)}>
            Approve
          </Button>
          <Button variant="ghost" size="sm" icon="x" busy={busy === 'no'} onClick={() => decide(false)}>
            Reject
          </Button>
        </div>
      </article>
    );
  }
  return (
    <div className="card" style={{ marginBottom: 12 }} data-focus-ctx={`effect:${e.id}`}>
      <HallSeen kind="effect" id={e.id} episode={e.updated_at} />
      <div className="card-head">
        <h3>
          <Icon name="send" /> {e.actor_name} wants to: {e.title.toLowerCase()} <span className="muted small">through {e.connection_name}</span>
        </h3>
        <Time value={e.created_at} />
      </div>
      {e.note ? <p className="callout tone-warn small">{e.note}</p> : null}
      <pre className="preview-pre">{JSON.stringify(e.args, null, 2)}</pre>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button variant="primary" icon="check" busy={busy === 'yes'} onClick={() => decide(true)}>
          Approve
        </Button>
        <Button variant="ghost" icon="x" busy={busy === 'no'} onClick={() => decide(false)}>
          Reject
        </Button>
      </div>
    </div>
  );
}

// The Add wizard: Type → Name → Access → Connect → Test

const STEPS = ['Type', 'Name', 'Access', 'Connect', 'Test'];
const TYPES: { id: Provider | 'agent' | 'road' | 'device' | 'runner'; title: string; detail: string }[] = [
  { id: 'agent', title: 'An agent or bot', detail: 'ChatGPT, Claude Code, Cursor, T3, Grok, any MCP or A2A agent: added on Agents.' },
  { id: 'google', title: 'Mail and Drive (Google)', detail: 'Read, draft and (with your approval) send mail; read, write and share Drive files.' },
  { id: 'site', title: 'An agent-native site', detail: 'A site with llms.txt, an MCP server or an A2A card. Read-only.' },
  { id: 'model', title: 'A model endpoint', detail: 'OpenRouter or any OpenAI-compatible API, with a daily budget and a list of models.' },
  { id: 'api', title: 'A website or API', detail: 'Named targets your agents may read, and change only with your approval.' },
  { id: 'runner', title: 'A runner (your VPS or PC)', detail: 'Arrives with the Workbench.' },
  { id: 'road', title: 'Another Square', detail: 'Connected with a Road: on Roads.' },
  { id: 'device', title: 'A device', detail: 'TensorBank’s collectors:' },
];

interface Target {
  name: string;
  path_prefix: string;
  writable: boolean;
}

function AddConnection({ open, startType, onClose, providers, redirectUri, onAdded }: { open: boolean; startType: Provider | null; onClose: () => void; providers: Record<Provider, ProviderDef>; redirectUri: string; onAdded: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const { list } = useRoster();
  const agents = list.filter((p) => p.kind === 'agent' && p.status !== 'removed');
  const [step, setStep] = useState(0);
  const [type, setType] = useState<Provider | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [models, setModels] = useState('');
  const [calls, setCalls] = useState(100);
  const [tokens, setTokens] = useState(200_000);
  const [authHeader, setAuthHeader] = useState('authorization');
  const [targets, setTargets] = useState<Target[]>([{ name: 'main', path_prefix: '/', writable: false }]);
  const [caps, setCaps] = useState<Record<string, Cap>>({});
  const [who, setWho] = useState<string[]>([]);
  const [identity, setIdentity] = useState<'as_owner' | 'own'>('own');
  const [made, setMade] = useState<ConnectionView | null>(null);
  useEffect(() => {
    if (!open) {
      setStep(0);
      setType(null);
      setName('');
      setUrl('');
      setModels('');
      setTargets([{ name: 'main', path_prefix: '/', writable: false }]);
      setCaps({});
      setWho([]);
      setMade(null);
    }
  }, [open]);
  // Opened for one kind (Connect Google, Add a model endpoint): straight to naming it, once, as it opens.
  const opened = useRef(false);
  useEffect(() => {
    if (open && !opened.current && startType) {
      setType(startType);
      setStep(1);
    }
    opened.current = open;
  }, [open, startType]);
  const def = type ? providers[type] : null;
  useEffect(() => {
    if (def) {
      setIdentity(def.identity);
      setCaps(Object.fromEntries(Object.entries(def.capabilities).map(([k, d]) => [k, d.values.includes('on') && (k === 'read' || k === 'call' || k === 'mail_read' || k === 'drive_read') ? 'on' : 'off'])));
    }
  }, [def]);
  const config = (): unknown => {
    if (type === 'site') return { url: url.trim() };
    if (type === 'model') return { base_url: url.trim() || undefined, models: models.split(/[\s,]+/).filter(Boolean), budget: { calls_per_day: calls, tokens_per_day: tokens } };
    if (type === 'api') return { base_url: url.trim(), auth_header: authHeader.trim() || 'authorization', targets };
    return {};
  };
  const create = () =>
    void run('create', async () => {
      const out = await api.post<{ connection: ConnectionView }>('/connections', { provider: type, name: name.trim(), identity, config: config(), capabilities: caps, agents: who });
      setMade(out.connection);
      onAdded();
    });
  const refresh = async () => {
    if (!made) return;
    setMade((await api.get<{ connection: ConnectionView }>(`/connections/${made.id}`)).connection);
  };
  const test = () =>
    void run('test', async () => {
      const out = await api.post<{ connection: ConnectionView }>(`/connections/${made!.id}/test`);
      setMade(out.connection);
      onAdded();
    });
  const nameOk = name.trim().length > 0 && (type === 'google' || url.trim().length > 0 || type === 'model') && (type !== 'model' || models.trim().length > 0);
  const toggle = (id: string) => setWho(who.includes(id) ? who.filter((x) => x !== id) : [...who, id]);
  const opsOn = def ? Object.values(caps).filter((v) => v !== 'off').length : 0;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add a connection"
      wide
      footer={
        <>
          {step > 0 && step < 3 ? (
            <Button variant="ghost" onClick={() => setStep(step - 1)}>
              Back
            </Button>
          ) : null}
          {step === 0 ? (
            <Button variant="primary" disabled={!type} onClick={() => setStep(1)}>
              Next
            </Button>
          ) : step === 1 ? (
            <Button variant="primary" disabled={!nameOk} onClick={() => setStep(2)}>
              Next
            </Button>
          ) : step === 2 ? (
            <Button variant="primary" onClick={() => setStep(3)}>
              Next
            </Button>
          ) : step === 3 ? (
            made ? (
              <Button variant="primary" onClick={() => setStep(4)}>
                Next: test it
              </Button>
            ) : (
              <Button variant="primary" icon="plus" busy={busy === 'create'} onClick={create}>
                Add it
              </Button>
            )
          ) : (
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          )}
        </>
      }
    >
      <div className="wizard-steps" aria-label="Steps">
        {STEPS.map((s, i) => (
          <span key={s} className={i === step ? 'on' : ''}>
            {i < step ? <Icon name="check" size={12} /> : null}
            {s}
          </span>
        ))}
      </div>
      {step === 0 ? (
        <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
          {TYPES.filter((t) => t.id !== 'google' || googleOn()).map((t) => {
            const elsewhere = t.id === 'agent' || t.id === 'road' || t.id === 'device' || t.id === 'runner';
            return (
              <label key={t.id} className={elsewhere ? 'muted' : ''}>
                <input type="radio" disabled={elsewhere} checked={type === t.id} onChange={() => setType(t.id as Provider)} /> <strong>{t.title}</strong> <span className="small">{t.detail}</span>{' '}
                {t.id === 'agent' ? <Link to="/agents">Agents</Link> : t.id === 'road' ? <Link to="/roads">Roads</Link> : t.id === 'device' ? <BankLink to="/bank/sources" place="Sources" /> : t.id === 'runner' ? <Badge tone="info">later build</Badge> : null}
              </label>
            );
          })}
        </div>
      ) : step === 1 && def ? (
        <>
          <label className="field">
            <span>Name</span>
            <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={type === 'google' ? 'My Gmail' : type === 'model' ? 'OpenRouter' : 'Name it'} autoFocus />
          </label>
          {type === 'site' ? (
            <label className="field">
              <span>Its address</span>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com" />
            </label>
          ) : null}
          {type === 'model' ? (
            <>
              <label className="field">
                <span>Endpoint (OpenAI-compatible; empty for OpenRouter)</span>
                <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://openrouter.ai/api/v1" />
              </label>
              <label className="field">
                <span>Models agents may use (one per line)</span>
                <textarea rows={3} value={models} onChange={(e) => setModels(e.target.value)} placeholder="anthropic/claude-sonnet-5.5" />
              </label>
              <div style={{ display: 'flex', gap: 12 }}>
                <label className="field">
                  <span>Calls a day</span>
                  <input type="number" min={1} max={10000} value={calls} onChange={(e) => setCalls(Number(e.target.value))} />
                </label>
                <label className="field">
                  <span>Tokens a day</span>
                  <input type="number" min={1000} max={10000000} step={1000} value={tokens} onChange={(e) => setTokens(Number(e.target.value))} />
                </label>
              </div>
            </>
          ) : null}
          {type === 'api' ? (
            <>
              <label className="field">
                <span>Base address</span>
                <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://api.example.com/v1" />
              </label>
              <label className="field">
                <span>Auth header name (its value goes in the vault)</span>
                <input value={authHeader} onChange={(e) => setAuthHeader(e.target.value)} />
              </label>
              <div className="field">
                <span>Named targets (what agents may reach under the base address)</span>
                {targets.map((t, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
                    <input value={t.name} onChange={(e) => setTargets(targets.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} placeholder="name" />
                    <input value={t.path_prefix} onChange={(e) => setTargets(targets.map((x, j) => (j === i ? { ...x, path_prefix: e.target.value } : x)))} placeholder="/path" />
                    <label className="small">
                      <input type="checkbox" checked={t.writable} onChange={(e) => setTargets(targets.map((x, j) => (j === i ? { ...x, writable: e.target.checked } : x)))} /> changes allowed
                    </label>
                    {targets.length > 1 ? (
                      <Button size="sm" variant="ghost" icon="x" onClick={() => setTargets(targets.filter((_, j) => j !== i))}>
                        Remove
                      </Button>
                    ) : null}
                  </div>
                ))}
                <Button size="sm" icon="plus" onClick={() => setTargets([...targets, { name: '', path_prefix: '/', writable: false }])}>
                  Add a target
                </Button>
              </div>
            </>
          ) : null}
          {type === 'google' ? <p className="muted small">You’ll sign in with your own Google OAuth app (its client ID and secret go in the vault next).</p> : null}
        </>
      ) : step === 2 && def ? (
        <>
          <div className="field">
            <span>What it lets your agents do</span>
            {Object.entries(def.capabilities).map(([k, d]) => (
              <label key={k} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ minWidth: 300 }}>{d.label}</span>
                <select value={caps[k] ?? 'off'} disabled={!!d.unavailable} onChange={(e) => setCaps({ ...caps, [k]: e.target.value as Cap })}>
                  {d.values.map((v) => (
                    <option key={v} value={v}>
                      {CAP_LABEL[v]}
                    </option>
                  ))}
                </select>
                {d.unavailable ? <span className="muted small">{d.unavailable}</span> : null}
              </label>
            ))}
          </div>
          <div className="field">
            <span>Which of your agents may use it</span>
            {agents.length === 0 ? <p className="muted small">No agents yet: add them on Agents, then come back.</p> : null}
            <div className="checks">
              {agents.map((a) => (
                <label key={a.id}>
                  <input type="checkbox" checked={who.includes(a.id)} onChange={() => toggle(a.id)} /> {a.name}
                </label>
              ))}
            </div>
          </div>
          <p className="small">
            <strong>
              {who.length} of {agents.length}
            </strong>{' '}
            agents may use it, for <strong>{opsOn}</strong> of {Object.keys(def.capabilities).length} things. An agent’s “Always deny” rows still win; sends and shares always wait for you.
          </p>
        </>
      ) : step === 3 && def ? (
        <>
          <div className="field">
            <span>Who it acts as</span>
            <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <label>
                <input type="radio" disabled={!!made} checked={identity === 'as_owner'} onChange={() => setIdentity('as_owner')} /> As you (your account: what it does is done in your name)
              </label>
              <label>
                <input type="radio" disabled={!!made} checked={identity === 'own'} onChange={() => setIdentity('own')} /> Under its own identity (a key or account of its own)
              </label>
            </div>
            <p className="muted small">This is shown on the connection and in Activity with everything it does.</p>
          </div>
          {made ? (
            <>
              <Secrets c={made} onChanged={() => void refresh()} />
              {made.provider === 'google' ? (
                <div className="field">
                  <span>Sign in</span>
                  <p className="muted small">
                    In your Google OAuth app, add the redirect URI <code>{redirectUri}</code>. Then:
                  </p>
                  <Button
                    icon="external"
                    disabled={!made.secrets.every((s) => s.set || s.optional)}
                    busy={busy === 'google'}
                    onClick={() => void run('google', async () => void (window.location.href = (await api.post<{ url: string }>(`/connections/${made.id}/google/start`)).url))}
                  >
                    Sign in with Google
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="muted small">Adding it records it in history first. Then you enter its credentials, each on a page of its own.</p>
          )}
        </>
      ) : step === 4 && made ? (
        <>
          <p>The test reads through it, shows how changes are handled, and checks that what it must refuse is refused.</p>
          <Checks q={made.qualification} />
          <Button icon="flask" busy={busy === 'test'} onClick={test}>
            Run the test
          </Button>
        </>
      ) : null}
    </Dialog>
  );
}
