import { useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { Link } from '@tensorsquare/shell';
import { api, ApiError } from '../api';
import { focusWhenDrawn } from '../destinations';
import { useAction, useApi } from '../hooks';
import { NEW_AGENT_ACCESS, ROLE_FOREVER, ROLE_WORDS, vendorName } from '../words';

// Sign-in for apps (B9, server: oauth/oauth.ts): ChatGPT, Claude.ai, Grok or Cursor connect to this Square the way
// they connect to TensorBank. The owner decides here, signed in, which agent of the roster an app becomes.

interface Described {
  request: { id: string; expires_at: string };
  client: { id: string; kind: 'registered' | 'cimd'; name: string; returns_to: string; verified_by: string | null };
  agents: { id: string; name: string; vendor: string | null; role: 'assistant' | 'bot' }[];
  /** "New" (S2): what the page suggests making for this app. */
  new?: { name: string; role: 'assistant' | 'bot'; vendor: string | null };
}

/** What the Square takes for a new agent's name and for who runs it (contracts: NAME_PATTERN, VENDOR_PATTERN), checked
 * here as it is typed, so what it refuses is said beside the field and stays there, never in a passing message. */
const NAME_OK = /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,47}$/u;
const VENDOR_OK = /^[a-z0-9][a-z0-9.-]{0,39}$/;

