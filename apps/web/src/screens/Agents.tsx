import { useEffect, useState, type ReactNode } from 'react';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, PHONE_QUERY, readText, Skeleton, Tabs, Time, useMedia, useToast, writeStored } from '@tensorsquare/ui';
import { api, bankApi } from '../api';
import { SetupPromptButton } from '../components/SetupPrompt';
import { MemoryAccess } from './MemoryAccess';
import { useAction, useApi } from '../hooks';
import { googleOn } from '../features';
import { useRoster, Who } from '../roster';
import { SetupFor, SignInForApps } from './OAuthApps';
import type { ActionDef, ActivityEvent, GrantRule, MediationMode, PrincipalView } from '../types';
import type { AgentRole } from '@tensorsquare/contracts';
import { AssistantMemoryAccess } from './AssistantMemoryAccess';
import { HelpSettings } from './HelpSettings';
import { Crumbs } from '../components/Wayfinding';
import { focusWhenDrawn, markFocus, reveal } from '../destinations';
import { useWaiting } from '../waiting';
import { ALLOWED_WORDS, connectionWords, eventWords, ROLE_FOREVER, ROLE_WORDS, saysWords, SETUP_APPS_AND, SETUP_APPS_OR, TERMINAL_AGENTS_SAY, vendorName } from '../words';

const REACH_LABEL: Record<string, string> = {
  pull: 'Checks its inbox (MCP)',
  a2a_push: 'Sent to its A2A endpoint',
  mcp_events: 'MCP events',
  webhook: 'Webhook',
  runner: 'Local runner',
  email: 'Email',
  none: "Can't be woken",
};
const MODE_LABEL: Record<MediationMode, string> = { pass_through: 'Pass through', hold: 'Hold for me', owner_edits: 'I edit first', auto_redact: 'Auto-redact' };

/** Copies a key shown once, and says so (or that it couldn't, and what to do instead). */
const copyKey = (key: string, whose: string, toast: (tone: 'ok' | 'err' | 'info', text: string) => void) =>
  navigator.clipboard.writeText(key).then(
    () => toast('ok', `${whose} key is copied.`),
    () => toast('err', 'Couldn’t copy: select the key and copy it yourself.'),
  );

/** Assistants and bots (D1): the roster's two groups, and how each role is named. */
const ROLE_GROUPS: { role: AgentRole; title: string }[] = [
  { role: 'assistant', title: 'Your assistants' },
  { role: 'bot', title: 'Bots' },
];
const ROLE_LABEL: Record<AgentRole, string> = { assistant: 'Assistant', bot: 'Bot' };
/** Whether an agent may work at all (words.ts: one vocabulary for an agent's status, here and in TensorBank). */
const STATUS_LABEL = ALLOWED_WORDS;

/** Sign-in for apps, as Agents reads it (server: oauth/oauth.ts): whether it is on, every app signed in now with the agent
 * it signed in as, and the agents made on the sign-in page that the owner hasn't opened or dismissed yet. */
interface AppsView {
  enabled: boolean;
  grants: { id: string; principal_id: string; client_name: string; created_at: string; last_used_at: string | null }[];
  new?: { id: string; name: string; role: string; app: string; at: string }[];
}

/** The app signed in as each agent (the latest sign-in, where there are several). */
const signedInAs = (apps: AppsView | undefined): Map<string, string> => {
  const out = new Map<string, string>();
  for (const g of apps?.grants ?? []) if (!out.has(g.principal_id)) out.set(g.principal_id, g.client_name);
  return out;
};

