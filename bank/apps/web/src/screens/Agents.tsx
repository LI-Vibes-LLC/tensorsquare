import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Dialog, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi, useDebounced } from '../hooks';
import { Link } from '../router';
import type { Agent, AgentPolicy, MemoryImport, Platform, PolicyPreview, RuleField } from '../types';
import { BotWizard, PLATFORM_INFO } from './BotWizard';
import { googleOffered, SQUARE, SquareAddAgent, SquareAgentLinks, SquareAgentsIntro, SquareAgentState, squareCase, squareClass, SquareCrumbs, SquareOneAgent, squarePolicyDraft, squareProjectsParse, squareProjectsText, SquareReadable, squareRuleLabel, SquareSaved, SquareSaveTo, SquareTitle, useSquareOpened } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)

// Agent bots (ChatGPT dots, Grok Bots, Hermes research and outreach bots, other MCP apps). Each bot is its own connection with a read policy (everything, or its team's writes plus
// allow rules, minus deny rules: deny wins), an index written for it, and an inbox project for
// everything it saves, unreviewed.

const FIELDS: RuleField[] = ['project', 'tag', 'source', 'type', 'record'];

interface AgentsData {
  agents: Agent[];
  teams: string[];
  default_policy: AgentPolicy;
  mcp_url: string;
  connect_window_min: number;
}

export function Agents() {
  const q = useApi<AgentsData>('/agents');
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get('id') ?? squarePolicyDraft.take()?.id ?? null); // TensorSquare fork (docs/fork-ledger.md)
  const [asked, setAsked] = useState(open); // TensorSquare fork (docs/fork-ledger.md)
  useSquareOpened(asked, !!q.data); // TensorSquare fork (docs/fork-ledger.md)
  const only = SQUARE && asked ? q.data?.agents.find((a) => a.id === asked && !a.parent_id) : undefined; // TensorSquare fork (docs/fork-ledger.md)
  // /agents?add=1 opens the wizard; ?add=grok-bot (etc.) opens it with that platform chosen.
  const [wizard, setWizard] = useState(() => new URLSearchParams(window.location.search).has('add'));
  const [resume, setResume] = useState<{ agent: Agent; step: 4 | 5 } | null>(null);
  const [startWith] = useState(() => {
    const p = new URLSearchParams(window.location.search).get('add');
    return p && p in PLATFORM_INFO ? (p as Platform) : null;
  });

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <SquareCrumbs agent={only} /> {/* TensorSquare fork (docs/fork-ledger.md) */}
          <h1>Agents</h1>
          <p className="muted">
            {SQUARE ? <SquareAgentsIntro /> : <>Your bots: ChatGPT dots, Grok Bots, Hermes agents and other MCP apps. Each reads only what its policy allows, starts from its own index, saves into its own inbox
            (unreviewed) and is audited. TensorBank never acts for them.</>} {/* TensorSquare fork (docs/fork-ledger.md) */}
          </p>
        </div>
        {SQUARE ? <SquareAddAgent /> : <Button variant="primary" icon="plus" onClick={() => setWizard(true)}>Add a bot</Button>} {/* TensorSquare fork (docs/fork-ledger.md) */}
      </header>

      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={5} /> : null}
      {q.data && q.data.agents.length === 0 ? (
        <section className="card onboard-hero">
          <div className="onboard-hero-text">
            <h2>Bring your first bot in</h2>
            <p className="muted">
              A short wizard sets up where it runs, what it may read and the brief for its index, then walks you through connecting it and a first test. About five minutes.
            </p>
            {SQUARE ? <SquareAddAgent /> : <Button variant="primary" icon="plus" onClick={() => setWizard(true)}>Add a bot</Button>} {/* TensorSquare fork (docs/fork-ledger.md) */}
          </div>
          <div className="onboard-hero-art" aria-hidden="true">
            {(['chatgpt-dot', 'grok-bot', 'hermes'] as const).map((p) => (
              <span key={p} className="onboard-orb">
                <Icon name={PLATFORM_INFO[p].icon} size={20} />
              </span>
            ))}
          </div>
        </section>
      ) : null}

      {only ? <SquareOneAgent id={only.id} name={only.name} onAll={() => setAsked(null)} /> : null} {/* TensorSquare fork (docs/fork-ledger.md) */}
      {q.data?.agents
        .filter((a) => !a.parent_id && (!only || a.id === only.id)) // TensorSquare fork (docs/fork-ledger.md)
        .map((a) => (
          <AgentCard
            key={a.id}
            a={a}
            subs={q.data!.agents.filter((s) => s.parent_id === a.id)}
            openId={open}
            onToggleId={(id) => setOpen(open === id ? null : id)}
            onChanged={q.reload}
            onResume={(agent, step) => {
              setResume({ agent, step });
              setWizard(true);
            }}
          />
        ))}

      {only ? null : <ImportCard />} {/* TensorSquare fork (docs/fork-ledger.md) */}

      {q.data && !SQUARE ? ( /* TensorSquare fork (docs/fork-ledger.md) */
        <BotWizard
          open={wizard}
          startWith={resume ? null : startWith}
          resume={resume}
          onClose={() => {
            setWizard(false);
            setResume(null);
          }}
          onChanged={q.reload} mcpUrl={q.data.mcp_url} teams={q.data.teams} windowMin={q.data.connect_window_min} />
      ) : null}
    </div>
  );
}