/** Why a name isn't taken, naming the characters in the way. */
function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!n || NAME_OK.test(n)) return null;
  if (!/^[\p{L}\p{N}]/u.test(n)) return 'Start the name with a letter or a digit.';
  const refused = [...new Set(Array.from(n).filter((ch) => !/[\p{L}\p{N} ._'-]/u.test(ch)))];
  return refused.length ? `A name can’t have ${refused.map((ch) => `“${ch}”`).join(' or ')} in it. Use letters, digits, spaces and . _ ' -` : 'A name is 48 characters at most.';
}

/** The "Sign in as" list's groups (assistants and bots, W5). */
const SIGN_IN_GROUPS = [
  { role: 'assistant', label: 'Your assistants' },
  { role: 'bot', label: 'Bots' },
] as const;


/** Whose AI a new agent is, as the owner knows them: the company by its name, with its apps, each standing for the short
 * id the Square keeps ("openai"). Anything else is typed, one step away. */
const VENDORS: { id: string; label: string }[] = [
  { id: 'openai', label: 'OpenAI (ChatGPT, Codex)' },
  { id: 'anthropic', label: 'Anthropic (Claude, Claude Code)' },
  { id: 'xai', label: 'xAI (Grok)' },
  { id: 'google', label: 'Google (Gemini)' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'local', label: 'It runs on my own computer' },
];

/** A name no agent here has yet: the app's own name, or that name with the next free number ("ChatGPT 2"). */
function freeName(name: string, taken: string[]): string {
  const has = new Set(taken.map((n) => n.trim().toLowerCase()));
  if (!has.has(name.trim().toLowerCase())) return name;
  for (let n = 2; n < 100; n++) if (!has.has(`${name} ${n}`.toLowerCase())) return `${name} ${n}`;
  return name;
}

/** /oauth/consent?request=…: where /oauth/authorize sends the browser. The owner chooses, in plain sight, whether the app
 * becomes a new agent or one already here; then which, or what the new one is. */
export function OAuthConsent() {
  const id = new URLSearchParams(window.location.search).get('request') ?? '';
  const q = useApi<Described>(id ? `/apps/requests/${encodeURIComponent(id)}` : null);
  // A new agent, or one of the roster's: a choice of its own on the page, never an entry in a list.
  const [mode, setMode] = useState<'new' | 'existing' | null>(null);
  const [agent, setAgent] = useState('');
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState<'assistant' | 'bot'>('bot');
  const [newVendor, setNewVendor] = useState('');
  const [newHelp, setNewHelp] = useState<'off' | 'guide' | 'manage'>('off');
  useEffect(() => {
    if (!q.data || mode) return;
    // Chosen for the owner only when there is one way to go (no agent yet, or nothing new to make). Where both are
    // possible the page asks, and never guesses: an app taken for an agent already here would get that agent's access.
    if (q.data.new && !q.data.agents.length) setMode('new');
    else if (!q.data.new && q.data.agents.length) {
      setMode('existing');
      if (q.data.agents.length === 1) setAgent(q.data.agents[0]!.id);
    }
  }, [q.data, mode]);
  // Choosing "An existing agent" offers the one of the app's own name first, if there is one (still the owner's choice).
  const chooseExisting = () => {
    setMode('existing');
    const same = q.data?.agents.find((a) => q.data!.new && a.name.toLowerCase() === q.data!.new.name.toLowerCase());
    if (same && !agent) setAgent(same.id);
  };
  // A company the list doesn't have: typed in a field of its own.
  const [otherVendor, setOtherVendor] = useState(false);
  useEffect(() => {
    if (q.data?.new) {
      // Never a name an agent here already has: the Square would refuse it, and two agents would read as one.
      setNewName(freeName(q.data.new.name, q.data.agents.map((a) => a.name)));
      setNewRole(q.data.new.role);
      setNewVendor(q.data.new.vendor ?? '');
      setOtherVendor(!!q.data.new.vendor && !VENDORS.some((v) => v.id === q.data!.new!.vendor));
    }
  }, [q.data]);
  // The page opens with focus on its one question (a page opened by an app has focus nowhere), shown as focus is.
  const asked = !!q.data && (q.data.agents.length > 0 || !!q.data.new);
  useEffect(() => {
    if (asked) focusWhenDrawn(() => document.querySelector<HTMLElement>('.consent-who input'));
  }, [asked]);
  // What the Square refused (a name already taken, say), kept on the page beside the buttons until the next try.
  const [refused, setRefused] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);
  const decide = async (body: Record<string, unknown>) => {
    setDeciding(true);
    setRefused(null);
    try {
      const out = await api.post<{ redirect: string }>(`/apps/requests/${encodeURIComponent(id)}`, body);
      window.location.assign(out.redirect);
    } catch (e) {
      setRefused(e instanceof ApiError ? e.message : String(e));
      setDeciding(false);
    }
  };
  const isNew = mode === 'new';
  // A name an agent here already has is said beside the field as it is typed, before the Square has to refuse it.
  const nameTaken = isNew && newName.trim() ? q.data?.agents.find((a) => a.name.trim().toLowerCase() === newName.trim().toLowerCase()) : undefined;
  const nameWrong = isNew ? (nameProblem(newName) ?? (nameTaken ? `You already have an agent called ${nameTaken.name}. Give this one a name of its own, like ${freeName(nameTaken.name, q.data!.agents.map((a) => a.name))}.` : null)) : null;
  const vendorWrong = isNew && newVendor.trim() && !VENDOR_OK.test(newVendor.trim()) ? 'One short word without spaces, like mistral.' : null;
  if (!id) return <div className="page"><ErrorBox error={{ message: 'No sign-in request. Start again from the app.' }} /></div>;
  if (q.error) return <div className="page" style={{ maxWidth: 640 }}><ErrorBox error={q.error} what="this sign-in request" /></div>;
  if (!q.data) return <div className="page" style={{ maxWidth: 640 }}><Skeleton lines={4} /></div>;
  const { client, agents } = q.data;
  const chosen = agents.find((a) => a.id === agent);
  const suggested = q.data.new ? freeName(q.data.new.name, agents.map((a) => a.name)) : '';
  const ready = isNew ? !!newName.trim() && !!newVendor.trim() && !nameWrong && !vendorWrong : mode === 'existing' && !!chosen;
  // An agent already here under the name the app gave: said beside the choice, so the owner can tell which fits.
  const same = q.data.new ? agents.find((a) => a.name.toLowerCase() === q.data!.new!.name.toLowerCase()) : undefined;
  // The button says what pressing it does, once that is chosen.
  const waits = !mode && !!q.data.new && agents.length > 0;
  const allow = isNew ? 'Allow as a new agent' : mode === 'existing' && chosen ? `Allow as ${chosen.name}` : 'Allow';
  return (
    <div className="page" style={{ maxWidth: 640 }}>
      <h1>
        <Icon name="key" /> An app wants to sign in
      </h1>
      <section className="card">
        <div className="card-head">
          <h2>{client.name}</h2>
          {client.verified_by ? <Badge tone="ok" icon="shield">Verified by {client.verified_by}</Badge> : <Badge tone="warn">Not verified</Badge>}
        </div>
        <p>
          It will return to <code>{client.returns_to}</code>. Only continue if you started this from that app just now.
        </p>
        <p className="muted small">
          {client.verified_by ? null : 'The app gave its own name: your Square can’t check who made it, so go by the address it returns to. '}
          It gets only what the agent it signs in as may do. You can end its sign-in any time on Agents.
        </p>
        {agents.length === 0 && !q.data.new ? (
          <p>
            You have no active agents. <Link to="/agents?add=1">Add one</Link> first, then start again from the app.
          </p>
        ) : (
          <fieldset className="radio-choices consent-who">
            <legend>Who does it sign in as?</legend>
            {q.data.new ? (
              <label className="radio-choice">
                <input type="radio" name="consent-who" checked={isNew} onChange={() => setMode('new')} />
                <span>
                  <strong>A new agent</strong>
                  <span className="radio-says">For an app you haven’t connected before. You name it and say what it is, below.</span>
                </span>
              </label>
            ) : null}
            {agents.length ? (
              <label className="radio-choice">
                <input type="radio" name="consent-who" checked={mode === 'existing'} onChange={chooseExisting} />
                <span>
                  <strong>An existing agent</strong>
                  <span className="radio-says">
                    For an app that is already one of your agents: it signs in as that one.
                    {same ? ` You have one called ${same.name}.` : ''}
                  </span>
                </span>
              </label>
            ) : null}
          </fieldset>
        )}
        {/* Nothing is chosen for the owner where both are possible: the page says what it waits for. */}
        {waits ? (
          <p className="small consent-wait" id="consent-wait">
            <Icon name="info" size={13} /> Choose one to go on: the button then says what allowing does.
          </p>
        ) : null}
        {mode === 'existing' ? (
          <label className="field consent-pick">
            <span>Sign in as</span>
            <select value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">Choose an agent…</option>
              {SIGN_IN_GROUPS.map((g) => {
                const group = agents.filter((a) => a.role === g.role);
                return group.length === 0 ? null : (
                  <optgroup key={g.role} label={g.label}>
                    {group.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.vendor ? ` (${vendorName(a.vendor)})` : ''}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
          </label>
        ) : null}
        {isNew ? (
          <div className="consent-new">
            {/* In the order it is decided: who it is, then what it is and how far it helps; the review follows below. */}
            <h3 className="consent-step">
              <span className="consent-n">1</span> Who it is
            </h3>
            <label className="field">
              <span>Name</span>
              <input value={newName} maxLength={48} aria-invalid={nameWrong ? true : undefined} aria-describedby={nameWrong ? 'consent-name-wrong' : undefined} onChange={(e) => setNewName(e.target.value)} />
            </label>
            {/* Said beside the field, and kept while it is so: what the name can't have in it. */}
            {nameWrong ? (
              <p className="field-error" id="consent-name-wrong" role="alert">
                <Icon name="alert" size={13} /> {nameWrong}
              </p>
            ) : null}
            {/* Why the name isn't the app's own, while it is still the one suggested. */}
            {q.data.new && suggested !== q.data.new.name && newName.trim() === suggested ? (
              <p className="field-hint">
                You already have a {q.data.new.name}, so this one starts as {suggested}. Any name that tells them apart will do.
              </p>
            ) : null}
            <label className="field">
              <span>Whose AI is it?</span>
              <select
                value={otherVendor ? 'other' : newVendor}
                aria-describedby="consent-vendor-says"
                onChange={(e) => {
                  setOtherVendor(e.target.value === 'other');
                  setNewVendor(e.target.value === 'other' ? '' : e.target.value);
                }}
              >
                <option value="">Choose…</option>
                {VENDORS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
                <option value="other">Another company…</option>
              </select>
            </label>
            {otherVendor ? (
              <label className="field">
                <span>The company’s name, as one short word</span>
                <input value={newVendor} maxLength={40} aria-invalid={vendorWrong ? true : undefined} aria-describedby="consent-vendor-says" onChange={(e) => setNewVendor(e.target.value.toLowerCase())} placeholder="mistral" />
              </label>
            ) : null}
            <p className={vendorWrong ? 'field-error' : 'field-hint'} id="consent-vendor-says" role={vendorWrong ? 'alert' : undefined}>
              {vendorWrong ? (
                <>
                  <Icon name="alert" size={13} /> {vendorWrong}
                </>
              ) : (
                'A message from one company’s agent to another company’s waits for your approval, so your Square needs to know.'
              )}
            </p>
            <h3 className="consent-step">
              <span className="consent-n">2</span> What it is
            </h3>
            <fieldset className="radio-choices role-choices">
              {/* The one choice here that is for good: said in the question itself, and marked, before either is chosen. */}
              <legend>
                Assistant or bot?{' '}
                <span className="legend-note role-lock">
                  <Icon name="lock" size={12} /> {ROLE_FOREVER}
                </span>
              </legend>
              {/* One under the other, each the full width: two lines to read, never a narrow column of six. */}
              {(['assistant', 'bot'] as const).map((r) => (
                <label key={r} className={newRole === r ? 'radio-choice role-choice on' : 'radio-choice role-choice'}>
                  <input type="radio" name="consent-role" checked={newRole === r} onChange={() => setNewRole(r)} />
                  <span>
                    <strong>{ROLE_WORDS[r].label}</strong>
                    <span className="radio-says">{ROLE_WORDS[r].says}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {newRole === 'assistant' ? (
              <fieldset className="radio-choices consent-help">
                <legend>
                  Help with settings <span className="legend-note">You can change this on its page.</span>
                </legend>
                {(
                  [
                    ['off', 'Off', 'It doesn’t read or change your settings.'],
                    ['guide', 'Guide', 'It reads your settings and links you to the right screen.'],
                    ['manage', 'Manage', 'Guide, plus switching things off; it drafts other changes for you to confirm.'],
                  ] as const
                ).map(([l, label, says]) => (
                  <label key={l} className="radio-choice">
                    <input type="radio" name="consent-help" checked={newHelp === l} onChange={() => setNewHelp(l)} />
                    <span>
                      <strong>{label}</strong>
                      <span className="radio-says">{says}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : null}
          </div>
        ) : null}
        {/* What Allow will do, once, above it: the same rows a drafted change's card shows (what it is, what it may and
            may not do), so access is said in one place on this page. */}
        {ready ? (
          <section className="consent-review" aria-labelledby="consent-review-h">
            <h3 className="consent-step" id="consent-review-h">
              {isNew ? <span className="consent-n">3</span> : null} Check, then allow
            </h3>
            <dl className="card-lines">
              <div>
                <dt>Signs in as</dt>
                <dd>
                  {isNew ? (
                    <>
                      <strong>{newName.trim()}</strong>, a new {newRole === 'assistant' ? 'assistant' : 'bot'} ({vendorName(newVendor.trim())})
                    </>
                  ) : (
                    <>
                      <strong>{chosen!.name}</strong>, one of your {chosen!.role === 'assistant' ? 'assistants' : 'bots'}
                      {chosen!.vendor ? ` (${vendorName(chosen!.vendor)})` : ''}
                    </>
                  )}
                </dd>
              </div>
              {isNew ? (
                <>
                  <div>
                    <dt>It may</dt>
                    <dd>{NEW_AGENT_ACCESS.charAt(0).toUpperCase() + NEW_AGENT_ACCESS.slice(1)}.</dd>
                  </div>
                  {/* What its help with settings adds, as chosen above (QC1-10): Manage acts at once, so it is said. */}
                  {newRole === 'assistant' && newHelp !== 'off' ? (
                    <div>
                      <dt>With help on {newHelp === 'manage' ? 'Manage' : 'Guide'}</dt>
                      <dd>
                        {newHelp === 'manage'
                          ? 'It reads your settings and status (never a secret). It can also switch things off at once, without asking: pause your whole Square, switch off another agent or a schedule, narrow another agent’s permissions, end a wake address. You’re told on Today and can undo each. Any other change is a card you confirm.'
                          : 'It reads your settings and status (never a secret) and links you to the right screen. It changes nothing.'}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>It may not</dt>
                    <dd>
                      {newRole === 'assistant' && newHelp === 'manage'
                        ? 'Use any connection (a site, a model, an API) until you allow that one; approve, resume a pause, or change its own access, ever; widen anyone’s permissions without your confirming it.'
                        : 'Use any connection (a site, a model, an API) until you allow that one; approve, pause or change permissions, ever.'}
                    </dd>
                  </div>
                </>
              ) : (
                <div>
                  <dt>It gets</dt>
                  <dd>{chosen!.role === 'assistant' ? 'That assistant’s access: it will read your TensorBank memory and can do its AI work.' : 'That bot’s access, nothing more.'}</dd>
                </div>
              )}
            </dl>
            {isNew ? (
              <p className="small consent-later">
                You widen or narrow this on its page.{newRole === 'assistant' ? ' Adding an assistant asks you to confirm it’s you.' : ''}
              </p>
            ) : null}
          </section>
        ) : null}
        {/* What the Square refused, kept here until the next try (a name already taken, say). */}
        {refused ? (
          <div className="form-error consent-refused" role="alert">
            {refused}
          </div>
        ) : null}
        <div className="row consent-actions">
          <Button
            variant="primary"
            icon="check"
            disabled={!ready}
            busy={deciding}
            aria-describedby={waits ? 'consent-wait' : undefined}
            onClick={() => void decide(isNew ? { new: { name: newName.trim(), role: newRole, vendor: newVendor.trim(), ...(newRole === 'assistant' ? { help: newHelp } : {}) } } : { agent_id: agent })}
          >
            {allow}
          </Button>
          <Button icon="x" disabled={deciding} onClick={() => void decide({ deny: true })}>
            Deny
          </Button>
        </div>
        <p className="muted small">
          This request ends <Time value={q.data.request.expires_at} />.
        </p>
      </section>
    </div>
  );
}

interface Grants {
  enabled: boolean;
  grants: { id: string; agent_name: string; client_name: string; client_kind: string; created_at: string; last_used_at: string | null }[];
  clients: { id: string; kind: string; name: string; created_at: string; signed_in: number }[];
  /** Agents made on the sign-in page in the last week (S2). */
  new?: { id: string; name: string; role: string; app: string; at: string }[];
}

/** On Agents: turn sign-in for apps on or off, and see (and end) every app signed in. `onChanged`: told after a change
 * made here, so the roster above (which marks who is signed in, and who is new) reads it again. */
export function SignInForApps({ onChanged }: { onChanged?: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const own = useApi<Grants>('/apps');
  const q = { ...own, reload: () => (own.reload(), onChanged?.()) };
  if (!q.data) return q.error ? <ErrorBox error={q.error} /> : <Skeleton lines={2} />;
  const { enabled, grants, clients } = q.data;
  const made = q.data.new ?? [];
  return (
    <section className="card" id="app-sign-in" style={{ marginTop: 16 }}>
      <div className="card-head">
        <h2>
          <Icon name="key" /> Sign-in for apps
        </h2>
        {enabled ? <Badge tone="ok">On</Badge> : <Badge>Off</Badge>}
      </div>
      <p className="muted">
        How an AI app connects with the setup prompt: it signs in instead of using a key, and each sign-in asks you, on your Square’s own page, which agent the app becomes. While off, this
        Square’s sign-in addresses don’t exist.
      </p>
      <Button
        variant={enabled ? 'secondary' : 'primary'}
        busy={busy === 'toggle'}
        onClick={() => void run('toggle', async () => {
          await api.put('/apps', { enabled: !enabled });
          q.reload();
        }, enabled ? 'Sign-in for apps is off.' : 'Sign-in for apps is on.')}
      >
        {enabled ? 'Turn off' : 'Turn on'}
      </Button>
      {made.length > 0 ? (
        <div className="attn tone-info" style={{ marginTop: 12 }}>
          <div className="grow">
            <div className="attn-title">Made on the sign-in page</div>
            <div className="attn-detail">
              {made.map((m, i) => (
                <span key={m.id}>
                  {i ? ' · ' : ''}
                  <Link to={`/agents/${m.id}`}>{m.name}</Link> ({m.role}, for {m.app}, <Time value={m.at} />)
                </span>
              ))}
            </div>
          </div>
          <Button size="sm" busy={busy === 'seen'} onClick={() => void run('seen', async () => (await api.post('/apps/new/dismiss', { ids: made.map((m) => m.id) }), q.reload()))}>
            Got it
          </Button>
        </div>
      ) : null}
      {grants.length > 0 ? (
        <table className="table" style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>App</th>
              <th>Signed in as</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => (
              <tr key={g.id}>
                <td>{g.client_name}</td>
                <td>{g.agent_name}</td>
                <td>{g.last_used_at ? <Time value={g.last_used_at} /> : <span className="muted">not yet</span>}</td>
                <td style={{ textAlign: 'right' }}>
                  <Button size="sm" variant="danger" busy={busy === g.id} onClick={() => void run(g.id, async () => {
                    await api.del(`/apps/grants/${g.id}`);
                    q.reload();
                  }, `${g.client_name} is signed out of ${g.agent_name}.`)}>
                    Sign out
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {clients.length > 0 ? (
        <details style={{ marginTop: 12 }}>
          <summary className="small">Apps known to this Square ({clients.length})</summary>
          <ul className="plain-list small">
            {clients.map((c) => (
              <li key={c.id}>
                {c.name} <span className="muted">({c.kind === 'cimd' ? 'verified by its host' : 'not verified'}, {c.signed_in} signed in)</span>{' '}
                <Button size="sm" busy={busy === `c:${c.id}`} onClick={() => void run(`c:${c.id}`, async () => {
                  await api.del(`/apps/clients/${encodeURIComponent(c.id)}`);
                  q.reload();
                }, `${c.name} is removed from the apps this Square knows.`)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

interface SurfaceView {
  id: string;
  name: string;
  vendor: string;
  auth: ('key' | 'oauth')[];
  steps: string[];
  config?: { file: string; language: string; text: string };
  notes?: string[];
  qualification: { l0: 'contract' | 'none'; live: 'pending' };
  available: boolean;
  unavailable_reason: string | null;
  needs_sign_in: boolean;
}

/** In the Add agent wizard, once the key is made: how this app connects, with this Square's address and its key. */
export function SetupFor({ apiKey, vendor }: { apiKey: string; vendor: string | null }) {
  const q = useApi<{ mcp_url: string; surfaces: SurfaceView[] }>('/apps/integrations');
  const [pick, setPick] = useState<string>('');
  if (!q.data) return q.error ? <ErrorBox error={q.error} /> : <Skeleton lines={2} />;
  const { surfaces, mcp_url } = q.data;
  const chosen = surfaces.find((s) => s.id === pick) ?? surfaces.find((s) => vendor && s.vendor === vendor) ?? surfaces.find((s) => s.id === 'mcp')!;
  const fill = (t: string) => t.replaceAll('{{MCP_URL}}', mcp_url).replaceAll('{{KEY}}', apiKey);
  return (
    <div className="field">
      <span>Connect it</span>
      <select value={chosen.id} onChange={(e) => setPick(e.target.value)}>
        {surfaces.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      {!chosen.available ? (
        <div className="callout tone-warn">
          <Icon name="alert" />
          <div className="callout-body">{chosen.unavailable_reason}</div>
        </div>
      ) : null}
      <ol className="small">
        {chosen.steps.map((s, i) => (
          <li key={i}>{fill(s)}</li>
        ))}
      </ol>
      {chosen.config ? (
        <>
          <span className="small">{chosen.config.file}</span>
          <code style={{ whiteSpace: 'pre-wrap' }}>{fill(chosen.config.text)}</code>
        </>
      ) : null}
      {chosen.notes?.map((n, i) => (
        <p key={i} className="muted small">
          {n}
        </p>
      ))}
      <p className="muted small">
        {chosen.qualification.l0 === 'contract' ? 'Tested here against a stand-in; ' : 'Not yet supported here; '}not yet tested with the real app.
      </p>
    </div>
  );
}