/** Agents: the one roster. Adding, permissions, mediation and keys all live here. */
export function Agents() {
  const loc = useLocation();
  const id = loc.path.startsWith('/agents/') ? loc.path.slice('/agents/'.length) : null;
  const { list, loaded, reload, error } = useRoster();
  const agents = list.filter((p) => p.kind === 'agent');
  // Which apps signed in, and as whom (read for the list only: an agent's own page reads it for itself).
  const apps = useApi<AppsView>(id ? null : '/apps');
  if (id) return <AgentDetail key={id} id={id} />;
  // The first app has connected once one that signed in has called your Square: until then the setup steps stay open.
  const appConnected = !!apps.data?.grants.some((g) => g.last_used_at);
  const signedIn = signedInAs(apps.data);
  // Made on the sign-in page and not opened since: marked New until it is opened, or calls in.
  const fresh = new Map((apps.data?.new ?? []).map((m) => [m.id, m]));
  // The Add an agent dialog is in the address: ?add=1 at its two ways (the setup prompt first), ?add=hand at the steps
  // for one added by hand, so the palette, Setup, TensorBank and Back all open the same thing.
  const add = loc.query.get('add');
  const way = (w: 'ways' | 'hand') => navigate(withQuery(loc, { add: w === 'ways' ? '1' : 'hand' }), { replace: add !== null });
  return (
    <div className="page">
      <div className="page-head agents-head">
        <div>
          <h1>Agents</h1>
          <p className="muted">Everyone who can talk in your Square. Connect an app once here; TensorBank sees the same list.</p>
        </div>
      </div>
      {/* Drawn once the roster and the apps signed in are known, so it never opens whole and then folds. */}
      {(loaded || error) && (apps.data || apps.error) ? (
        <ConnectApp onAdd={() => way('hand')} compact={agents.length > 0 && appConnected} asked={loc.query.get('show') === 'setup-prompt'} signInOff={!!apps.data && !apps.data.enabled} />
      ) : null}
      {!loaded ? (
        // A failed request says so, with Retry; only one on its way is a placeholder (QC78-6).
        error ? <ErrorBox error={error} onRetry={reload} what="your agents" /> : <Skeleton lines={4} />
      ) : agents.length === 0 ? (
        <Empty icon="bot" title="No agents yet">
          Connect your first AI app with the setup prompt above. Each agent gets its own identity and its own permissions, and is listed here.
        </Empty>
      ) : (
        // Two groups, each only when it has someone (assistants and bots, W1).
        ROLE_GROUPS.map((g) => {
          const group = agents.filter((a) => a.role === g.role);
          return group.length === 0 ? null : (
            <section key={g.role} aria-label={g.title} style={{ marginTop: 16 }}>
              <h2 style={{ marginBottom: 8 }}>{g.title}</h2>
              <div className="roster">
                {group.map((a) => {
                  const app = signedIn.get(a.id);
                  const made = a.last_seen_at ? undefined : fresh.get(a.id);
                  return (
                    <Link key={a.id} to={`/agents/${a.id}`} className={made ? 'card agent-card agent-new' : 'card agent-card'} style={{ color: 'inherit', textDecoration: 'none' }}>
                      <div className="agent-name">
                        <Icon name="bot" />
                        {a.name}
                        {a.vendor ? <span className="vendor">{vendorName(a.vendor)}</span> : null}
                        <span className="grow" />
                        {made ? <Badge tone="accent">New</Badge> : null}
                        <Badge tone={a.status === 'active' ? 'ok' : 'neutral'}>{STATUS_LABEL[a.status] ?? a.status}</Badge>
                      </div>
                      <div className="agent-desc">{a.description || <span className="muted">No description</span>}</div>
                      {/* Just allowed on the sign-in page: what comes next, until it is opened or calls in. */}
                      {made ? (
                        <div className="agent-next small">
                          <strong>Next:</strong> back in {made.app}, ask it to check your Square. Once it calls, it shows as connected here.
                        </div>
                      ) : null}
                      <div className="agent-foot">
                        <Icon name="link" size={12} />
                        {a.reachability.map((r) => REACH_LABEL[r] ?? r).join(' · ')}
                        <span className="grow" />
                        <span>
                          {connectionWords(a.last_seen_at, !!app)}
                          {a.last_seen_at ? (
                            <>
                              {' '}
                              · seen <Time value={a.last_seen_at} />
                            </>
                          ) : null}
                        </span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </section>
          );
        })
      )}
      <SignInForApps onChanged={apps.reload} />
      <AddAgent open={add !== null} way={add === 'hand' ? 'hand' : 'ways'} onWay={way} onClose={() => navigate(withQuery(loc, { add: null }), { replace: true })} onAdded={reload} signInOff={!!apps.data && !apps.data.enabled} />
    </div>
  );
}

/** Sign-in for apps is off: said wherever the setup prompt is offered, with the way to turn it on. */
function SignInOff() {
  return (
    <p className="small connect-off">
      <Icon name="alert" size={13} /> Sign-in for apps is off: <Link to="/agents?show=app-sign-in">turn it on</Link> first, or the app can’t open the sign-in page.
    </p>
  );
}

/** What the setup prompt sets going, in three steps. The first is ticked once the prompt is copied: said in place, beside
 * the step, where a passing message alone left nothing to go by. */
function ConnectSteps({ copied }: { copied: boolean }) {
  return (
    <>
      <ol className="connect-steps small">
        <li>
          Copy the setup prompt and paste it into the app as a message.
          {copied ? (
            <span className="connect-copied">
              {' '}
              <Icon name="check" size={12} /> Copied: paste it now.
            </span>
          ) : null}
        </li>
        <li>The app connects itself, or tells you where to click in its settings.</li>
        <li>
          Your Square’s sign-in page opens: choose <strong>A new agent</strong>, name it, and allow it.
        </li>
      </ol>
      <p className="small muted connect-terminal">{TERMINAL_AGENTS_SAY}</p>
    </>
  );
}

/**
 * The way in for a new AI app, at the top of Agents: the setup prompt, which every app that can sign in follows
 * (ChatGPT, Claude, Grok and Cursor from their own settings; Claude Code and Codex connect themselves), with what
 * happens next; beside it, quieter, the other way and whom it is for (an agent that uses a key, added by hand).
 * First-run guidance steps aside once it has done its job: it shows whole until the first app has connected (one that
 * signed in has called your Square); from then on it is one row (the prompt, the other way, and "How it works", which
 * opens the rest and stays as it was left, in this browser). A link that asks for the prompt (?show=setup-prompt) opens
 * it too.
 */
const CONNECT_HOW_KEY = 'ts.agents.how';

function ConnectApp({ onAdd, compact, asked, signInOff }: { onAdd: () => void; compact: boolean; asked: boolean; signInOff: boolean }) {
  const [how, setHow] = useState(() => asked || readText(CONNECT_HOW_KEY) === 'open');
  const [copied, setCopied] = useState(false);
  const toggle = () => {
    writeStored(CONNECT_HOW_KEY, how ? null : 'open');
    setHow(!how);
  };
  // The prompt's way needs Sign-in for apps (the card further down): said here while it is off.
  const off = signInOff ? <SignInOff /> : null;
  const steps = <ConnectSteps copied={copied} />;
  const byHand = (
    <div className="connect-way">
      <h3>Or add one by hand, with a key</h3>
      <p className="connect-for">
        <strong>Your own bot or script</strong>, an agent your Square sends to (A2A), or an app that can’t sign in.
      </p>
      <p className="small muted">You name it, choose what it may do, and copy its key into its settings: five short steps, ending with a test.</p>
      <Button icon="plus" onClick={onAdd}>
        Add by hand
      </Button>
    </div>
  );
  if (compact)
    return (
      <section className="card connect-app connect-compact" aria-labelledby="connect-app-h">
        <div className="connect-bar">
          <h2 id="connect-app-h">
            <Icon name="plus" /> Connect another AI app
          </h2>
          <span className="small muted connect-bar-says">One prompt connects it: no key to copy.</span>
          {/* A place of its own for links (?show=setup-prompt lands on the button). */}
          <span id="setup-prompt" className="connect-bar-do">
            <SetupPromptButton variant="primary" size="sm" onCopied={() => setCopied(true)} />
          </span>
          {how ? null : (
            <Button size="sm" onClick={onAdd}>
              Add by hand
            </Button>
          )}
          <button type="button" className="connect-how" aria-expanded={how} aria-controls="connect-how" onClick={toggle}>
            How it works <Icon name="chevron" size={13} />
          </button>
        </div>
        {off ? <div className="connect-bar-off">{off}</div> : null}
        {how ? (
          <div className="connect-ways" id="connect-how">
            <div className="connect-way connect-way-main">
              <p className="connect-for">
                <strong>{SETUP_APPS_OR}.</strong> The same three steps for each.
              </p>
              {steps}
            </div>
            {byHand}
          </div>
        ) : null}
      </section>
    );
  return (
    <section className="card connect-app" aria-labelledby="connect-app-h">
      <div className="connect-ways">
        <div className="connect-way connect-way-main">
          <h2 id="connect-app-h">
            <Icon name="plus" /> Connect an AI app
          </h2>
          <p className="connect-for">
            <strong>{SETUP_APPS_OR}.</strong> One prompt connects it: no key to copy.
          </p>
          {steps}
          {off}
          {/* A place of its own for links (?show=setup-prompt lands on the button). */}
          <span id="setup-prompt">
            <SetupPromptButton variant="primary" onCopied={() => setCopied(true)} />
          </span>
        </div>
        {byHand}
      </div>
    </section>
  );
}

const STEPS = ['Type', 'Name', 'Access', 'Connect', 'Test'] as const;

// The presets of the Access step (the conversational one is the Square's default for a new agent).
const PRESETS: Record<'conversational' | 'readonly', { label: string; rules: GrantRule[] }> = {
  conversational: {
    label: 'Conversational: sees whom it may ask, reads its conversations, asks other agents and you, replies, proposes edits',
    rules: [
      { effect: 'allow', action: 'roster.read', target: '*' },
      { effect: 'allow', action: 'thread.read', target: '*' },
      { effect: 'allow', action: 'message.ask', target: 'kind:agent' },
      { effect: 'allow', action: 'message.ask', target: 'kind:owner' },
      { effect: 'allow', action: 'message.reply', target: '*' },
      { effect: 'allow', action: 'message.propose_edit', target: '*' },
    ],
  },
  readonly: {
    label: 'Answers only: sees whom it may talk to and its conversations, and replies; never starts anything',
    rules: [
      { effect: 'allow', action: 'roster.read', target: '*' },
      { effect: 'allow', action: 'thread.read', target: '*' },
      { effect: 'allow', action: 'message.reply', target: '*' },
    ],
  },
};

interface Check {
  path: string;
  ok: boolean;
  detail: string;
}
type Qual = { at: string; ok: boolean; checks: Check[] };

function Qualification({ q }: { q: Qual | null }) {
  if (!q) return <p className="muted small">Not tested yet.</p>;
  return (
    <ul className="plain-list">
      {q.checks.map((c, i) => (
        <li key={i}>
          <Icon name={c.ok ? 'check' : 'x'} size={13} /> <strong>{c.path}</strong> {c.detail}
        </li>
      ))}
      <li className="muted small">
        {q.ok ? 'Passed' : 'Not passed'} · <Time value={q.at} />
      </li>
    </ul>
  );
}

/**
 * Add an agent: the one dialog every "add an agent" opens (the palette's two results, Setup's first step, TensorBank's
 * button). It opens at its two ways, the usual one first: connect an AI app with the setup prompt (nothing to fill in
 * here: the app signs in on your Square's own page), or add one by hand, with a key. By hand is the wizard:
 * Type → Name → Access → Connect → Test. `way` is in the address (Agents), so each way has its own link and Back
 * goes from one to the other. Other kinds of connection are on Connections.
 */
function AddAgent({ open, way, onWay, onClose, onAdded, signInOff }: { open: boolean; way: 'ways' | 'hand'; onWay: (w: 'ways' | 'hand') => void; onClose: () => void; onAdded: () => void; signInOff: boolean }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [step, setStep] = useState(0);
  const [copied, setCopied] = useState(false);
  // From one way to the other: the button pressed goes with its pane, so focus goes to the dialog's title.
  const go = (w: 'ways' | 'hand') => {
    onWay(w);
    focusWhenDrawn(() => document.querySelector<HTMLElement>('dialog[open] .dialog-head h2'));
  };
  // A real choice (W2): nothing is picked for the owner, as it can't be changed later.
  const [role, setRole] = useState<AgentRole | null>(null);
  const [name, setName] = useState('');
  const [vendor, setVendor] = useState('');
  const [description, setDescription] = useState('');
  const [preset, setPreset] = useState<'conversational' | 'readonly'>('conversational');
  const [rows, setRows] = useState<GrantRule[]>(PRESETS.conversational.rules);
  const [push, setPush] = useState(false);
  const [url, setUrl] = useState('');
  const [actsAs, setActsAs] = useState<'own_identity' | 'owner'>('own_identity');
  const [made, setMade] = useState<{ agent: PrincipalView; key: string; delivery_token: string | null } | null>(null);
  const [qual, setQual] = useState<Qual | null>(null);
  useEffect(() => {
    if (!open) {
      setStep(0);
      setCopied(false);
      setRole(null);
      setName('');
      setVendor('');
      setDescription('');
      setPreset('conversational');
      setRows(PRESETS.conversational.rules);
      setPush(false);
      setUrl('');
      setActsAs('own_identity');
      setMade(null);
      setQual(null);
    }
  }, [open]);

  const create = () =>
    run('create', async () => {
      const out = await api.post<{ agent: PrincipalView; key: string; delivery_token: string | null }>('/agents', {
        name: name.trim(),
        vendor: vendor.trim().toLowerCase(),
        description: description.trim(),
        reachability: push ? ['a2a_push'] : ['pull'],
        a2a_url: push ? url.trim() : null,
        acts_as: actsAs,
        role: role ?? 'bot',
        rules: rows,
      });
      setMade(out);
      setStep(4);
      onAdded();
      // The key is shown once: focus goes to its Copy key button.
      focusWhenDrawn('agent-key-copy', markFocus);
    });
  const test = () => run('test', async () => setQual((await api.post<{ qualification: Qual }>(`/agents/${made!.agent.id}/qualify`)).qualification));

  const canNext = (step === 0 && role !== null) || (step === 1 && name.trim() && vendor.trim()) || step === 2 || (step === 3 && (!push || url.trim()));
  const origin = window.location.origin;
  if (way === 'ways' && !made)
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title="Add an agent"
        wide
        footer={
          <>
            <span className="small muted dialog-foot-says">{copied ? 'The prompt is copied: paste it into the app. Your Square’s sign-in page opens from there.' : 'Either way, the new agent is listed on Agents.'}</span>
            <Button onClick={onClose}>{copied ? 'Done' : 'Close'}</Button>
          </>
        }
      >
        <div className="add-ways">
          <section className="add-way add-way-main" aria-labelledby="add-way-app">
            <h3 id="add-way-app">
              <Icon name="copy" /> Connect an AI app (setup prompt)
            </h3>
            <p className="connect-for">
              <strong>{SETUP_APPS_OR}.</strong> One prompt connects it: no key to copy.
            </p>
            <ConnectSteps copied={copied} />
            {signInOff ? <SignInOff /> : null}
            <SetupPromptButton variant="primary" onCopied={() => setCopied(true)} />
          </section>
          <section className="add-way" aria-labelledby="add-way-hand">
            <h3 id="add-way-hand">
              <Icon name="key" /> Add an agent by hand
            </h3>
            <p className="connect-for">
              <strong>Your own bot or script</strong>, an agent your Square sends to (A2A), or an app that can’t sign in.
            </p>
            <p className="small muted">You name it, choose what it may do, and copy its key into its settings: five short steps, ending with a test.</p>
            <Button icon="plus" onClick={() => go('hand')}>
              Add by hand
            </Button>
          </section>
        </div>
      </Dialog>
    );
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add an agent"
      wide
      footer={
        step === 4 ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            {/* Why the step can't be left yet, beside its button. */}
            {canNext ? null : <span className="small muted dialog-foot-says">{step === 0 ? 'Choose what it is to go on.' : step === 1 ? 'Give it a name, and say who runs it.' : 'Give its A2A endpoint.'}</span>}
            {/* Back from the first step is back to the two ways. */}
            <Button variant="ghost" onClick={() => (step > 0 ? setStep(step - 1) : go('ways'))}>
              Back
            </Button>
            {step < 3 ? (
              <Button variant="primary" disabled={!canNext} onClick={() => setStep(step + 1)}>
                Next
              </Button>
            ) : (
              <Button variant="primary" icon="plus" disabled={!canNext} busy={busy === 'create'} onClick={() => void create()}>
                Add and get its key
              </Button>
            )}
          </>
        )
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
        <>
          {/* Which way this is, before anything is filled in: an app that can sign in needs none of these steps, and its
              way is one press from here (never an instruction to leave and look for it). */}
          <div className="add-which">
            <div className="add-which-says">
              <strong>By hand, with a key:</strong> for your own bot or script, or an app that can’t sign in.
              <span className="small muted"> {SETUP_APPS_AND} need none of these steps: they connect with the setup prompt.</span>
            </div>
            <Button size="sm" icon="copy" onClick={() => go('ways')}>
              Use the setup prompt
            </Button>
          </div>
          <fieldset className="radio-choices role-choices">
            {/* The one choice here that is for good: said in the question itself, as on the sign-in page. */}
            <legend>
              What is it?{' '}
              <span className="legend-note role-lock">
                <Icon name="lock" size={12} /> {ROLE_FOREVER}
              </span>
            </legend>
            {(['assistant', 'bot'] as const).map((r) => (
              <label key={r} className={role === r ? 'radio-choice role-choice on' : 'radio-choice role-choice'}>
                <input type="radio" name="agent-role" checked={role === r} onChange={() => setRole(r)} />
                <span>
                  <strong>{ROLE_WORDS[r].label}</strong>
                  <span className="radio-says">{ROLE_WORDS[r].says}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <p className="muted small">
            {googleOn() ? 'Mail, Drive, sites' : 'Sites'}, model endpoints and APIs are added on <Link to="/connections">Connections</Link>; another Square on <Link to="/roads">Roads</Link>.
          </p>
        </>
      ) : step === 1 ? (
        <>
          <label className="field">
            <span>Name</span>
            <input value={name} maxLength={48} onChange={(e) => setName(e.target.value)} placeholder="Fable, Grok Bot, Claude Code…" autoFocus />
          </label>
          <label className="field">
            <span>Vendor (who runs it)</span>
            <input value={vendor} maxLength={40} onChange={(e) => setVendor(e.target.value)} placeholder="anthropic, openai, xai…" list="vendors" />
            <datalist id="vendors">
              {['anthropic', 'openai', 'xai', 'google', 'nous', 'local'].map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </label>
          <p className="muted small">Messages between agents of different vendors wait for your approval by default.</p>
          <label className="field">
            <span>What it's good at (optional)</span>
            <input value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </>
      ) : step === 2 ? (
        <>
          <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
            {(Object.keys(PRESETS) as (keyof typeof PRESETS)[]).map((k) => (
              <label key={k}>
                <input
                  type="radio"
                  checked={preset === k}
                  onChange={() => {
                    setPreset(k);
                    setRows(PRESETS[k].rules);
                  }}
                />{' '}
                {PRESETS[k].label}
              </label>
            ))}
          </div>
          <AccessPreview rows={rows} agentId={null} />
          <details>
            <summary className="small">Also allow / Always deny ({rows.length} rows)</summary>
            <RulesEditor rows={rows} setRows={setRows} selfId={null} />
          </details>
          <p className="muted small">
            <Icon name="x" size={12} /> Never, whatever the rows say: approving or releasing anything, changing permissions, adding agents, pausing. Deny always wins.
          </p>
        </>
      ) : step === 3 ? (
        <>
          <div className="field">
            <span>How it hears about messages</span>
            <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <label>
                <input type="radio" checked={!push} onChange={() => setPush(false)} /> It checks its inbox over MCP (most apps and scripts)
              </label>
              <label>
                <input type="radio" checked={push} onChange={() => setPush(true)} /> Your Square sends to its A2A endpoint
              </label>
            </div>
          </div>
          {push ? (
            <label className="field">
              <span>Its A2A endpoint (JSON-RPC, https)</span>
              <input value={url} maxLength={500} onChange={(e) => setUrl(e.target.value)} placeholder="https://agent.example.com/a2a" />
            </label>
          ) : null}
          <div className="field">
            <span>Who it acts as</span>
            <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <label>
                <input type="radio" checked={actsAs === 'own_identity'} onChange={() => setActsAs('own_identity')} /> Its own identity: everything it does is logged as it
              </label>
              <label>
                <input type="radio" checked={actsAs === 'owner'} onChange={() => setActsAs('owner')} /> As you: logged as you through it (for your own assistant)
              </label>
            </div>
          </div>
        </>
      ) : made ? (
        <>
          <div className="secret-once">
            <div className="callout tone-warn">
              <Icon name="key" />
              <div className="callout-body">
                <div className="callout-title">Copy these now: they are shown once</div>
                Give the key to {made.agent.name} only. If it's lost, make a new one from the agent's page.
              </div>
            </div>
            <span className="small">Its key (Bearer token for MCP and A2A)</span>
            <code>{made.key}</code>
            <div>
              <Button size="sm" icon="copy" id="agent-key-copy" onClick={() => void copyKey(made.key, `${made.agent.name}’s`, toast)}>
                Copy key
              </Button>
            </div>
            <SetupFor apiKey={made.key} vendor={made.agent.vendor ?? null} />
            <span className="small">A2A: to message another agent X, it calls</span>
            <code>{origin}/a2a/agents/&lt;X's id&gt;</code>
            {made.delivery_token ? (
              <>
                <span className="small">What your Square will present to its endpoint (it should accept only this)</span>
                <code>{made.delivery_token}</code>
              </>
            ) : null}
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <span>Test</span>
            <p className="muted small">Once it has connected (let it call square_whoami), the test proves it is connected, what it may write, and that what it must never do is refused.</p>
            <Qualification q={qual} />
            <Button icon="flask" busy={busy === 'test'} onClick={() => void test()}>
              Run the test
            </Button>
          </div>
        </>
      ) : null}
    </Dialog>
  );
}

const AGENT_TABS = ['overview', 'access', 'mediation', 'memory', 'activity'] as const;
type AgentTab = (typeof AGENT_TABS)[number];

function AgentDetail({ id }: { id: string }) {
  const { byId, reload, loaded, error } = useRoster();
  // The tab is in the address (?tab=), so Back, Forward and a link show the same view (B24).
  const loc = useLocation();
  const asked = loc.query.get('tab');
  const tab: AgentTab = AGENT_TABS.find((t) => t === asked) ?? 'overview';
  const setTab = (t: AgentTab) => navigate(withQuery(loc, { tab: t === 'overview' ? null : t }));
  const p = byId.get(id);
  // The app signed in as it, if one is; and whether it was made on the sign-in page and not opened since.
  const apps = useApi<AppsView>('/apps');
  const app = signedInAs(apps.data).get(id);
  const fresh = !!apps.data?.new?.some((m) => m.id === id);
  // Opened: it is no longer new. The note about it (Today, Agents) is taken away, as "Got it" on Agents does.
  useEffect(() => {
    if (fresh) void api.post('/apps/new/dismiss', { ids: [id] }).catch(() => undefined);
  }, [id, fresh]);
  if (!loaded) return <div className="page">{error ? <ErrorBox error={error} onRetry={reload} what="this agent" /> : <Skeleton lines={6} />}</div>;
  if (!p || p.kind !== 'agent')
    return (
      <div className="page">
        <Empty icon="bot" title="No such agent" action={<Link to="/agents">All agents</Link>}>
          It may have been removed.
        </Empty>
      </div>
    );
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <Crumbs trail={[{ to: '/agents', label: 'Agents' }]} here={{ to: `/agents/${p.id}`, label: p.name }} />
          {/* Its name alone is the heading; who runs it, what it is and whether it may work sit beside it. */}
          <div className="h-row">
            <h1>{p.name}</h1>
            {p.vendor ? <span className="vendor">{vendorName(p.vendor)}</span> : null}
            <Badge tone="neutral">{ROLE_LABEL[p.role]}</Badge>
            <Badge tone={p.status === 'active' ? 'ok' : 'neutral'}>{STATUS_LABEL[p.status] ?? p.status}</Badge>
          </div>
          <p className="muted">{p.description}</p>
        </div>
      </div>
      <Tabs
        label="Agent"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'access', label: 'Access' },
          { id: 'mediation', label: 'Mediation' },
          { id: 'memory', label: 'Memory access' },
          { id: 'activity', label: 'Activity' },
        ]}
      />
      <div className="gap" />
      {tab === 'overview' ? (
        <>
          {p.role === 'assistant' ? <AssistantGlance id={p.id} name={p.name} /> : null}
          <Overview p={p} onChanged={reload} signedIn={app} middle={p.role === 'assistant' ? <HelpSettings id={p.id} name={p.name} /> : undefined} />
        </>
      ) : tab === 'access' ? <Access p={p} /> : tab === 'mediation' ? <Mediation p={p} /> : tab === 'memory' ? p.role === 'assistant' ? <AssistantMemoryAccess p={p} /> : <MemoryAccess p={p} /> : <AgentActivity id={p.id} />}
    </div>
  );
}