const INDEX_STATE: Record<Agent['index']['state'], { tone: 'ok' | 'warn' | 'err' | 'neutral'; label: string }> = {
  none: { tone: 'neutral', label: 'no index yet' },
  ready: { tone: 'ok', label: 'index up to date' },
  stale: { tone: 'warn', label: 'index out of date' },
  withheld: { tone: 'err', label: 'index withheld' },
};

function AgentCard({
  a,
  parent,
  subs = [],
  openId,
  onToggleId,
  onChanged,
  onResume,
}: {
  a: Agent;
  /** For a sub-bot: the primary bot it works under. */
  parent?: Agent;
  subs?: Agent[];
  openId: string | null;
  onToggleId: (id: string) => void;
  onChanged: () => void;
  onResume: (agent: Agent, step: 4 | 5) => void;
}) {
  const open = openId === a.id;
  const onToggle = () => onToggleId(a.id);
  const toast = useToast();
  const [addingSub, setAddingSub] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [panel, setPanel] = useState<'index' | 'brief' | 'activity' | 'librarian' | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const platform = a.profile ? PLATFORM_INFO[a.profile.platform] : null;
  // A ChatGPT dot can't connect as itself: it uses the owner's ChatGPT connection, naming itself.
  const dot = a.profile?.platform === 'chatgpt-dot';
  const idx = INDEX_STATE[a.index.state];
  const act = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast('ok', ok);
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const setStatus = async (status: 'active' | 'disabled') => {
    setBusy(status);
    try {
      await api.post(`/connections/${a.id}/status`, { status });
      toast('ok', status === 'disabled' ? `${a.name} disabled; its tokens were revoked.` : `${a.name} enabled; it must sign in again.`);
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={parent ? 'card agent-card agent-sub' : 'card agent-card'} data-agent={a.id} /* TensorSquare fork (docs/fork-ledger.md) */>
      <div className="card-head">
        <SquareTitle className="agent-title" name={<><Icon name={platform?.icon ?? 'bot'} /> {a.name}</> /* TensorSquare fork (docs/fork-ledger.md): plain TensorBank draws the same h2 */}>
          {platform ? <Badge tone="violet">{platform.label}</Badge> : null}
          {a.team ? <Badge tone="info">team {a.team}</Badge> : null}
          {SQUARE ? <SquareAgentState id={a.id} status={a.status} /> : <Badge tone={a.status === 'active' ? 'ok' : 'neutral'}>{a.status}</Badge>} {/* TensorSquare fork (docs/fork-ledger.md) */}
          {SQUARE && !parent ? null : parent ? ( /* TensorSquare fork (docs/fork-ledger.md) */
            <Badge tone="accent" icon="link">
              sub-bot of {parent.name}
            </Badge>
          ) : dot ? (
            a.via_chatgpt_at || a.active_grants ? (
              <Badge tone="accent" icon="link">via ChatGPT</Badge>
            ) : (
              <Badge tone="warn">not set up in ChatGPT</Badge>
            )
          ) : a.active_grants ? (
            <Badge tone="accent">connected</Badge>
          ) : (
            <Badge tone="warn">not connected</Badge>
          )}
          <Badge tone={idx.tone} icon="layers">
            {squareCase(a.index.pending_work_id && a.index.state !== 'ready' ? `${idx.label} · queued` : idx.label)} {/* TensorSquare fork (docs/fork-ledger.md) */}
          </Badge>
        </SquareTitle>
        <div className="row-gap">
          <Button size="sm" variant="ghost" icon="operations" onClick={() => setPanel(panel === 'activity' ? null : 'activity')} aria-expanded={panel === 'activity'}>
            Activity
          </Button>
          <Button size="sm" variant="ghost" icon="layers" onClick={() => setPanel(panel === 'index' ? null : 'index')} aria-expanded={panel === 'index'}>
            Index
          </Button>
          <Button size="sm" variant="ghost" icon="edit" onClick={() => setPanel(panel === 'brief' ? null : 'brief')} aria-expanded={panel === 'brief'}>
            Brief
          </Button>
          <Button size="sm" variant="ghost" icon="search" onClick={() => setPanel(panel === 'librarian' ? null : 'librarian')} aria-expanded={panel === 'librarian'}>
            Librarian
          </Button>
          <Button size="sm" variant="ghost" icon="filter" onClick={onToggle} aria-expanded={open}>
            {open ? 'Close policy' : 'Edit policy'}
          </Button>
          {SQUARE ? null : a.status === 'active' ? ( /* TensorSquare fork (docs/fork-ledger.md) */
            <Button size="sm" variant="ghost" icon="x" busy={busy === 'disabled'} onClick={() => void setStatus('disabled')}>
              Disable
            </Button>
          ) : (
            <Button size="sm" icon="check" busy={busy === 'active'} onClick={() => void setStatus('active')}>
              Enable
            </Button>
          )}
        </div>
      </div>
      <dl className="kv-grid">
        <div>
          <dt>Can read</dt>
          <dd>
            {plural(a.preview.readable, 'record')} <span className="muted">of {a.preview.total}</span>
          </dd>
        </div>
        <div>
          <dt>Saves go to</dt>
          <dd>
            <Link to={`/library?project=${encodeURIComponent(a.policy.write.project)}`}>{a.policy.write.project}</Link>
            <span className="muted"> · max {a.policy.write.perHour}/h</span>
          </dd>
        </div>
        <div>
          <dt>Saved</dt>
          <dd>{plural(a.writes, 'record')}</dd>
        </div>
        <div>
          <dt>Last 7 days</dt>
          <dd>
            {plural(a.searches_7d, 'search', 'searches')} · {plural(a.reads_7d, 'read')}
          </dd>
        </div>
        <div>
          <dt>Last used</dt>
          <dd>
            <Time value={a.last_used_at} />
          </dd>
        </div>
      </dl>
      {a.profile?.purpose ? <p className="muted small agent-purpose">{a.profile.purpose}</p> : null}
      {parent ? (
        <p className="small agent-purpose">
          Uses {parent.name}'s connection: in {a.name}'s instructions, have it pass <code>bot: "{a.name}"</code> on every TensorBank call. It never reads or saves beyond {parent.name},
          and {parent.name}'s saving limit covers both. What it saves is recorded as {a.name}'s.
        </p>
      ) : null}
      {open ? <PolicyEditor a={a} onSaved={onChanged} /> : null}
      {panel === 'index' ? (
        <IndexPanel a={a} busy={busy === 'rebuild'} onRebuild={() => void act('rebuild', () => api.post(`/agents/${a.id}/index/rebuild`, {}), `A new index for ${a.name} is queued for ChatGPT.`)} />
      ) : null}
      {panel === 'brief' ? <BriefEditor a={a} onSaved={() => (setPanel(null), onChanged())} /> : null}
      {panel === 'activity' ? <ActivityPanel a={a} /> : null}
      {panel === 'librarian' ? <LibrarianPanel a={a} /> : null}
      {SQUARE ? <SquareAgentLinks id={a.id} name={a.name} /> : parent ? ( /* TensorSquare fork (docs/fork-ledger.md) */
        <div className="agent-connect row-gap end">
          <Button size="sm" variant="ghost" icon="x" onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      ) : a.status === 'active' ? (
        <div className="agent-connect row-gap">
          {dot ? (
            <Button size="sm" icon="link" variant={a.via_chatgpt_at ? 'ghost' : undefined} onClick={() => onResume(a, 4)}>
              {a.via_chatgpt_at ? 'ChatGPT setup' : 'Set up in ChatGPT'}
            </Button>
          ) : !a.active_grants ? (
            <Button
              size="sm"
              icon="link"
              busy={busy === 'connect'}
              onClick={() => void act('connect', () => api.post(`/agents/${a.id}/connect`, {}).then(() => onResume(a, 4)), `The approval page offers ${a.name} first for the next 30 minutes.`)}
            >
              Connect {a.name}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" icon="check" onClick={() => onResume(a, 5)}>
            Test {a.name}
          </Button>
          {dot ? null : (
            <Button size="sm" variant="ghost" icon="plus" onClick={() => setAddingSub(true)} title={`A bot that works under ${a.name}, using its connection`}>
              Add sub-bot
            </Button>
          )}
          <span className="grow" />
          <Button size="sm" variant="ghost" icon="x" onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      ) : (
        <div className="agent-connect row-gap end">
          <Button size="sm" variant="ghost" icon="x" onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      )}
      <Dialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={`Remove ${a.name}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmRemove(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              icon="x"
              busy={busy === 'remove'}
              onClick={() =>
                void act('remove', () => api.del(`/agents/${a.id}`).then(() => setConfirmRemove(false)), `${a.name} was removed. The records it saved are still in the Library.`)
              }
            >
              Remove {a.name}
            </Button>
          </>
        }
      >
        <p>
          {a.name}'s connection is revoked at once and it disappears from Agents and Connections. Its settings, brief and index are deleted. To bring it back, add it again
          with the wizard.
        </p>
        <p className="muted">
          {a.writes ? `The ${plural(a.writes, 'record')} it saved stay in the Library (${a.policy.write.project}).` : 'It has not saved any records.'}
          {subs.length ? `Its ${plural(subs.length, 'sub-bot')} (${subs.map((s) => s.name).join(', ')}) go with it; what they saved stays too.` : ''}
        </p>
      </Dialog>
      {subs.length ? (
        <div className="agent-subs">
          {subs.map((s) => (
            <AgentCard key={s.id} a={s} parent={a} openId={openId} onToggleId={onToggleId} onChanged={onChanged} onResume={onResume} />
          ))}
        </div>
      ) : null}
      <SubBotDialog parent={a} open={addingSub} onClose={() => setAddingSub(false)} onAdded={onChanged} />
    </section>
  );
}

/** Adds a sub-bot under a primary bot: a name (and a team, if not the primary's); nothing to authorize. */
function SubBotDialog({ parent, open, onClose, onAdded }: { parent: Agent; open: boolean; onClose: () => void; onAdded: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [team, setTeam] = useState('');
  const [purpose, setPurpose] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setName('');
      setTeam(parent.team ?? '');
      setPurpose('');
    }
  }, [open, parent.team]);
  const add = async () => {
    setBusy(true);
    try {
      await api.post(`/agents/${parent.id}/sub-bots`, { name: name.trim(), team: team.trim() || null, ...(purpose.trim() ? { purpose: purpose.trim() } : {}) });
      toast('ok', `Added ${name.trim()} under ${parent.name}. Tell it to pass bot: "${name.trim()}" on every TensorBank call.`);
      onClose();
      onAdded();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Add a sub-bot under ${parent.name}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="plus" busy={busy} disabled={!name.trim()} onClick={() => void add()}>
            Add sub-bot
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void add();
        }}
      >
        <p className="muted">
          A sub-bot uses {parent.name}'s connection, so there is nothing to authorize. It starts with {parent.name}'s settings and can never read or save beyond them; what it saves is
          recorded as its own.
        </p>
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="e.g. Karl" autoFocus required />
        </label>
        <label className="field">
          <span>Team</span>
          <input value={team} onChange={(e) => setTeam(e.target.value)} maxLength={40} placeholder={parent.team ?? 'none'} />
        </label>
        <label className="field">
          <span>What it's for (optional)</span>
          <input value={purpose} onChange={(e) => setPurpose(e.target.value)} maxLength={300} />
        </label>
      </form>
    </Dialog>
  );
}

interface Activity {
  daily: { day: string; searches: number; reads: number; saves: number; index_reads: number }[];
  recent: { at: string; action: string; outcome: string; target: string | null; query: string | null; results: number | null; title: string | null }[];
  saves: { id: string; title: string; type: string; review_state: string; lifecycle_state: string; created_at: string }[];
  unreviewed: number;
}

const ACTION_LABEL: Record<string, string> = {
  'memory.search': 'searched',
  'memory.fetch': 'read',
  'memory.save': 'saved',
  'memory.index': 'read its index',
  'memory.whats_new': "checked what's new",
};

/** What a bot has been doing: a 14-day strip, its latest calls and its saves. */
function ActivityPanel({ a }: { a: Agent }) {
  const q = useApi<Activity>(`/agents/${a.id}/activity`);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} />;
  const d = q.data;
  const days = Array.from({ length: 14 }, (_, i) => new Date(Date.now() - (13 - i) * 86400_000).toISOString().slice(0, 10));
  const byDay = new Map(d.daily.map((x) => [x.day, x]));
  const max = Math.max(1, ...d.daily.map((x) => x.searches + x.reads + x.saves + x.index_reads));
  return (
    <div className="index-panel activity-panel">
      <div className="activity-strip" aria-label="Calls per day, last 14 days">
        {days.map((day) => {
          const x = byDay.get(day);
          const n = x ? x.searches + x.reads + x.saves + x.index_reads : 0;
          return (
            <span key={day} className="activity-bar" title={`${day}: ${n} call${n === 1 ? '' : 's'}`}>
              <span style={{ height: `${Math.round((n / max) * 100)}%` }} />
            </span>
          );
        })}
      </div>
      <div className="policy-grid">
        <div>
          <h3 className="section-label">Latest calls</h3>
          {d.recent.length ? (
            <ul className="activity-list">
              {d.recent.slice(0, 12).map((r, i) => (
                <li key={i}>
                  <span className={r.outcome === 'ok' ? '' : 'warn'}>{ACTION_LABEL[r.action] ?? r.action}</span>{' '}
                  {r.query ? <code>{r.query}</code> : null}
                  {r.target && r.title ? <Link to={`/library?r=${r.target}`}>{r.title}</Link> : null}
                  {r.results !== null && r.action === 'memory.search' ? <span className="muted"> · {plural(r.results, 'result')}</span> : null}
                  <span className="muted small"> · <Time value={r.at} /></span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">No calls yet.</p>
          )}
        </div>
        <div>
          <h3 className="section-label">Saves</h3>
          {d.saves.length ? (
            <ul className="activity-list">
              {d.saves.slice(0, 10).map((s) => (
                <li key={s.id}>
                  <Link to={`/library?r=${s.id}`}>{s.title}</Link> <Badge tone={s.review_state === 'confirmed' ? 'ok' : s.review_state === 'rejected' ? 'neutral' : 'warn'}>{s.review_state}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">Nothing saved yet.</p>
          )}
          {d.unreviewed ? (
            <Link to={`/review?lane=bots&by=${a.id}`} className="btn btn-sm btn-secondary">
              <Icon name="check" size={14} /> Review {plural(d.unreviewed, 'save')}
            </Link>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function IndexPanel({ a, busy, onRebuild }: { a: Agent; busy: boolean; onRebuild: () => void }) {
  const q = useApi<{ state: string; built_at: string | null; model: string | null; inputs: number; title: string | null; body_md: string | null }>(`/agents/${a.id}/index?v=${a.index.built_at ?? ''}`);
  const explain: Record<Agent['index']['state'], string> = {
    none: a.index.pending_work_id ? 'Queued: the next scheduled ChatGPT run writes it.' : `${a.name} can read no records yet, so there is nothing to index.`,
    ready: `Up to date with everything ${a.name} can read.`,
    stale: `Some records changed since it was written; ${a.name} still gets it. It is refreshed at most once a day.`,
    withheld: `${a.name} can no longer read a record it was written from, so it is withheld until rebuilt.`,
  };
  return (
    <div className="index-panel">
      <div className="row-gap">
        <span className="muted small">
          {explain[a.index.state]}
          {a.index.built_at ? (
            <>
              {' '}
              Written <Time value={a.index.built_at} /> from {plural(a.index.inputs, 'record')}
              {a.index.model ? ` by ${a.index.model}` : ''}.
            </>
          ) : null}
        </span>
        <span className="grow" />
        <Button size="sm" icon="refresh" busy={busy} disabled={!!a.index.pending_work_id} onClick={onRebuild}>
          {a.index.pending_work_id ? 'Queued' : 'Rebuild now'}
        </Button>
      </div>
      {q.data?.body_md ? (
        <div className="index-body">
          <Markdown text={q.data.body_md} />
        </div>
      ) : null}
    </div>
  );
}

interface LibrarianRequest {
  id: string;
  topic: string;
  project: string | null;
  status: 'pending' | 'ready' | 'withdrawn' | 'empty';
  inputs: number;
  asked_at: string;
  ready_at: string | null;
  collected_at: string | null;
  title: string | null;
  body_md: string | null;
  model: string | null;
}

const REQUEST_STATE: Record<LibrarianRequest['status'], { label: string; tone: 'ok' | 'warn' | 'neutral' | 'info' }> = {
  pending: { label: 'being written', tone: 'info' },
  ready: { label: 'ready', tone: 'ok' },
  withdrawn: { label: 'withdrawn', tone: 'neutral' },
  empty: { label: 'nothing matched', tone: 'neutral' },
};

/** Agents → a bot → Librarian: whether it may ask for briefs, and what it asked (docs/librarian.md). */
function LibrarianPanel({ a }: { a: Agent }) {
  const q = useApi<{ enabled: boolean; requests: LibrarianRequest[] }>(`/agents/${a.id}/librarian`);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const set = async (enabled: boolean) => {
    setBusy(true);
    try {
      await api.put(`/agents/${a.id}/librarian`, { enabled });
      toast('ok', enabled ? `${a.name} may ask the Librarian for briefs.` : `${a.name} may no longer ask; its waiting requests were withdrawn.`);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={3} />;
  const d = q.data;
  return (
    <div className="index-panel">
      <div className="row-gap">
        <span className="muted small grow">
          {d.enabled
            ? `${a.name} may ask for a short, cited brief on a topic. It gets the matching records at once, and ChatGPT writes the brief at its next run, from only what ${a.name} may read. Briefs reach it marked unconfirmed; only ${a.name} reads them.`
            : `Let ${a.name} ask the Librarian for briefs: a distilled, cited account of a topic, written by ChatGPT from only what ${a.name} may read, so it reads less. At most 3 waiting and 10 a day.`}
        </span>
        <Button size="sm" icon={d.enabled ? 'x' : 'check'} variant={d.enabled ? 'ghost' : undefined} busy={busy} onClick={() => void set(!d.enabled)}>
          {d.enabled ? 'Turn off' : 'Allow'}
        </Button>
      </div>
      {d.requests.length ? (
        <ul className="plain-list">
          {d.requests.map((r) => (
            <li key={r.id} className="spot-item">
              <div className="row-gap">
                <span className="grow ellipsis">{r.topic}</span>
                {r.project ? <span className="muted small">{r.project}</span> : null}
                <Badge tone={REQUEST_STATE[r.status].tone}>{REQUEST_STATE[r.status].label}</Badge>
                <span className="muted small">
                  <Time value={r.asked_at} />
                </span>
                {r.body_md ? (
                  <Button size="sm" variant="ghost" onClick={() => setShown(shown === r.id ? null : r.id)} aria-expanded={shown === r.id}>
                    {shown === r.id ? 'Hide' : 'Read'}
                  </Button>
                ) : null}
              </div>
              {shown === r.id && r.body_md ? (
                <div className="index-body">
                  <p className="muted small">
                    From {plural(r.inputs, 'record')}
                    {r.model ? `, by ${r.model}` : ''}
                    {r.collected_at ? '; collected' : '; not collected yet'}.
                  </p>
                  <Markdown text={r.body_md} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : d.enabled ? (
        <p className="muted small">No requests yet.</p>
      ) : null}
    </div>
  );
}

function BriefEditor({ a, onSaved }: { a: Agent; onSaved: () => void }) {
  const [purpose, setPurpose] = useState(a.profile?.purpose ?? '');
  const [brief, setBrief] = useState(a.profile?.index_brief ?? '');
  const [platform, setPlatform] = useState<Platform>(a.profile?.platform ?? 'other');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toast = useToast();
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.put(`/agents/${a.id}/profile`, { platform, purpose: purpose.trim() || null, index_brief: brief.trim() || null });
      toast('ok', `Saved. ${a.name}'s index follows the new brief from its next refresh (use Rebuild now to refresh it today).`);
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="policy">
      <div className="policy-grid">
        <div>
          <label className="field">
            <span>What {a.name} is for</span>
            <textarea value={purpose} onChange={(e) => setPurpose(e.target.value)} maxLength={500} rows={2} />
          </label>
          <label className="field">
            <span>Brief for its index</span>
            <textarea value={brief} onChange={(e) => setBrief(e.target.value)} maxLength={2000} rows={5} placeholder="What should the index emphasise? What should it leave out?" />
          </label>
        </div>
        <div>
          <label className="field">
            <span>Runs on</span>
            <select value={platform} onChange={(e) => setPlatform(e.target.value as Platform)}>
              {Object.values(PLATFORM_INFO).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <p className="muted small">The brief shapes the index. What {a.name} may read at all is set by its policy: tags under Always deny are never shown to it.</p>
        </div>
      </div>
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <div className="row-gap end">
        <Button variant="primary" icon="check" busy={busy} onClick={() => void save()}>
          Save brief
        </Button>
      </div>
    </div>
  );
}

function ImportCard() {
  const q = useApi<{ imports: MemoryImport[] }>('/imports');
  const [project, setProject] = useState('');
  const [guidance, setGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<string | null>(null);
  const toast = useToast();
  const pending = q.data?.imports.find((i) => i.status === 'pending');
  const mine = started ? q.data?.imports.find((i) => i.work_id === started) : undefined;
  // The import just started counts only while the server still has it pending.
  const workId = (mine && mine.status !== 'pending' ? null : started) ?? pending?.work_id ?? null;
  const reload = q.reload;
  useEffect(() => {
    if (mine && mine.status !== 'pending') setStarted(null);
  }, [mine]);
  // While an import runs in ChatGPT, follow its progress (entries saved, finished).
  useEffect(() => {
    if (!workId) return;
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, [workId, reload]);
  const prompt = workId
    ? `Use TensorBank: run memory import ${workId}. Call tensorbank_next_work with task "memory-import" and work_id "${workId}", follow its playbook, and save everything you remember about me with tensorbank_import_memories.`
    : '';
  const start = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ work_id: string }>('/imports', { project: project.trim() || null, guidance: guidance.trim() || null });
      setStarted(r.work_id);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async (id: string) => {
    try {
      await api.post(`/imports/${id}/cancel`, {});
    } catch (e) {
      // Already finished or cancelled elsewhere: the refreshed list shows which.
      if (!(e instanceof ApiError && e.status === 404)) toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setStarted(null);
      q.reload();
    }
  };
  return (
    <section className="card import-card">
      <div className="card-head">
        <h2 className="agent-title">
          <Icon name="download" /> Import from ChatGPT's memory
        </h2>
      </div>
      <p className="muted">
        ChatGPT saves what it knows about you and your work as <strong>confirmed</strong> records, one subject each, tagged <code>chatgpt-memory</code>. Personal, financial and
        similar entries are tagged <code>sensitive</code>, so outreach bots never see them. Only an import you start here can save confirmed records.
      </p>
      {workId ? (
        <>
          <p className="muted small">Paste this into a ChatGPT chat (chat mode, with TensorBank turned on). Running it again later continues the same import.</p>
          <div className="copy-row">
            <code>{prompt}</code>
            <Button
              size="sm"
              icon="copy"
              onClick={() =>
                navigator.clipboard.writeText(prompt).then(
                  () => toast('ok', 'Prompt copied'),
                  () => toast('err', 'Copy failed. Select the prompt and copy it manually.'),
                )
              }
            >
              Copy
            </Button>
          </div>
          <div className="row-gap end">
            <Button size="sm" variant="ghost" icon="x" onClick={() => void cancel(workId)}>
              Cancel this import
            </Button>
          </div>
        </>
      ) : (
        <div className="policy-grid">
          <div>
            <label className="field">
              <span>Guidance (optional)</span>
              <textarea value={guidance} onChange={(e) => setGuidance(e.target.value)} maxLength={2000} rows={3} placeholder="e.g. Cover my businesses, clients and tools. Skip anything about my health." />
            </label>
          </div>
          <div>
            <label className="field">
              <span>Default project (optional)</span>
              <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} placeholder="Entries can still name their own" />
            </label>
            <Button variant="primary" icon="sparkles" busy={busy} onClick={() => void start()}>
              Start an import
            </Button>
          </div>
        </div>
      )}
      {q.data?.imports.length ? (
        <ul className="import-list">
          {q.data.imports.map((i) => (
            <li key={i.work_id}>
              <Badge tone={i.status === 'done' ? 'ok' : i.status === 'pending' ? 'accent' : 'neutral'}>{i.status === 'pending' ? 'in progress' : i.status}</Badge>
              <Link to={`/library?source=chatgpt-memory`}>{plural(i.saved, 'entry', 'entries')}</Link>
              <span className="muted small">
                started <Time value={i.created_at} />
                {i.project ? ` · ${i.project}` : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function PolicyEditor({ a, onSaved }: { a: Agent; onSaved: () => void }) {
  // TensorSquare fork (docs/fork-ledger.md): a draft kept across the Square's confirmation is put back (squarePolicyDraft).
  const [kept, setKept] = useState(() => squarePolicyDraft.take<AgentPolicy>(a.id, a.policy_rev)); // TensorSquare fork (docs/fork-ledger.md)
  const [policy, setPolicy] = useState<AgentPolicy>(kept?.policy ?? a.policy); // TensorSquare fork (docs/fork-ledger.md)
  const [team, setTeam] = useState(kept?.team ?? a.team ?? ''); // TensorSquare fork (docs/fork-ledger.md)
  // TensorSquare fork (docs/fork-ledger.md): "Also may save to" keeps what is typed while it is typed (a space or a comma
  // stays); the policy takes the names in it at once, and the field is tidied when focus leaves it.
  const [saveTo, setSaveTo] = useState(kept?.saveTo ?? squareProjectsText(a.policy.write.projects ?? [])); // TensorSquare fork (docs/fork-ledger.md)
  // The version this draft was opened from, kept with it: a refresh of the page for something else doesn't move it
  // (QC388-4); only a successful save does.
  const [rev, setRev] = useState(a.policy_rev);
  const [preview, setPreview] = useState<PolicyPreview>(a.preview);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // TensorSquare fork (docs/fork-ledger.md): the last successful save, with what it saved (team and policy, as sent): its
  // notice shows only while the form still holds that, and is gone once another save starts or fails (QC3-3).
  const [lastSave, setLastSave] = useState<{ at: number; sent: string } | null>(null);
  const toast = useToast();
  const current = { team: team.trim() || null, policy };
  // Only the preview is debounced; saving always sends what is on screen.
  const draft = useDebounced(JSON.stringify(current), 350);

  useEffect(() => {
    let live = true;
    api
      .post<PolicyPreview>(`/agents/${a.id}/preview`, JSON.parse(draft) as object)
      .then((p) => live && setPreview(p))
      .catch(() => undefined); // incomplete rules are validated on save
    return () => {
      live = false;
    };
  }, [draft, a.id]);

  const save = async () => {
    setBusy(true);
    setError(undefined);
    setLastSave(null); // TensorSquare fork (docs/fork-ledger.md)
    const sent = JSON.stringify(current); // TensorSquare fork (docs/fork-ledger.md)
    squarePolicyDraft.keep({ id: a.id, rev, team, policy, saveTo }); // TensorSquare fork (docs/fork-ledger.md)
    try {
      const saved = await api.put<Agent>(`/agents/${a.id}/policy`, { ...current, expected_rev: rev });
      squarePolicyDraft.clear(); // TensorSquare fork (docs/fork-ledger.md)
      setKept(null); // TensorSquare fork (docs/fork-ledger.md)
      setRev(saved.policy_rev);
      setLastSave({ at: Date.now(), sent }); // TensorSquare fork (docs/fork-ledger.md)
      if (!SQUARE) toast('ok', `Policy for ${a.name} saved`); // TensorSquare fork (docs/fork-ledger.md): there SquareSaved says it, once
      onSaved();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'CONFIRM_REQUIRED')) squarePolicyDraft.clear(); // TensorSquare fork (docs/fork-ledger.md)
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const rules = (kind: 'allow' | 'deny') => (
    <div className="rules">
      <div className="rules-head">
        <strong>{kind === 'allow' ? 'Also allow' : 'Always deny'}</strong>
        <span className="muted small">{kind === 'allow' ? 'records matching any of these' : 'deny wins over everything else'}</span>
      </div>
      {policy.read[kind].map((r, i) => (
        <div className="rule" key={i}>
          <select
            aria-label="Field"
            value={r.field}
            onChange={(e) => setPolicy(withRule(policy, kind, i, { ...r, field: e.target.value as RuleField }))}
          >
            {FIELDS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          <span className="muted">is</span>
          <input aria-label="Value" value={r.value} maxLength={100} onChange={(e) => setPolicy(withRule(policy, kind, i, { ...r, value: e.target.value }))} />
          <Button size="sm" variant="ghost" icon="x" aria-label="Remove rule" onClick={() => setPolicy(withRule(policy, kind, i, null))} />
        </div>
      ))}
      <Button size="sm" variant="ghost" icon="plus" onClick={() => setPolicy(withRule(policy, kind, policy.read[kind].length, { field: 'project', value: '' }))}>
        {squareRuleLabel(kind) /* TensorSquare fork (docs/fork-ledger.md): "Add rule" in plain TensorBank */}
      </Button>
    </div>
  );

  return (
    <div className="policy">
      {kept ? <p className="square-draft-back" role="status">Your unsaved changes are back. Now that you’ve confirmed it’s you, press Save policy again.</p> : null} {/* TensorSquare fork (docs/fork-ledger.md) */}
      <div className="policy-grid">
        <div>
          <h3 className={squareClass('section-label', 'square-plain-h')}>Reading</h3> {/* TensorSquare fork (docs/fork-ledger.md) */}
          <label className="check">
            <input
              type="checkbox"
              checked={!!policy.read.everything}
              onChange={(e) => setPolicy({ ...policy, read: { ...policy.read, everything: e.target.checked } })}
            />
            Read everything (except {googleOffered() ? 'Gmail, ' : ''}rejected records and the deny rules below) {/* TensorSquare fork (docs/fork-ledger.md) */}
          </label>
          <label className="check">
            <input type="checkbox" checked={policy.read.team} onChange={(e) => setPolicy({ ...policy, read: { ...policy.read, team: e.target.checked } })} />
            Read what its team saved
          </label>
          <label className="field">
            <span>Team</span>
            <input value={team} onChange={(e) => setTeam(e.target.value)} maxLength={40} placeholder="no team: only its own saves" />
          </label>
          {rules('allow')}
          {rules('deny')}
          <SquareReadable preview={preview} /> {/* TensorSquare fork (docs/fork-ledger.md) */}
        </div>
        <div>
          <h3 className={squareClass('section-label', 'square-plain-h')}>Saving</h3> {/* TensorSquare fork (docs/fork-ledger.md) */}
          <label className="field">
            <span>Inbox project</span>
            <input value={policy.write.project} maxLength={80} onChange={(e) => setPolicy({ ...policy, write: { ...policy.write, project: e.target.value } })} />
          </label>
          {/* TensorSquare fork (docs/fork-ledger.md): inside a Square the same text is one token field (SquareSaveTo); plain TensorBank keeps the field below. */}
          {SQUARE ? <SquareSaveTo text={saveTo} inbox={policy.write.project} onText={(t) => { setSaveTo(t); setPolicy({ ...policy, write: { ...policy.write, projects: squareProjectsParse(t) } }); }} onTidy={() => setSaveTo(squareProjectsText(policy.write.projects ?? []))} /> : (
          <label className="field">
            <span>Also may save to (projects it names; comma-separated)</span>
            <input
              value={saveTo}
              maxLength={1700}
              placeholder={SQUARE ? 'A project’s name, then a comma' : 'Tom Voice'} // TensorSquare fork (docs/fork-ledger.md)
              aria-label="Also may save to (projects it names; comma-separated)" // TensorSquare fork (docs/fork-ledger.md)
              onChange={(e) => {
                setSaveTo(e.target.value);
                setPolicy({
                  ...policy,
                  write: { ...policy.write, projects: e.target.value.split(',').map((p) => p.trim()).filter(Boolean).slice(0, 20) },
                });
              }}
              onBlur={() => setSaveTo((policy.write.projects ?? []).join(', '))}
            />
          </label>
          )} {/* TensorSquare fork (docs/fork-ledger.md) */}
          <label className="field">
            <span>Saves per hour</span>
            <input
              type="number"
              min={0}
              max={1000}
              value={policy.write.perHour}
              onChange={(e) => setPolicy({ ...policy, write: { ...policy.write, perHour: Math.max(0, Math.min(1000, Number(e.target.value) || 0)) } })}
            />
          </label>
          <div className="preview card" hidden={SQUARE}> {/* TensorSquare fork (docs/fork-ledger.md): there SquareReadable shows it, under Reading */}
            <div className="preview-count">
              <span className="stat-value">{preview.readable}</span>
              <span className="muted">of {preview.total} records readable</span>
            </div>
            {preview.sample.length ? (
              <ul className="preview-list">
                {preview.sample.map((s) => (
                  <li key={s.id}>
                    <Link to={`/library?r=${s.id}`} className="ellipsis">
                      {s.title}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted small">Nothing yet: this bot can read only what its team saves.</p>
            )}
          </div>
        </div>
      </div>
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <div className="row-gap end">
        <SquareSaved at={lastSave?.at ?? 0} current={!!lastSave && lastSave.sent === JSON.stringify(current)} name={a.name} /> {/* TensorSquare fork (docs/fork-ledger.md) */}
        <Button variant="primary" icon="check" busy={busy} onClick={() => void save()}>
          Save policy
        </Button>
      </div>
    </div>
  );
}

function withRule(p: AgentPolicy, kind: 'allow' | 'deny', i: number, rule: AgentPolicy['read']['allow'][number] | null): AgentPolicy {
  const list = [...p.read[kind]];
  if (rule === null) list.splice(i, 1);
  else list[i] = rule;
  return { ...p, read: { ...p.read, [kind]: list } };
}