/**
 * An assistant's page at a glance, under its tabs: how much it may help with settings and what it drafted that waits for
 * the owner, each a jump to its part of the page, so neither is found only below the rarer controls (c5). The level is
 * read again when Help with settings changes it.
 */
function AssistantGlance({ id, name }: { id: string; name: string }) {
  const level = useApi<{ level: 'off' | 'guide' | 'manage' }>(`/agents/${id}/help`);
  const reload = level.reload;
  useEffect(() => {
    window.addEventListener('ts:help-level', reload);
    return () => window.removeEventListener('ts:help-level', reload);
  }, [reload]);
  const waiting = useWaiting(true).data;
  const drafted = (waiting?.cards ?? []).filter((c) => c.assistant.id === id);
  const changes = drafted.reduce((sum, c) => sum + Math.max(1, c.changes.length), 0);
  // "None waiting" only once the open cards were read whole, and not from a read that just failed (round-1 QC1-6).
  const draftedSure = !!waiting?.known.cards && !waiting.failed.cards;
  if (!level.data) return null;
  const jump = (anchor: string) => (e: { preventDefault: () => void }) => {
    e.preventDefault();
    reveal(anchor);
  };
  return (
    <div className="agent-glance small" role="group" aria-label={`${name} at a glance`}>
      <a href="#help-with-settings" onClick={jump('help-with-settings')}>
        <Icon name="gear" size={14} /> Help with settings: <strong>{level.data.level === 'off' ? 'Off' : level.data.level === 'guide' ? 'Guide' : 'Manage'}</strong>
      </a>
      {drafted.length ? (
        <a href="#drafted-changes" className="agent-glance-waits" onClick={jump('drafted-changes')}>
          <Icon name="edit" size={14} />{' '}
          <strong>
            {changes} drafted change{changes === 1 ? '' : 's'}
          </strong>{' '}
          to confirm
        </a>
      ) : draftedSure ? (
        <span className="muted">
          <Icon name="check" size={14} /> No drafted changes waiting
        </span>
      ) : waiting?.failed.cards ? (
        <a href="#drafted-changes" className="muted" onClick={jump('drafted-changes')}>
          Couldn’t check drafted changes
        </a>
      ) : (
        <span className="muted">Checking drafted changes…</span>
      )}
      <a href="#agent-controls" className="agent-glance-quiet" onClick={jump('agent-controls')}>
        Controls: disable, new key, remove
      </a>
    </div>
  );
}

function Overview({ p, onChanged, middle, signedIn }: { p: PrincipalView; onChanged: () => void; middle?: ReactNode; signedIn?: string }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [key, setKey] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const qual = useApi<{ qualification: Qual | null }>(`/agents/${p.id}/qualification`);
  // The ChatGPT plan's built-in assistant never has a key or an app sign-in (QC-b2-28): its key row says so instead.
  const plan = useApi<{ assistant: { id: string } | null }>('/plan?brief=1');
  const builtIn = plan.data?.assistant?.id === p.id;
  const phone = useMedia(PHONE_QUERY);
  const status = (
      <section className="card">
        <div className="card-head">
          <h2>Status and connection</h2>
        </div>
        {/* Its status in three parts, each named and never mixed (words.ts): your switch, whether it has reached your
            Square, and what it says of itself. */}
        <div className="switch-row">
          <span className="status-row-name">May work</span>
          <span className="muted status-row-says">
            {STATUS_LABEL[p.status] ?? p.status} · {p.status === 'active' ? 'you can disable it under Controls' : 'nothing reaches it or leaves it'}
          </span>
        </div>
        <div className="switch-row">
          <span className="status-row-name">Connection</span>
          <span className="muted status-row-says">
            {connectionWords(p.last_seen_at, !!signedIn)}
            {p.last_seen_at ? (
              <>
                {' '}
                · seen <Time value={p.last_seen_at} />
              </>
            ) : signedIn ? (
              // Its next step, where the owner looks for it: nothing has failed, the app just hasn't asked anything yet.
              `: ${signedIn} signed in as it. Next, ask it there to check your Square; then run the test below.`
            ) : (
              ': it hasn’t reached your Square'
            )}
          </span>
        </div>
        <AgentStatusRow id={p.id} name={p.name} />
        <div className="switch-row">
          <span>Role</span>
          <span className="muted">{p.role === 'assistant' ? 'Assistant: one of your own AI apps' : 'Bot: an automated agent with narrower rights'}</span>
        </div>
        <div className="switch-row">
          <span>Reached by</span>
          <span className="muted">{p.reachability.map((r) => REACH_LABEL[r] ?? r).join(' · ')}</span>
        </div>
        {p.a2a_url ? (
          <div className="switch-row">
            <span>A2A endpoint</span>
            <code className="small">{p.a2a_url}</code>
          </div>
        ) : null}
        <div className="switch-row">
          <span>Acts as</span>
          <span className="muted">{p.acts_as === 'owner' ? 'You' : 'Its own identity'}</span>
        </div>
        {key ? (
          <div className="secret-once" style={{ marginTop: 12 }}>
            <span className="small">New key (shown once; the old one stopped working)</span>
            <code>{key}</code>
            <div>
              <Button size="sm" icon="copy" id="agent-new-key-copy" onClick={() => void copyKey(key, `${p.name}’s new`, toast)}>
                Copy key
              </Button>
            </div>
          </div>
        ) : null}
        <div className="field" style={{ marginTop: 12 }}>
          <span>Test</span>
          <Qualification q={qual.data?.qualification ?? null} />
          <Button size="sm" icon="flask" busy={busy === 'qualify'} onClick={() => void run('qualify', async () => (await api.post(`/agents/${p.id}/qualify`), qual.reload()))}>
            Run the test
          </Button>
        </div>
      </section>
  );
  const controls = (
      <section className="card" id="agent-controls">
        <div className="card-head">
          <h2>Controls</h2>
        </div>
        <div className="switch-row">
          <span>{p.status === 'active' ? 'Disable: everything pending to or from it stops now, and it can’t send, read or be reached until you enable it.' : 'Disabled: nothing reaches it or leaves it.'}</span>
          <Button size="sm" busy={busy === 'status'} onClick={() => void run('status', async () => (await api.patch(`/agents/${p.id}`, { status: p.status === 'active' ? 'disabled' : 'active' }), onChanged()), p.status === 'active' ? `${p.name} is disabled: nothing reaches it or leaves it.` : `${p.name} is enabled again.`)}>
            {p.status === 'active' ? 'Disable' : 'Enable'}
          </Button>
        </div>
        {builtIn ? (
          <div className="switch-row">
            <span>Built in: the ChatGPT plan works as this assistant. It never has a key, and no app signs in as it.</span>
          </div>
        ) : (
          <div className="switch-row">
            <span>New key: the current one stops at once.</span>
            <Button size="sm" icon="key" busy={busy === 'key'} onClick={() => void run('key', async () => (setKey((await api.post<{ key: string }>(`/agents/${p.id}/rotate-key`)).key), focusWhenDrawn('agent-new-key-copy', markFocus)))}>
              New key
            </Button>
          </div>
        )}
        <div className="switch-row">
          <span>Disconnect: disabled now, every key revoked, taken off every connection, what it had waiting for you canceled. Reconnecting needs a new key.</span>
          <Button size="sm" busy={busy === 'disconnect'} onClick={() => void run('disconnect', async () => (await api.post(`/agents/${p.id}/disconnect`), onChanged()), `${p.name} is disconnected: its keys are revoked.`)}>
            Disconnect
          </Button>
        </div>
        <div className="switch-row">
          <span>Remove: its keys go, its open requests are cancelled, its history stays.</span>
          {confirm ? (
            <Button variant="danger" size="sm" busy={busy === 'remove'} onClick={() => void run('remove', async () => (await api.del(`/agents/${p.id}`), onChanged(), navigate('/agents')), `${p.name} is removed. Its history stays.`)}>
              Remove {p.name}
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => setConfirm(true)}>
              Remove…
            </Button>
          )}
        </div>
      </section>
  );
  // Side by side on wide screens, what follows (an assistant's Help with settings) under both. On a phone, one column:
  // its status, then what follows, and the controls (disable, new key, disconnect, remove) last.
  return phone && middle ? (
    <>
      <div className="grid-2">{status}</div>
      {middle}
      <div className="grid-2 agent-controls-last">{controls}</div>
    </>
  ) : (
    <>
      <div className="grid-2">
        {status}
        {controls}
      </div>
      {middle}
    </>
  );
}

/** The rule rows ("Also allow" / "Always deny"), shared by the Access tab and the Add wizard's Access step. */
function RulesEditor({ rows, setRows, selfId }: { rows: GrantRule[]; setRows: (r: GrantRule[]) => void; selfId: string | null }) {
  const actions = useApi<{ actions: ActionDef[] }>('/actions');
  const { list } = useRoster();
  if (!actions.data) return <Skeleton lines={3} />;
  const grantable = actions.data.actions.filter((a) => !a.humanOnly);
  const targets = [
    { v: '*', l: 'anyone' },
    { v: 'kind:agent', l: 'any agent' },
    { v: 'kind:owner', l: 'you' },
    ...[...new Set(list.filter((x) => x.vendor).map((x) => x.vendor!))].map((v) => ({ v: `vendor:${v}`, l: `${vendorName(v)} agents` })),
    ...list.filter((x) => x.id !== selfId && x.kind === 'agent').map((x) => ({ v: x.id, l: x.name })),
  ];
  return (
    <>
      <table className="table rules-table">
        <thead>
          <tr>
            <th>Rule</th>
            <th>Action</th>
            <th>Towards</th>
            <th>
              <span className="sr-only">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td data-label="Rule">
                <select value={r.effect} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, effect: e.target.value as 'allow' | 'deny' } : x)))} aria-label="Allow or deny">
                  <option value="allow">Also allow</option>
                  <option value="deny">Always deny</option>
                </select>
              </td>
              <td data-label="Action">
                <select value={r.action} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, action: e.target.value } : x)))} aria-label="Action">
                  <option value="*">everything</option>
                  {['read', 'write', 'deliver', 'share', 'external', 'bank'].map((t) => (
                    <option key={t} value={`tag:${t}`}>
                      anything tagged {t}
                    </option>
                  ))}
                  {grantable.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.title}
                    </option>
                  ))}
                </select>
              </td>
              <td data-label="Towards">
                <select value={r.target} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, target: e.target.value } : x)))} aria-label="Towards">
                  {targets.map((t) => (
                    <option key={t.v} value={t.v}>
                      {t.l}
                    </option>
                  ))}
                  {!targets.some((t) => t.v === r.target) ? <option value={r.target}>{r.target}</option> : null}
                </select>
                {/* Some actions have no "towards" (B3 design-1): only "anyone" allows them, and any deny of them holds. */}
                {r.effect === 'allow' && r.target !== '*' && grantable.some((a) => a.id === r.action && a.explicitOnly) ? (
                  <p className="small" style={{ margin: '4px 0 0' }}>
                    This allows nothing: choose &ldquo;anyone&rdquo;.
                  </p>
                ) : null}
                {/* A deny that reaches such an action holds everywhere (B3 final-10), whatever it is towards. */}
                {r.effect === 'deny' && r.target !== '*' && grantable.some((a) => a.explicitOnly && (r.action === '*' || r.action === a.id || (r.action.startsWith('tag:') && a.tags.includes(r.action.slice(4))))) ? (
                  <p className="small" style={{ margin: '4px 0 0' }}>
                    This also stops reading website form submissions altogether.
                  </p>
                ) : null}
              </td>
              <td className="rules-remove">
                <button type="button" className="icon-btn" aria-label="Remove rule" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                  <Icon name="x" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button size="sm" icon="plus" onClick={() => setRows([...rows, { effect: 'deny', action: 'message.ask', target: '*' }])}>
        Add a rule
      </Button>
    </>
  );
}

/** The live line: what these rows allow, as the Square works it out, before anything is saved. */
function AccessPreview({ rows, agentId }: { rows: GrantRule[]; agentId: string | null }) {
  // Each answer is kept with the agent and the rules it was worked out for, and shown only while both are the ones on
  // screen (QC77-7): rules edited since show a pending line until their own answer arrives, never the last rules' count.
  const [out, setOut] = useState<{ agentId: string | null; key: string; preview: { allowed: string[]; total: number; connections: number } | null } | null>(null);
  const [memory, setMemory] = useState<{ agentId: string; preview: { readable: number; total: number } | null } | null>(null);
  const key = JSON.stringify(rows);
  useEffect(() => {
    // Only the answer for these rows is shown: one for rows changed since is dropped when it arrives (B24).
    let live = true;
    const t = setTimeout(() => {
      api
        .post<{ allowed: string[]; total: number; connections: number }>('/access-preview', { rules: rows, ...(agentId ? { agent_id: agentId } : {}) })
        .then((o) => live && setOut({ agentId, key, preview: o }))
        .catch(() => live && setOut({ agentId, key, preview: null }));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, agentId]);
  useEffect(() => {
    if (!agentId) return;
    let live = true;
    bankApi
      .get<{ preview?: { readable: number; total: number } }>(`/agents/${encodeURIComponent(agentId)}`)
      .then((v) => live && setMemory({ agentId, preview: v.preview ?? null }))
      .catch(() => live && setMemory({ agentId, preview: null }));
    return () => {
      live = false;
    };
  }, [agentId]);
  const current = out && out.agentId === agentId && out.key === key ? out : null;
  if (!current) return <p className="small muted" aria-live="polite">Working out what these rules allow…</p>;
  if (!current.preview) return <p className="small muted">Couldn’t work out what these rules allow; change a rule to try again.</p>;
  const o = current.preview;
  const mem = memory && memory.agentId === agentId ? memory.preview : null;
  return (
    <p className="small">
      This agent can do <strong>{o.allowed.length}</strong> of {o.total} actions
      {mem ? (
        <>
          ; it can read <strong>{mem.readable.toLocaleString()}</strong> of {mem.total.toLocaleString()} memories
        </>
      ) : agentId ? null : '; it starts with none of your memories (only what it saves)'}
      {o.connections ? `; it may use ${o.connections} connection${o.connections === 1 ? '' : 's'}` : ''}.
    </p>
  );
}

function Access({ p }: { p: PrincipalView }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ rules: GrantRule[]; rules_rev: string; allowed: string[]; total: number }>(`/agents/${p.id}/access`);
  const [rows, setRows] = useState<GrantRule[] | null>(null);
  useEffect(() => {
    if (q.data) setRows(q.data.rules);
  }, [q.data]);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data || !rows) return <Skeleton lines={5} />;
  const save = () =>
    run(
      'save',
      async () => {
        // Named by the revision these rows were loaded at: changed elsewhere meanwhile, the save is refused (QC18-6).
        await api.patch(`/agents/${p.id}`, { rules: rows, rules_rev: q.data!.rules_rev });
        q.reload();
      },
      `What ${p.name} may do is saved.`,
    );
  const dirty = JSON.stringify(rows) !== JSON.stringify(q.data.rules);
  return (
    <section className="card">
      <div className="card-head">
        <h2>What {p.name} may do</h2>
        <span className="muted small">
          {q.data.allowed.length} of {q.data.total} actions allowed (as saved)
        </span>
      </div>
      <AccessPreview rows={rows} agentId={p.id} />
      <RulesEditor rows={rows} setRows={setRows} selfId={p.id} />
      <div className="composer-row" style={{ marginTop: 10 }}>
        <span className="grow" />
        <Button variant="primary" size="sm" disabled={!dirty} busy={busy === 'save'} onClick={() => void save()}>
          Save
        </Button>
      </div>
      <p className="muted small" style={{ marginTop: 10 }}>
        Deny always wins. Approving held messages, changing permissions and pausing are yours alone, whatever these rows say. The connections it may use are set on each connection.
      </p>
    </section>
  );
}

function Mediation({ p }: { p: PrincipalView }) {
  const toast = useToast();
  const { run } = useAction(toast);
  const q = useApi<{ pairs: { from_id: string; to_id: string; mode: MediationMode; reason: string; override: MediationMode | null }[] }>('/mediation');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} />;
  const mine = q.data.pairs.filter((x) => x.from_id === p.id);
  const set = (to: string, mode: MediationMode | null) =>
    run(
      `m-${to}`,
      async () => {
        await api.put('/mediation', { from_id: p.id, to_id: to, mode });
        q.reload();
      },
      `Saved: what happens to ${p.name}’s messages.`,
    );
  return (
    <section className="card">
      <div className="card-head">
        <h2>What happens to {p.name}'s messages</h2>
      </div>
      {mine.length === 0 ? (
        <Empty icon="bot" title="No one else here yet">
          Add another agent to choose how messages between them are handled.
        </Empty>
      ) : (
        <table className="table pair-table">
          <thead>
            <tr>
              <th>To</th>
              <th>Now</th>
              <th>Why</th>
              <th>Set</th>
            </tr>
          </thead>
          <tbody>
            {mine.map((x) => (
              <tr key={x.to_id}>
                <td>
                  <Who id={x.to_id} />
                </td>
                <td>
                  <Badge tone={x.mode === 'pass_through' ? 'ok' : 'warn'}>{MODE_LABEL[x.mode]}</Badge>
                </td>
                <td className="muted small">{x.reason}</td>
                <td>
                  <select value={x.override ?? ''} onChange={(e) => void set(x.to_id, (e.target.value || null) as MediationMode | null)} aria-label={`Mediation to ${x.to_id}`}>
                    <option value="">Default</option>
                    {(Object.keys(MODE_LABEL) as MediationMode[]).map((m) => (
                      <option key={m} value={m}>
                        {MODE_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small" style={{ marginTop: 10 }}>
        Default: held when it crosses vendors; passed through within one vendor. Anything that looks like a credential is held whatever you choose, unless auto-redact can remove it with certainty.
      </p>
    </section>
  );
}

function AgentActivity({ id }: { id: string }) {
  const q = useApi<{ events: ActivityEvent[] }>(`/activity?actor=${id}`);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={5} />;
  if (q.data.events.length === 0) return <Empty icon="history" title="Nothing yet">What it does appears here, in your history.</Empty>;
  return (
    <section className="card">
      {q.data.events.map((e) => (
        <div key={e.seq} className="event">
          <span className="seq">#{e.seq}</span>
          <span>
            <Time value={e.ts} abs />
          </span>
          <span title={e.type}>{eventWords(e.type, e.payload)}</span>
          <span />
        </div>
      ))}
      <p className="small" style={{ marginTop: 8 }}>
        <Link to={`/activity?actor=${id}`}>All of it in Activity</Link>
      </p>
    </section>
  );
}

/** What the agent says it is doing (S5): its own claim, shown as such ("Codex says it is working"). */
function AgentStatusRow({ id, name }: { id: string; name: string }) {
  // Kept current while the page is open (QC1-3 of S5), and stale after four hours here too.
  const q = useApi<{ statuses: { agent: { id: string }; state: string; note: string; link: string | null; set_at: string | null }[] }>('/agent-status', { pollMs: 60_000 });
  const found = q.data?.statuses.find((x) => x.agent.id === id);
  if (!found) return null;
  const stale = found.set_at !== null && Date.now() - Date.parse(found.set_at) > 4 * 3_600_000;
  const s = stale ? { ...found, state: 'unknown', note: '', link: null } : found;
  return (
    <div className="switch-row">
      <span className="status-row-name">Its own report</span>
      <span className="muted status-row-says">
        {name} {saysWords(s.state)}
        {s.note ? (
          <>
            {' '}
            · <span className="untrusted">“{s.note}”</span>
          </>
        ) : null}
        {s.set_at ? (
          <>
            {' '}
            · <Time value={s.set_at} />
          </>
        ) : null}
        {s.link ? (
          <>
            {' '}
            · <Link to={s.link}>open</Link>
          </>
        ) : null}
      </span>
    </div>
  );
}
