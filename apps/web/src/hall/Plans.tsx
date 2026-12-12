import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, navigate, useLocation } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api, ApiError } from '../api';
import { useAction, useApi } from '../hooks';
import { PlanCanvas, type Selection } from './PlanCanvas';
import {
  CAP_BY_CHECK,
  CHECKED_WORDS,
  END_WORDS,
  STOP_WHEN,
  STOP_WORDS,
  type CheckedBy,
  type LadderData,
  type LoopView,
  type PickData,
  type PlanDetail,
  type PlanDoc,
  type PlanEdge,
  type PlanLoop,
  type PlansData,
  type RosterAgent,
  type RunView,
} from './planTypes';
import './plans.css';

// TensorHall › Plans (H3): the list (active, drafts, retired), the picker, and a plan's page: its
// sentences (the full editor, complete on a phone and with a keyboard), the canvas (the same plan as a graph), the apply
// preview, undo and retire, drift, its loops with their run logs, and its trust ladders. Sentences first; every number
// from the Square's own rows.

/** A time the Hall gives in ms, as the Time component takes it (an ISO string). */
const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function HallPlansRoute({ path }: { path: string }) {
  const m = /^\/hall\/plans\/([^/]+)\/?$/.exec(path);
  if (m) return <HallPlan id={decodeURIComponent(m[1]!)} />;
  return <HallPlans />;
}

function Head({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        <p className="muted">{children}</p>
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}

// ---- The list and the picker -------------------------------------------------------------------------------------------

function HallPlans() {
  const q = useApi<PlansData>('/hall/plans');
  const head = (
    <Head title="Plans">
      How your agents should work together. A plan sets who asks whom, what each connection may do without you, and the caps on loops. Your Square enforces it when they send.
    </Head>
  );
  if (q.error && !q.data)
    return (
      <div className="page hall">
        {head}
        <ErrorBox error={q.error} onRetry={q.reload} what="your plans" />
      </div>
    );
  if (!q.data)
    return (
      <div className="page hall">
        {head}
        <Skeleton lines={6} />
      </div>
    );
  const d = q.data;
  const groups: { state: 'active' | 'draft' | 'retired'; title: string; says: string }[] = [
    { state: 'active', title: 'In force', says: 'Applied: your Square enforces these now.' },
    { state: 'draft', title: 'Drafts', says: 'Nothing in a draft is in force until you apply it.' },
    { state: 'retired', title: 'Retired', says: 'Kept for their record. Their caps stopped; how messages pass stayed as it was.' },
  ];
  // H8 (design pass): with plans already made, they come first and starting another comes after them; with none, the
  // three questions are the first thing on the page.
  const have = d.plans.length > 0;
  return (
    <div className="page hall">
      {head}
      {have ? null : <PickerCard d={d} />}
      {!have ? (
        <section className="card">
          <Empty icon="layers" title="No plans yet">
            Answer the three questions above for a plan to start from{d.from_map ? ', or make one from what your agents do now' : ''}. A draft changes nothing until you apply it.
          </Empty>
        </section>
      ) : (
        groups.map((g) => {
          const list = d.plans.filter((p) => p.state === g.state);
          if (!list.length) return null;
          return (
            <section key={g.state} className="card plan-group" aria-labelledby={`plans-${g.state}`}>
              <h2 id={`plans-${g.state}`}>{g.title}</h2>
              <p className="muted small">{g.says}</p>
              <ul className="plan-list">
                {list.map((p) => (
                  <li key={p.id}>
                    <Link to={`/hall/plans/${encodeURIComponent(p.id)}`} className="plan-list-name">
                      {p.name}
                    </Link>
                    <span className="small muted">
                      {p.template_name}
                      {p.agents.length ? ` · ${p.agents.join(', ')}` : ''}
                      {p.roles_unfilled ? ` · ${plural(p.roles_unfilled, 'role')} to fill` : ''}
                      {p.loops ? ` · ${plural(p.loops, 'loop')}` : ''}
                    </span>
                    {p.changed_since_applied ? <Badge tone="warn">Changed since applied</Badge> : null}
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}
      {have ? <PickerCard d={d} /> : null}
    </div>
  );
}

function PickerCard({ d }: { d: PlansData }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [agents, setAgents] = useState<'1' | '2' | '3'>('2');
  const [check, setCheck] = useState<'yes' | 'no'>('yes');
  const [repeats, setRepeats] = useState<'yes' | 'no'>('no');
  const [chosen, setChosen] = useState<string[]>([]);
  const pick = useApi<PickData>(`/hall/plans/pick?agents=${agents}&check=${check}&repeats=${repeats}`);
  const mine = d.roster.filter((a) => a.status === 'active');
  const name = (id: string) => d.templates.find((t) => t.id === id)?.name ?? id;
  const start = (template: string) =>
    run('start', async () => {
      const out = await api.post<{ id: string }>('/hall/plans', { from: 'template', template, agents: chosen });
      navigate(`/hall/plans/${encodeURIComponent(out.id)}`);
    });
  const fromMap = () =>
    run('map', async () => {
      const out = await api.post<{ id: string }>('/hall/plans', { from: 'map' });
      navigate(`/hall/plans/${encodeURIComponent(out.id)}`);
    });
  const radio = (label: string, value: string, set: (v: never) => void, options: [string, string][]) => (
    <fieldset className="radio-choices plan-question">
      <legend>{label}</legend>
      {options.map(([v, words]) => (
        <label key={v} className="radio-choice">
          <input type="radio" name={label} value={v} checked={value === v} onChange={() => set(v as never)} />
          <span>{words}</span>
        </label>
      ))}
    </fieldset>
  );
  return (
    <section className="card plan-picker" id="start" aria-labelledby="plan-picker-h">
      <h2 id="plan-picker-h">
        <Icon name="sparkles" /> Start a plan
      </h2>
      <p className="small muted">Three questions. The Hall suggests the simplest plan that fits: you can always grow it later.</p>
      <div className="plan-questions">
        {radio('How many agents take part?', agents, setAgents, [
          ['1', 'One'],
          ['2', 'Two'],
          ['3', 'Three or more'],
        ])}
        {radio('Must someone check the work?', check, setCheck, [
          ['yes', 'Yes'],
          ['no', 'No'],
        ])}
        {radio('Does it go round until it is right?', repeats, setRepeats, [
          ['yes', 'Yes: draft, review, redraft'],
          ['no', 'No: once through'],
        ])}
      </div>
      {pick.data ? (
        <div className="plan-recommend" role="status">
          <p>
            <strong>Suggested: {name(pick.data.recommend)}.</strong> {d.templates.find((t) => t.id === pick.data!.recommend)?.says}
          </p>
          <p className="small">
            <strong>Why:</strong> {pick.data.why}
          </p>
          <p className="small">
            <strong>What you give up:</strong> {pick.data.gives_up}
          </p>
        </div>
      ) : pick.error ? (
        <ErrorBox error={pick.error} onRetry={pick.reload} what="the suggestion" />
      ) : (
        <Skeleton lines={2} />
      )}
      {mine.length ? (
        <fieldset className="plan-agents">
          <legend>Which of your agents? In order: the first you choose goes first.</legend>
          <div className="checks">
            {mine.map((a) => (
              <label key={a.id}>
                <input type="checkbox" checked={chosen.includes(a.id)} onChange={(e) => setChosen((x) => (e.target.checked ? [...x, a.id] : x.filter((y) => y !== a.id)))} /> {a.name}
                {chosen.includes(a.id) ? <span className="muted small"> ({chosen.indexOf(a.id) + 1})</span> : null}
              </label>
            ))}
          </div>
          <p className="field-hint">Places you leave empty become roles (“a reviewer”) to fill before it is applied.</p>
        </fieldset>
      ) : null}
      <div className="hall-actions">
        <Button variant="primary" icon="plus" busy={busy === 'start'} disabled={!pick.data} onClick={() => pick.data && void start(pick.data.recommend)}>
          {pick.data ? `Start a ${name(pick.data.recommend).toLowerCase()} draft` : 'Start a draft'}
        </Button>
        {d.from_map ? (
          <Button icon="graph" busy={busy === 'map'} onClick={() => void fromMap()}>
            Make a plan from what my agents do now
          </Button>
        ) : null}
      </div>
      {pick.data?.outgrow.length ? (
        <details className="plan-outgrow">
          <summary>When you outgrow this</summary>
          <ul>
            {pick.data.outgrow.map((o) => (
              <li key={o.id}>
                <strong>{o.name}</strong>: {o.when}.{' '}
                <button type="button" className="link-button" onClick={() => void start(o.id)}>
                  Start one instead
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

// ---- One plan ----------------------------------------------------------------------------------------------------------

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function HallPlan({ id }: { id: string }) {
  const q = useApi<PlanDetail>(`/hall/plans/${encodeURIComponent(id)}`, { pollMs: 60_000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [draft, setDraft] = useState<PlanDoc | null>(null);
  const [base, setBase] = useState<string>('');
  // The revision the owner's edits began from (QC-h3-10): a save names it, so another tab's save is never overwritten.
  const [baseRev, setBaseRev] = useState<number | null>(null);
  const [selected, setSelected] = useState<Selection>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const show = useLocation().query.get('show');
  const runParam = useLocation().query.get('run');
  const d = q.data;
  // The draft follows what was saved while the owner has no unsaved changes; with changes, it keeps the revision they
  // began from, and a save from it is refused if the plan was saved elsewhere meanwhile.
  useEffect(() => {
    if (!d) return;
    if (!draft || JSON.stringify(draft) === base) {
      setDraft(clone(d.doc));
      setBase(JSON.stringify(d.doc));
      setBaseRev(d.plan.rev);
    }
  }, [d]);
  useEffect(() => {
    if (show && d) document.getElementById(`plan-${show}`)?.scrollIntoView({ block: 'start' });
  }, [show, !!d]);

  const head = (
    <Head title={d?.plan.name ?? 'Plan'} actions={d ? <StateBadge s={d.plan.state} /> : undefined}>
      {d ? `${d.plan.template_name}. ${d.plan.state === 'active' ? 'In force: your Square enforces it.' : d.plan.state === 'draft' ? 'A draft: nothing in it is in force until you apply it.' : 'Retired: kept for its record.'}` : 'A floor plan and its contracts.'}
    </Head>
  );
  if (q.error && !d)
    return (
      <div className="page hall">
        <p className="small">
          <Link to="/hall/plans">← Plans</Link>
        </p>
        {head}
        {q.error.status === 404 ? <Empty icon="info" title="No such plan">It may have been a draft that was deleted.</Empty> : <ErrorBox error={q.error} onRetry={q.reload} what="this plan" />}
      </div>
    );
  if (!d || !draft)
    return (
      <div className="page hall">
        {head}
        <Skeleton lines={8} />
      </div>
    );
  const dirty = JSON.stringify(draft) !== JSON.stringify(d.doc);
  const editable = d.plan.state !== 'retired';
  const save = () =>
    run('save', async () => {
      setProblem(null);
      try {
        const out = await api.put<{ rev: number }>(`/hall/plans/${encodeURIComponent(id)}`, { doc: draft, rev: baseRev ?? d.plan.rev });
        setBase(JSON.stringify(draft));
        setBaseRev(out.rev);
        toast('ok', 'Saved. Nothing changes until you apply it.');
        q.reload();
      } catch (e) {
        if (e instanceof ApiError) setProblem(e.message);
        throw e;
      }
    });
  return (
    <div className="page hall plan-page">
      <p className="small">
        <Link to="/hall/plans">← Plans</Link>
      </p>
      {head}
      {d.today.length ? <TodayNotes d={d} id={id} onDone={q.reload} /> : null}
      <div className="plan-views">
        <section className="card plan-sentences" aria-labelledby="plan-sentences-h">
          <h2 id="plan-sentences-h">
            <Icon name="edit" /> The plan in sentences
          </h2>
          <Sentences d={d} doc={draft} setDoc={editable ? setDraft : undefined} selected={selected} onSelect={setSelected} />
        </section>
        <section className="card plan-graph" aria-labelledby="plan-graph-h">
          <h2 id="plan-graph-h">
            <Icon name="graph" /> The same plan as a graph
          </h2>
          <CanvasBlock d={d} doc={draft} setDoc={editable ? setDraft : undefined} selected={selected} onSelect={setSelected} />
        </section>
      </div>
      {editable && dirty ? (
        <div className="plan-savebar" role="region" aria-label="Unsaved changes">
          <span>You have unsaved changes to this plan.</span>
          {problem ? (
            <span className="field-error" role="alert">
              <Icon name="error" size={13} /> {problem}
            </span>
          ) : null}
          <div className="hall-actions">
            <Button variant="primary" icon="check" busy={busy === 'save'} onClick={() => void save()}>
              Save draft
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setDraft(clone(d.doc));
                setBase(JSON.stringify(d.doc));
                setBaseRev(d.plan.rev);
                setProblem(null);
              }}
            >
              Discard changes
            </Button>
          </div>
        </div>
      ) : null}
      {editable ? <ApplyCard d={d} id={id} dirty={dirty} onDone={q.reload} /> : null}
      {d.plan.state === 'active' ? <InForceCard d={d} id={id} onDone={q.reload} /> : null}
      {d.plan.state === 'active' ? <DriftCard d={d} /> : null}
      {runParam ? <RunCard id={runParam} /> : null}
      {d.loops.length ? <LoopsCard d={d} onDone={q.reload} /> : null}
      {d.ladders.length ? <LaddersCard d={d} onDone={q.reload} /> : null}
      <VersionsCard d={d} id={id} />
    </div>
  );
}

function StateBadge({ s }: { s: 'draft' | 'active' | 'retired' }) {
  return s === 'active' ? <Badge tone="ok">In force</Badge> : s === 'draft' ? <Badge tone="neutral">Draft</Badge> : <Badge tone="neutral">Retired</Badge>;
}

function TodayNotes({ d, id, onDone }: { d: PlanDetail; id: string; onDone: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  return (
    <div className="callout tone-warn" role="status">
      <Icon name="alert" />
      <div className="callout-body">
        <div className="callout-title">This plan told you, on Today:</div>
        <ul className="hall-facts">
          {d.today.map((t) => (
            <li key={t.key}>
              <strong>{t.title}.</strong> {t.detail}
            </li>
          ))}
        </ul>
        <Button size="sm" busy={busy === 'noted'} onClick={() => void run('noted', async () => (await api.post(`/hall/plans/${encodeURIComponent(id)}/noted`), onDone()), 'Taken off Today.')}>
          Got it: take these off Today
        </Button>
      </div>
    </div>
  );
}

// ---- The sentences: the editor ------------------------------------------------------------------------------------------

interface ViewProps {
  d: PlanDetail;
  doc: PlanDoc;
  setDoc?: (f: PlanDoc | ((p: PlanDoc | null) => PlanDoc | null)) => void;
  selected: Selection;
  onSelect: (s: Selection) => void;
}

/** The verb of a connection's sentence, agreeing with its sender ("You hand work to", "Codex asks"; H8). */
const verbOf = (doc: PlanDoc, e: { from: string; kind: string }) => (isOwner(doc, e.from) ? (e.kind === 'consult' ? 'ask' : 'hand work to') : e.kind === 'consult' ? 'asks' : 'hands work to');

function namesOf(doc: PlanDoc, roster: RosterAgent[]): Record<string, string> {
  return Object.fromEntries(
    doc.nodes.map((n) => [n.id, n.who.kind === 'owner' ? 'You' : n.who.kind === 'role' ? n.who.role : (roster.find((a) => a.id === (n.who as { agent_id: string }).agent_id)?.name ?? 'A removed agent')]),
  );
}

const isOwner = (doc: PlanDoc, id: string) => doc.nodes.find((n) => n.id === id)?.who.kind === 'owner';
const agentId = (doc: PlanDoc, id: string) => {
  const n = doc.nodes.find((x) => x.id === id);
  return n?.who.kind === 'agent' ? n.who.agent_id : null;
};

/** The highest stop an edge may have (the server checks it again): its checker's cap; 2 with a guest or a Road. */
function capOf(doc: PlanDoc, roster: RosterAgent[], e: PlanEdge): number {
  const outside = [e.from, e.to].some((n) => {
    const a = agentId(doc, n);
    return !!a && !!roster.find((r) => r.id === a)?.outside;
  });
  return Math.min(CAP_BY_CHECK[e.checked_by], outside ? 2 : 4);
}

function newId(doc: PlanDoc, prefix: string): string {
  const used = new Set([...doc.nodes.map((n) => n.id), ...doc.edges.map((e) => e.id), ...doc.loops.map((l) => l.id)]);
  for (let i = 1; ; i++) if (!used.has(`${prefix}-${i}`)) return `${prefix}-${i}`;
}

function Sentences({ d, doc, setDoc, selected, onSelect }: ViewProps) {
  const names = namesOf(doc, d.roster);
  const edit = (f: (x: PlanDoc) => void) =>
    setDoc?.((p) => {
      if (!p) return p;
      const x = clone(p);
      f(x);
      return x;
    });
  const agents = d.roster.filter((a) => a.status !== 'removed');
  const live = (e: PlanEdge) => {
    const a = agentId(doc, e.from);
    const b = agentId(doc, e.to);
    return a && b ? d.live_stops[`${a}>${b}`] : undefined;
  };
  const ro = !setDoc;
  return (
    <div className="plan-editor">
      {ro ? (
        <p>
          <strong>{doc.name}.</strong> {doc.notes}
        </p>
      ) : (
        <>
          <label className="field">
            <span>Name</span>
            <input value={doc.name} maxLength={80} onChange={(e) => edit((x) => void (x.name = e.target.value))} />
          </label>
          <label className="field">
            <span>What it is for, in your words</span>
            <textarea rows={2} value={doc.notes} maxLength={2000} onChange={(e) => edit((x) => void (x.notes = e.target.value))} />
          </label>
        </>
      )}

      <h3 className="plan-sub">Who takes part</h3>
      <ul className="plan-people">
        {doc.nodes.map((n) => (
          <li key={n.id} className={selected?.type === 'node' && selected.id === n.id ? 'selected' : undefined} id={`plan-node-${n.id}`}>
            {n.who.kind === 'owner' || ro ? (
              <span>
                <strong>{names[n.id]}</strong>
                {n.who.kind === 'role' ? <span className="muted small"> (a role to fill)</span> : null}
              </span>
            ) : (
              <label className="plan-inline">
                <span className="sr-only">Who is {names[n.id]}</span>
                <select
                  value={n.who.kind === 'agent' ? n.who.agent_id : ''}
                  onChange={(e) =>
                    edit((x) => {
                      const node = x.nodes.find((y) => y.id === n.id)!;
                      node.who = e.target.value ? { kind: 'agent', agent_id: e.target.value } : { kind: 'role', role: n.who.kind === 'role' ? n.who.role : 'someone' };
                    })
                  }
                >
                  <option value="">{n.who.kind === 'role' ? `${n.who.role} (to fill)` : 'A role to fill later'}</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id} disabled={doc.nodes.some((y) => y.id !== n.id && y.who.kind === 'agent' && y.who.agent_id === a.id)}>
                      {a.name}
                      {a.vendor ? ` (${a.vendor})` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {n.who.kind !== 'owner' ? (
              <label className="plan-check">
                <input type="checkbox" disabled={ro} checked={doc.ladders.some((l) => l.node === n.id)} onChange={(e) => edit((x) => void (x.ladders = e.target.checked ? [...x.ladders, { node: n.id }] : x.ladders.filter((l) => l.node !== n.id)))} />
                <span>Asks several at once, earning it on a trust ladder</span>
              </label>
            ) : null}
            {!ro && n.who.kind !== 'owner' ? (
              <Button
                size="sm"
                variant="ghost"
                icon="x"
                onClick={() =>
                  edit((x) => {
                    x.nodes = x.nodes.filter((y) => y.id !== n.id);
                    x.edges = x.edges.filter((e) => e.from !== n.id && e.to !== n.id);
                    x.loops = x.loops.filter((l) => !l.members.includes(n.id));
                    x.ladders = x.ladders.filter((l) => l.node !== n.id);
                  })
                }
              >
                Take {names[n.id]} out
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {!ro && doc.nodes.length < 20 ? (
        <Button
          size="sm"
          icon="plus"
          onClick={() =>
            edit((x) => {
              const nid = newId(x, 'agent');
              x.nodes.push({ id: nid, who: { kind: 'role', role: 'another agent' }, x: 80 + (x.nodes.length % 4) * 170, y: 300 });
            })
          }
        >
          Add someone
        </Button>
      ) : null}

      <h3 className="plan-sub">Connections</h3>
      {doc.edges.length === 0 ? <p className="muted small">No connections yet: add one below, or connect two people on the graph.</p> : null}
      <ol className="plan-edges">
        {doc.edges.map((e) => {
          const owner = isOwner(doc, e.from) || isOwner(doc, e.to);
          const cap = capOf(doc, d.roster, e);
          const now = live(e);
          const sel = selected?.type === 'edge' && selected.id === e.id;
          return (
            <li key={e.id} id={`plan-edge-${e.id}`} className={sel ? 'plan-edge-item selected' : 'plan-edge-item'}>
              <p className="plan-sentence">
                <strong>{names[e.from]}</strong> {verbOf(doc, e)} <strong>{names[e.to]}</strong>
                {e.kind === 'consult' ? ' (a question: the asker keeps the outcome). ' : ' (the receiver owns the outcome). '}
                {owner ? 'Messages to and from you are never held.' : <>What passes without you: “{STOP_WORDS[e.autonomy]}”. Checked by {CHECKED_WORDS[e.checked_by].toLowerCase()}.</>}
                {e.daily_cap ? ` At most ${plural(e.daily_cap, 'message')} a day.` : ''}
                {e.expected_minutes ? ` An answer is expected within ${plural(e.expected_minutes, 'minute')}.` : ''}
                {e.context.thread !== 'all' ? (e.context.thread === 'summary' ? ' A summary of the conversation crosses.' : ' None of the conversation crosses.') : ''}
                {e.context.projects.length ? ` TensorBank projects: ${e.context.projects.join(', ')}.` : ''}
              </p>
              {!ro ? (
              <details className="plan-change">
                <summary>Change this connection</summary>
              <div className="plan-fields">
                <NodePick doc={doc} names={names} value={e.from} label="From" onChange={(v) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.from = v))} />
                <label className="field">
                  <span>How</span>
                  <select value={e.kind} onChange={(ev) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.kind = ev.target.value as PlanEdge['kind']))}>
                    <option value="consult">Asks (a question)</option>
                    <option value="transfer">Hands work to (a hand-off)</option>
                  </select>
                </label>
                <NodePick doc={doc} names={names} value={e.to} label="To" onChange={(v) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.to = v))} />
                {!owner ? (
                  <>
                    <label className="field">
                      <span>What passes without you</span>
                      <select disabled={ro} value={e.autonomy} onChange={(ev) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.autonomy = Number(ev.target.value)))}>
                        {[1, 2, 3, 4].map((s) => (
                          <option key={s} value={s} disabled={s > cap}>
                            {s}. {STOP_WORDS[s]}
                            {s > cap ? (cap === 2 && s > 2 && CAP_BY_CHECK[e.checked_by] > 2 ? ' (not with a guest or another Square)' : ' (needs more checking)') : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>Checked by</span>
                      <select
                        disabled={ro}
                        value={e.checked_by}
                        onChange={(ev) =>
                          edit((x) => {
                            const y = x.edges.find((z) => z.id === e.id)!;
                            y.checked_by = ev.target.value as CheckedBy;
                            y.autonomy = Math.min(y.autonomy, capOf(x, d.roster, y));
                          })
                        }
                      >
                        {(Object.keys(CHECKED_WORDS) as CheckedBy[]).map((c) => (
                          <option key={c} value={c}>
                            {CHECKED_WORDS[c]}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                ) : null}
                <label className="field">
                  <span>What of the conversation crosses</span>
                  <select disabled={ro} value={e.context.thread} onChange={(ev) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.context.thread = ev.target.value as PlanEdge['context']['thread']))}>
                    <option value="all">All of it</option>
                    <option value="summary">A summary</option>
                    <option value="none">None of it</option>
                  </select>
                </label>
                <ProjectsInput key={e.id} value={e.context.projects} onChange={(projects) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.context.projects = projects))} />
                <label className="field">
                  <span>An answer is expected within (minutes)</span>
                  <input type="number" disabled={ro} min={1} max={10080} value={e.expected_minutes ?? ''} onChange={(ev) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.expected_minutes = ev.target.value ? Math.max(1, Math.min(10080, Number(ev.target.value))) : null))} />
                </label>
                {!isOwner(doc, e.from) ? (
                  <label className="field">
                    <span>At most this many messages a day</span>
                    <input type="number" disabled={ro} min={1} max={1000} value={e.daily_cap ?? ''} onChange={(ev) => edit((x) => void (x.edges.find((y) => y.id === e.id)!.daily_cap = ev.target.value ? Math.max(1, Math.min(1000, Number(ev.target.value))) : null))} />
                  </label>
                ) : null}
              </div>
              </details>
              ) : null}
              {!owner ? (
                <p className="small muted">
                  When it is checked by {CHECKED_WORDS[e.checked_by].toLowerCase()}, it can go up to “{STOP_WORDS[cap]}”.{now ? ` Now: “${STOP_WORDS[now]}”.` : ''}
                  {e.context.projects.length ? ' Attachments from other TensorBank projects are shown to you as drift.' : ''}
                </p>
              ) : null}
              <div className="hall-actions">
                <Button size="sm" variant="ghost" onClick={() => onSelect({ type: 'edge', id: e.id })} aria-pressed={sel}>
                  Show on the graph
                </Button>
                {!ro ? (
                  <Button size="sm" variant="ghost" icon="x" onClick={() => edit((x) => void (x.edges = x.edges.filter((y) => y.id !== e.id)))}>
                    Remove this connection
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {!ro && doc.nodes.length >= 2 ? (
        <Button
          size="sm"
          icon="plus"
          onClick={() =>
            edit((x) => {
              const [a, b] = x.nodes;
              x.edges.push({ id: newId(x, 'edge'), from: a!.id, to: b!.id, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null });
            })
          }
        >
          Add a connection
        </Button>
      ) : null}

      <h3 className="plan-sub">Loops</h3>
      {doc.loops.length === 0 ? <p className="muted small">No loops. A loop is a writer and a different reviewer going back and forth until the work is right, within caps.</p> : null}
      {doc.loops.map((l) => (
        <LoopEditor key={l.id} doc={doc} names={names} l={l} ro={ro} edit={edit} roster={d.roster} />
      ))}
      {!ro && doc.nodes.filter((n) => n.who.kind !== 'owner').length >= 2 && doc.loops.length < 6 ? (
        <Button
          size="sm"
          icon="plus"
          onClick={() =>
            edit((x) => {
              const others = x.nodes.filter((n) => n.who.kind !== 'owner');
              x.loops.push({ id: newId(x, 'loop'), label: 'Draft and review', brief: '', members: [others[0]!.id, others[1]!.id], writer: others[0]!.id, reviewer: others[1]!.id, stop: 'reviewer_accepts', ...d.loop_defaults, wake: 'run_now', wake_at: null, step_down: true });
            })
          }
        >
          Add a loop
        </Button>
      ) : null}
    </div>
  );
}

/** The projects a connection may attach from: the field keeps what the owner types (QC-h3-16); the plan gets the list. */
function ProjectsInput({ value, onChange }: { value: string[]; onChange: (projects: string[]) => void }) {
  const [text, setText] = useState(value.join(', '));
  const parse = (s: string) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 20);
  // Changed elsewhere (Discard, a reload): shown as it is now, unless what is typed already says the same.
  useEffect(() => {
    if (JSON.stringify(parse(text)) !== JSON.stringify(value)) setText(value.join(', '));
  }, [value.join('\u0000')]);
  return (
    <label className="field">
      <span>TensorBank projects it may attach from (commas between; empty for any)</span>
      <input
        value={text}
        maxLength={600}
        onChange={(ev) => {
          // The text stays as typed (a comma, a space); the plan takes the list it means at once.
          setText(ev.target.value);
          onChange(parse(ev.target.value));
        }}
        onBlur={() => setText(parse(text).join(", "))}
      />
    </label>
  );
}

function NodePick({ doc, names, value, label, onChange }: { doc: PlanDoc; names: Record<string, string>; value: string; label: string; onChange: (v: string) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {doc.nodes.map((n) => (
          <option key={n.id} value={n.id}>
            {names[n.id]}
          </option>
        ))}
      </select>
    </label>
  );
}

function LoopEditor({ doc, names, l, ro, edit, roster }: { doc: PlanDoc; names: Record<string, string>; l: PlanLoop; ro: boolean; edit: (f: (x: PlanDoc) => void) => void; roster: RosterAgent[] }) {
  const set = (f: (y: PlanLoop) => void) => edit((x) => f(x.loops.find((y) => y.id === l.id)!));
  const agents = doc.nodes.filter((n) => n.who.kind !== 'owner');
  const vendorOf = (nid: string) => roster.find((r) => r.id === agentId(doc, nid))?.vendor ?? null;
  const same = l.writer === l.reviewer;
  const sameVendor = !same && !!vendorOf(l.writer) && vendorOf(l.writer) === vendorOf(l.reviewer);
  const pickRole = (which: 'writer' | 'reviewer', v: string) =>
    set((y) => {
      y[which] = v;
      y.members = [...new Set([y.writer, y.reviewer, ...y.members.filter((m) => m !== l[which])])];
    });
  return (
    <article className="plan-loop" aria-labelledby={`loop-${l.id}-h`} id={`plan-loop-${l.id}`}>
      <h4 id={`loop-${l.id}-h`}>↻ {l.label}</h4>
      <p className="plan-sentence">
        <strong>{names[l.writer]}</strong> writes and <strong>{names[l.reviewer]}</strong> reviews, until {STOP_WHEN[l.stop]}; at most {plural(l.round_cap, 'round')}, {l.minutes_cap} minutes a run and {plural(l.daily_cap, 'run')} a day.{' '}
        {l.wake === 'run_now' ? 'You start each run.' : l.wake === 'schedule' ? `It starts every day at ${l.wake_at ?? '…'}.` : `It starts when ${names[l.writer]} opens a new conversation with ${names[l.reviewer]}.`}
        {l.step_down ? ' After 2 failed runs in 5 it pauses and tells you.' : ''}
      </p>
      {same ? (
        <p className="field-error" role="alert">
          <Icon name="error" size={13} /> The reviewer must be a different agent from the writer: an agent never grades its own work.
        </p>
      ) : sameVendor ? (
        <p className="field-hint">Both run on {vendorOf(l.writer)}. A reviewer from another vendor catches more.</p>
      ) : null}
      {!ro ? (
        <details className="plan-change">
          <summary>Change this loop</summary>
        <div className="plan-fields">
          <label className="field">
            <span>Name</span>
            <input value={l.label} maxLength={60} onChange={(e) => set((y) => void (y.label = e.target.value))} />
          </label>
          <label className="field">
            <span>Writer</span>
            <select value={l.writer} onChange={(e) => pickRole('writer', e.target.value)}>
              {agents.map((n) => (
                <option key={n.id} value={n.id}>
                  {names[n.id]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Reviewer</span>
            <select value={l.reviewer} onChange={(e) => pickRole('reviewer', e.target.value)} aria-invalid={same || undefined}>
              {agents.map((n) => (
                <option key={n.id} value={n.id}>
                  {names[n.id]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>It ends when</span>
            <select
              value={l.stop}
              onChange={(e) =>
                set((y) => {
                  y.stop = e.target.value as PlanLoop['stop'];
                  if (y.stop === 'check_passes' && !y.check) y.check = { kind: 'answered' };
                })
              }
            >
              {(Object.keys(STOP_WHEN) as PlanLoop['stop'][]).map((s) => (
                <option key={s} value={s}>
                  {STOP_WHEN[s]}
                </option>
              ))}
            </select>
          </label>
          {l.stop === 'check_passes' ? (
            <label className="field">
              <span>Which check (your Square sees it for itself)</span>
              <select
                value={l.check?.kind === 'handoff_returned' ? `handoff:${l.check.node}` : 'answered'}
                onChange={(e) => set((y) => void (y.check = e.target.value === 'answered' ? { kind: 'answered' } : { kind: 'handoff_returned', node: e.target.value.slice('handoff:'.length) }))}
              >
                <option value="answered">The question that opened the run is answered</option>
                {l.members.map((m) => (
                  <option key={m} value={`handoff:${m}`}>
                    A hand-off to {names[m]} comes back
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="field">
            <span>Rounds at most (each takes a turn of each)</span>
            <input type="number" min={1} max={20} value={l.round_cap} onChange={(e) => set((y) => void (y.round_cap = Math.max(1, Math.min(20, Number(e.target.value) || 1))))} />
          </label>
          <label className="field">
            <span>Minutes a run at most</span>
            <input type="number" min={5} max={240} value={l.minutes_cap} onChange={(e) => set((y) => void (y.minutes_cap = Math.max(5, Math.min(240, Number(e.target.value) || 5))))} />
          </label>
          <label className="field">
            <span>Runs a day at most</span>
            <input type="number" min={1} max={24} value={l.daily_cap} onChange={(e) => set((y) => void (y.daily_cap = Math.max(1, Math.min(24, Number(e.target.value) || 1))))} />
          </label>
          <label className="field">
            <span>It starts</span>
            <select value={l.wake} onChange={(e) => set((y) => void ((y.wake = e.target.value as PlanLoop['wake']), (y.wake_at = y.wake === 'schedule' ? (y.wake_at ?? '09:00') : null)))}>
              <option value="run_now">When you run it</option>
              <option value="schedule">Every day at a time</option>
              <option value="event">When the writer opens a conversation with the reviewer</option>
            </select>
          </label>
          {l.wake === 'schedule' ? (
            <label className="field">
              <span>At (your time)</span>
              <input type="time" value={l.wake_at ?? '09:00'} onChange={(e) => set((y) => void (y.wake_at = e.target.value || '09:00'))} />
            </label>
          ) : null}
          <label className="field plan-wide">
            <span>The brief each run starts with (optional: the Hall writes one)</span>
            <textarea rows={2} maxLength={2000} value={l.brief} onChange={(e) => set((y) => void (y.brief = e.target.value))} />
          </label>
          <label className="plan-check plan-wide">
            <input type="checkbox" checked={l.step_down} onChange={(e) => set((y) => void (y.step_down = e.target.checked))} />
            <span>Pause it after 2 failed runs in 5, and tell me</span>
          </label>
          <div className="plan-wide">
            <Button size="sm" variant="ghost" icon="x" onClick={() => edit((x) => void (x.loops = x.loops.filter((y) => y.id !== l.id)))}>
              Remove this loop
            </Button>
          </div>
        </div>
        </details>
      ) : null}
    </article>
  );
}

// ---- The graph -----------------------------------------------------------------------------------------------------------

function CanvasBlock({ d, doc, setDoc, selected, onSelect }: ViewProps) {
  const names = namesOf(doc, d.roster);
  const ro = !setDoc;
  const explain = useMemo(() => explanation(doc, names, d.roster, selected), [doc, selected, d.roster]);
  return (
    <>
      <p className="small muted">Select someone or a connection to see what it means here. Arrows point the way the work goes.</p>
      <PlanCanvas
        doc={doc}
        names={names}
        edgeLabel={(id) => {
          const e = doc.edges.find((x) => x.id === id)!;
          return isOwner(doc, e.from) || isOwner(doc, e.to) ? 'never held' : (STOP_WORDS[e.autonomy] ?? '');
        }}
        selected={selected}
        onSelect={(s) => {
          onSelect(s);
          if (s) document.getElementById(`plan-${s.type}-${s.id}`)?.scrollIntoView({ block: 'nearest' });
        }}
        readOnly={ro}
        onMove={ro ? undefined : (nid, x, y) => setDoc!((p) => (p ? { ...p, nodes: p.nodes.map((n) => (n.id === nid ? { ...n, x, y } : n)) } : p))}
        onConnect={
          ro
            ? undefined
            : (from, to) =>
                setDoc!((p) => {
                  if (!p || p.edges.some((e) => e.from === from && e.to === to)) return p;
                  const x = clone(p);
                  const id = newId(x, 'edge');
                  x.edges.push({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null });
                  onSelect({ type: 'edge', id });
                  return x;
                })
        }
      />
      <div className="plan-explain" aria-live="polite">
        {explain}
      </div>
    </>
  );
}

function explanation(doc: PlanDoc, names: Record<string, string>, roster: RosterAgent[], s: Selection): ReactNode {
  if (!s) return <p className="small muted">Nothing selected.</p>;
  if (s.type === 'node') {
    const n = doc.nodes.find((x) => x.id === s.id);
    if (!n) return null;
    const conns = doc.edges.filter((e) => e.from === n.id || e.to === n.id).length;
    const loops = doc.loops.filter((l) => l.members.includes(n.id)).map((l) => l.label);
    const ladder = doc.ladders.some((l) => l.node === n.id);
    return (
      <p className="small">
        <strong>{names[n.id]}</strong>
        {n.who.kind === 'role' ? ' is a role: choose an agent for it in the sentences before the plan is applied.' : '.'} In {plural(conns, 'connection')}
        {loops.length ? ` and the loop${loops.length > 1 ? 's' : ''} ${loops.map((l) => `“${l}”`).join(', ')}` : ''}.
        {ladder ? ' It asks several at once on a trust ladder: it starts with one question open at a time, and you raise it after 5 verified runs in a row.' : ''}
      </p>
    );
  }
  const e = doc.edges.find((x) => x.id === s.id);
  if (!e) return null;
  const owner = isOwner(doc, e.from) || isOwner(doc, e.to);
  const cap = capOf(doc, roster, e);
  return (
    <p className="small">
      <strong>
        {names[e.from]} {verbOf(doc, e)} {names[e.to]}
      </strong>
      : {e.kind === 'consult' ? `a question; ${names[e.from]} ${isOwner(doc, e.from) ? 'keep' : 'keeps'} the outcome.` : `${names[e.to]} ${isOwner(doc, e.to) ? 'own' : 'owns'} the outcome.`}{' '}
      {owner
        ? 'Messages to and from you are never held.'
        : `What passes without you: “${STOP_WORDS[e.autonomy]}”. When it is checked by ${CHECKED_WORDS[e.checked_by].toLowerCase()}, it can go up to “${STOP_WORDS[cap]}”${cap < 4 ? '; more needs a reviewer or an automatic check' : ''}.`}
      {e.daily_cap ? ` At most ${plural(e.daily_cap, 'message')} a day.` : ''}
    </p>
  );
}

// ---- Apply, undo, retire ------------------------------------------------------------------------------------------------

function ChangeList({ changes }: { changes: { subject: string; before: string; after: string; widens: boolean; why?: string }[] }) {
  return (
    <ul className="plan-changes">
      {changes.map((c, i) => (
        <li key={i}>
          <div className="plan-change-subject">
            {c.subject}
            {c.widens ? (
              <Badge tone="warn" icon="key">
                Lets more through
              </Badge>
            ) : null}
          </div>
          <div className="plan-change-values small">
            <span>
              <span className="muted">Now:</span> {c.before}
            </span>
            <span aria-hidden="true">→</span>
            <span>
              <span className="muted">{c.why ? 'Undo would make it:' : 'After:'}</span> {c.after}
            </span>
          </div>
          {c.why ? <div className="small muted">{c.why}</div> : null}
        </li>
      ))}
    </ul>
  );
}

function ApplyCard({ d, id, dirty, onDone }: { d: PlanDetail; id: string; dirty: boolean; onDone: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [asking, setAsking] = useState(false);
  const p = d.preview;
  const latestApplied = d.plan.state === 'active' && d.plan.active_version === d.plan.version;
  if (latestApplied && !dirty) return null;
  const apply = () =>
    run(
      'apply',
      async () => {
        await api.post(`/hall/plans/${encodeURIComponent(id)}/apply`, { version: p!.version, digest: p!.digest });
        setAsking(false);
        onDone();
      },
      'Applied. Its agents were told their contract changed.',
    );
  return (
    <section className="card plan-apply" id="plan-apply" aria-labelledby="plan-apply-h">
      <h2 id="plan-apply-h">
        <Icon name="play" /> {d.plan.state === 'active' ? 'Apply these changes' : 'Apply this plan'}
      </h2>
      {dirty ? <p className="small"><strong>Save your changes first:</strong> what follows is the plan as last saved.</p> : null}
      {d.check.errors.length ? (
        <>
          <p>Before it can be applied:</p>
          <ul className="hall-facts">
            {d.check.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </>
      ) : d.preview_error ? (
        <p className="field-error" role="alert">
          <Icon name="error" size={13} /> {d.preview_error}
        </p>
      ) : p ? (
        <>
          <p>
            {p.changes.length === 0
              ? 'Applying it changes nothing in force now; it makes this plan the one your Square enforces.'
              : `Applying it changes ${plural(p.changes.length, 'setting')}, all at once. Nothing else changes.`}
            {p.widens ? ' Some let more through without you, so you’ll confirm it’s you first.' : ''}
          </p>
          {p.changes.length ? <ChangeList changes={p.changes} /> : null}
          {p.warnings.length ? (
            <ul className="hall-facts small">
              {p.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
          <div className="hall-actions">
            <Button variant="primary" icon="play" disabled={dirty} onClick={() => setAsking(true)}>
              Apply…
            </Button>
          </div>
          <Dialog
            open={asking}
            onClose={() => setAsking(false)}
            title={`Apply “${d.plan.name}”?`}
            footer={
              <>
                <Button variant="ghost" onClick={() => setAsking(false)}>
                  Not now
                </Button>
                <Button variant="primary" busy={busy === 'apply'} onClick={() => void apply()}>
                  Apply {p.changes.length ? plural(p.changes.length, 'change') : 'the plan'}
                </Button>
              </>
            }
          >
            <p>Exactly these changes are made, together. The settings as they are now are kept with the plan, so Undo can put them back.</p>
            <p className="small muted">Each agent in the plan is told its contract changed.</p>
          </Dialog>
        </>
      ) : (
        <Skeleton lines={2} />
      )}
    </section>
  );
}

function InForceCard({ d, id, onDone }: { d: PlanDetail; id: string; onDone: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [asking, setAsking] = useState<'undo' | 'retire' | null>(null);
  const u = d.undo;
  return (
    <section className="card" id="plan-in-force" aria-labelledby="plan-in-force-h">
      <h2 id="plan-in-force-h">
        <Icon name="undo" /> Undo or retire
      </h2>
      {u ? (
        <p>
          {u.restored.length ? `Undo puts back ${plural(u.restored.length, 'setting')} as they were before version ${u.version} was applied.` : 'Undo has nothing to put back.'}
          {u.left.length ? ` ${plural(u.left.length, 'setting')} changed since ${u.left.length === 1 ? 'is' : 'are'} left as ${u.left.length === 1 ? 'it is' : 'they are'}.` : ''}
        </p>
      ) : null}
      {u?.blocked ? (
        <p className="field-error" role="status">
          <Icon name="alert" size={13} /> {u.blocked}
        </p>
      ) : null}
      <p className="small muted">Retiring stops this plan’s caps, ladders and loops. How messages pass between its pairs stays as it is: those are your Square’s own settings.</p>
      <div className="hall-actions">
        <Button icon="undo" disabled={!!u?.blocked} onClick={() => setAsking('undo')}>
          Undo…
        </Button>
        <Button variant="ghost" icon="archive" onClick={() => setAsking('retire')}>
          Retire…
        </Button>
      </div>
      <Dialog
        open={asking === 'undo'}
        onClose={() => setAsking(null)}
        title="Undo this plan?"
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(null)}>
              Keep it
            </Button>
            <Button variant="primary" busy={busy === 'undo'} onClick={() => void run('undo', async () => (await api.post(`/hall/plans/${encodeURIComponent(id)}/undo`), setAsking(null), onDone()), 'Undone.')}>
              Undo
            </Button>
          </>
        }
      >
        {u?.restored.length ? <ChangeList changes={u.restored} /> : <p>Nothing to put back.</p>}
        {u?.left.length ? (
          <>
            <p>Left alone, because they changed since:</p>
            <ChangeList changes={u.left} />
          </>
        ) : null}
      </Dialog>
      <Dialog
        open={asking === 'retire'}
        onClose={() => setAsking(null)}
        title="Retire this plan?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(null)}>
              Keep it
            </Button>
            <Button variant="danger" busy={busy === 'retire'} onClick={() => void run('retire', async () => (await api.post(`/hall/plans/${encodeURIComponent(id)}/retire`), setAsking(null), onDone()), 'Retired.')}>
              Retire
            </Button>
          </>
        }
      >
        <p>Its daily caps, trust ladders and loops stop, and a loop run going now ends. How messages pass between its agents stays as it is.</p>
        <p className="small muted">Taking caps away lets more happen without you, so you may be asked to confirm it’s you.</p>
      </Dialog>
    </section>
  );
}

function DriftCard({ d }: { d: PlanDetail }) {
  return (
    <section className="card hall-sentences" id="plan-drift" aria-labelledby="plan-drift-h">
      <h2 id="plan-drift-h">
        <Icon name="radar" /> What happened, against the plan
      </h2>
      {d.drift.length === 0 ? (
        <p>What your agents did in the last 7 days matches this plan, and every setting it made is still as it left it.</p>
      ) : (
        <>
          <p>{plural(d.drift.length, 'difference')} between the plan and what happened (counted from your Square’s own record, numbers only):</p>
          <ul className="hall-facts">
            {d.drift.map((x, i) => (
              <li key={i}>{x.says}</li>
            ))}
          </ul>
        </>
      )}
      {d.drift_unread ? <p className="small muted">TensorBank couldn’t be read for every record a hand-off attached, so attachments from projects a connection doesn’t list may be missing here.</p> : null}
    </section>
  );
}

// ---- Loops and their run logs -------------------------------------------------------------------------------------------

/** One run, opened from Today or a link (QC-h3-15): its conversation, who took part as it began, its turns and its end. */
function RunCard({ id }: { id: string }) {
  const q = useApi<{ run: RunView & { loop_label: string | null; members: { id: string; name: string }[] } }>(`/hall/loop-runs/${encodeURIComponent(id)}`);
  return (
    <section className="card hall-sentences" id="plan-run" aria-labelledby="plan-run-h">
      <h2 id="plan-run-h">
        <Icon name="refresh" /> The run you opened
      </h2>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="this run" />
      ) : !q.data ? (
        <Skeleton lines={2} />
      ) : (
        <>
          <p>
            A run of {q.data.run.loop_label ? `the loop “${q.data.run.loop_label}”` : 'a loop no longer in the plan'}, started <Time value={iso(q.data.run.started_ms)} />
            {q.data.run.started_by === 'owner' ? ' by you' : q.data.run.started_by === 'schedule' ? ' on schedule' : ' by its writer'}.{' '}
            {q.data.run.writer ? `${q.data.run.writer.name} wrote and ${q.data.run.reviewer?.name ?? 'a reviewer'} reviewed.` : ''}{' '}
            {q.data.run.turns_allowed !== null ? `${q.data.run.turns_used ?? 0} of ${q.data.run.turns_allowed} turns used.` : ''}{' '}
            {q.data.run.ended_ms === null ? 'It is going now.' : `It ended because ${END_WORDS[q.data.run.end_reason ?? ''] ?? 'it ended'}.`}
          </p>
          <p className="small">
            <Link to={`/conversations?t=${encodeURIComponent(q.data.run.thread_id)}`}>Open its conversation</Link>
          </p>
        </>
      )}
    </section>
  );
}

function LoopsCard({ d, onDone }: { d: PlanDetail; onDone: () => void }) {
  return (
    <section className="card" id="plan-loops" aria-labelledby="plan-loops-h">
      <h2 id="plan-loops-h">
        <Icon name="refresh" /> Loops in force
      </h2>
      {d.loops.map((l) => (
        <LoopCard key={l.id} l={l} onDone={onDone} />
      ))}
    </section>
  );
}

function LoopCard({ l, onDone }: { l: LoopView; onDone: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [asking, setAsking] = useState(false);
  const [brief, setBrief] = useState('');
  const going = l.runs.find((r) => r.ended_ms === null);
  const [older, setOlder] = useState<{ runs: RunView[]; next: string | null; loaded: boolean }>({ runs: [], next: null, loaded: false });
  const post = (key: string, path: string, body: unknown, done: string) => run(key, async () => (await api.post(path, body), onDone()), done);
  const lid = encodeURIComponent(l.id);
  return (
    <article className="plan-loop" aria-labelledby={`loop-run-${l.id}-h`}>
      <h3 id={`loop-run-${l.id}-h`}>
        ↻ {l.label} {l.state === 'paused' ? <Badge tone="warn">Paused</Badge> : null}
      </h3>
      <p>
        {l.writer.name} writes, {l.reviewer.name} reviews, until {STOP_WHEN[l.stop]}. At most {plural(l.round_cap, 'round')} and {l.minutes_cap} minutes a run; {l.runs_today} of {l.daily_cap} runs used today.{' '}
        {l.wake === 'run_now' ? 'You start each run.' : l.wake === 'schedule' ? <>It starts every day at {l.wake_at}{l.next_ms ? <> (next <Time value={iso(l.next_ms)} />)</> : null}.</> : `It starts when ${l.writer.name} opens a new conversation with ${l.reviewer.name}.`}
      </p>
      <div className="hall-actions">
        <Button variant="primary" icon="play" disabled={l.state !== 'active' || !!going || l.runs_today >= l.daily_cap} onClick={() => setAsking(true)}>
          Run now…
        </Button>
        {l.state === 'active' ? (
          <Button icon="pause" busy={busy === 'pause'} onClick={() => void post('pause', `/hall/loops/${lid}/state`, { state: 'paused' }, 'Paused: no new runs start.')}>
            Pause
          </Button>
        ) : (
          <Button icon="play" busy={busy === 'resume'} onClick={() => void post('resume', `/hall/loops/${lid}/state`, { state: 'active' }, 'Resumed.')}>
            Resume
          </Button>
        )}
      </div>
      <h4 className="plan-sub">Run log</h4>
      {l.runs.length === 0 ? (
        <p className="small muted">No runs yet. Every run is listed here: its conversation, its turns, when and why it ended.</p>
      ) : (
        <>
          <ol className="plan-runs">
            {[...l.runs, ...older.runs.filter((r) => !l.runs.some((x) => x.id === r.id))].map((r) => (
              <RunItem key={r.id} r={r} busy={busy} post={post} />
            ))}
          </ol>
          {/* Every run can be opened, however many there are (QC-h3-15). */}
          {(older.loaded ? older.next : l.runs_next) ? (
            <Button
              size="sm"
              variant="ghost"
              busy={busy === 'older'}
              onClick={() =>
                void run('older', async () => {
                  const page = await api.get<{ runs: RunView[]; next: string | null }>(`/hall/loops/${lid}/runs?before=${encodeURIComponent((older.loaded ? older.next : l.runs_next)!)}`);
                  setOlder((o) => ({ runs: [...o.runs, ...page.runs], next: page.next, loaded: true }));
                })
              }
            >
              Show older runs
            </Button>
          ) : null}
        </>
      )}
      <Dialog
        open={asking}
        onClose={() => setAsking(false)}
        title={`Run “${l.label}” now?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(false)}>
              Not now
            </Button>
            <Button variant="primary" busy={busy === 'run'} onClick={() => void post('run', `/hall/loops/${lid}/run`, brief.trim() ? { text: brief } : {}, 'Started: it is in Conversations.').then(() => setAsking(false))}>
              Start the run
            </Button>
          </>
        }
      >
        <p>
          A conversation opens with a message from you to {l.writer.name}. The run has {plural(l.round_cap * l.members.length, 'turn')} and {l.minutes_cap} minutes; at either cap your Square stops it and tells you on Today.
        </p>
        <label className="field">
          <span>Your brief for this run (optional: the loop’s own is used)</span>
          <textarea rows={3} maxLength={4000} value={brief} onChange={(e) => setBrief(e.target.value)} />
        </label>
      </Dialog>
    </article>
  );
}

function RunItem({ r, busy, post }: { r: RunView; busy: string | null; post: (key: string, path: string, body: unknown, done: string) => Promise<unknown> }) {
  const rid = encodeURIComponent(r.id);
  return (
    <li className="plan-run">
      <div>
        <Link to={`/conversations?t=${encodeURIComponent(r.thread_id)}`}>{r.title ?? 'Its conversation'}</Link>
        <span className="small muted">
          {' '}
          · started <Time value={iso(r.started_ms)} /> {r.started_by === 'owner' ? 'by you' : r.started_by === 'schedule' ? 'on schedule' : 'by the writer'}
          {r.turns_allowed !== null ? ` · ${r.turns_used ?? 0} of ${r.turns_allowed} turns` : ''}
        </span>
      </div>
      <div className="small">
        {r.ended_ms === null ? (
          <>
            Going now.{' '}
            <Button size="sm" busy={busy === `done:${r.id}`} onClick={() => void post(`done:${r.id}`, `/hall/loop-runs/${rid}/end`, { how: 'done' }, 'Marked done.')}>
              Mark done
            </Button>{' '}
            <Button size="sm" variant="ghost" busy={busy === `stop:${r.id}`} onClick={() => void post(`stop:${r.id}`, `/hall/loop-runs/${rid}/end`, { how: 'stop' }, 'Stopped.')}>
              Stop it
            </Button>
          </>
        ) : (
          <>
            Ended because {END_WORDS[r.end_reason ?? ''] ?? 'it ended'}.{' '}
            {r.verdict === 'good' ? <Badge tone="ok">Good</Badge> : r.verdict === 'failed' ? <Badge tone="err">Not good</Badge> : null}{' '}
            {r.verdict !== 'good' ? (
              <Button size="sm" variant="ghost" busy={busy === `good:${r.id}`} onClick={() => void post(`good:${r.id}`, `/hall/loop-runs/${rid}/verdict`, { verdict: 'good' }, 'Marked good.')}>
                Mark it good
              </Button>
            ) : null}
            {r.verdict !== 'failed' ? (
              <Button size="sm" variant="ghost" busy={busy === `bad:${r.id}`} onClick={() => void post(`bad:${r.id}`, `/hall/loop-runs/${rid}/verdict`, { verdict: 'failed' }, 'Marked not good.')}>
                Mark it not good
              </Button>
            ) : null}
          </>
        )}
      </div>
    </li>
  );
}

// ---- Trust ladders ---------------------------------------------------------------------------------------------------------

function LaddersCard({ d, onDone }: { d: PlanDetail; onDone: () => void }) {
  return (
    <section className="card" id="plan-ladders" aria-labelledby="plan-ladders-h">
      <h2 id="plan-ladders-h">
        <Icon name="layers" /> Trust ladders
      </h2>
      <p className="small muted">
        An agent that asks several others at once earns it: rung 1 allows one question open at a time, rung 2 three, rung 3 ten. After 5 verified runs in a row the Hall offers the next rung; only you raise it. After 2 failures in 5 it steps down.
      </p>
      {d.ladders.map((l) => (
        <LadderCard key={l.agent.id} l={l} onDone={onDone} />
      ))}
    </section>
  );
}

function LadderCard({ l, onDone }: { l: LadderData; onDone: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const aid = encodeURIComponent(l.agent.id);
  const post = (key: string, path: string, body: unknown, done: string) => run(key, async () => (await api.post(path, body), onDone()), done);
  return (
    <article className="plan-ladder" aria-labelledby={`ladder-${l.agent.id}-h`}>
      <h3 id={`ladder-${l.agent.id}-h`}>{l.agent.name}</h3>
      <p>
        On rung {l.rung} of 3: {l.open_limit === 1 ? 'one question' : `${l.open_limit} questions`} open at a time with other agents. {plural(l.in_a_row, 'verified run')} in a row at this rung
        {l.offer ? `: the Hall offers rung ${l.offer.to} (${l.offer.open_limit} at once).` : l.waiting_for ? `; it needs ${l.waiting_for} before the next rung is offered.` : '.'}
      </p>
      <div className="hall-actions">
        {l.offer ? (
          <Button variant="primary" icon="check" busy={busy === 'raise'} onClick={() => void post('raise', `/hall/ladders/${aid}/raise`, {}, `Raised to rung ${l.offer!.to}.`)}>
            Raise to rung {l.offer.to}
          </Button>
        ) : null}
        {l.rung > 1 ? (
          <Button variant="ghost" busy={busy === 'lower'} onClick={() => void post('lower', `/hall/ladders/${aid}/lower`, {}, 'Lowered.')}>
            Lower to rung {l.rung - 1}
          </Button>
        ) : null}
      </div>
      <LadderRuns aid={aid} any={l.runs.length > 0} />
      <h4 className="plan-sub">Its recent conversations where it asked others</h4>
      {l.threads.length === 0 ? (
        <p className="small muted">None yet. Each one it opens shows here for you to mark good or not.</p>
      ) : (
        <ul className="plan-runs">
          {l.threads.map((t) => (
            <li key={t.thread_id} className="plan-run">
              <div>
                <Link to={`/conversations?t=${encodeURIComponent(t.thread_id)}`}>{t.title}</Link>
                <span className="small muted">
                  {' '}
                  · {plural(t.asked, 'question')} · <Time value={iso(t.last_at)} />
                </span>
              </div>
              <div className="small">
                {t.verified === true ? <Badge tone="ok">Good</Badge> : t.verified === false ? <Badge tone="err">Not good</Badge> : <span className="muted">Not marked.</span>}{' '}
                {t.verified !== true ? (
                  <Button size="sm" variant="ghost" busy={busy === `g:${t.thread_id}`} onClick={() => void post(`g:${t.thread_id}`, `/hall/ladders/${aid}/marks`, { thread_id: t.thread_id, verified: true }, 'Marked good.')}>
                    Good
                  </Button>
                ) : null}
                {t.verified !== false ? (
                  <Button size="sm" variant="ghost" busy={busy === `b:${t.thread_id}`} onClick={() => void post(`b:${t.thread_id}`, `/hall/ladders/${aid}/marks`, { thread_id: t.thread_id, verified: false }, 'Marked not good.')}>
                    Not good
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

type LadderRun = { ref: string; verified: boolean; source: string; at: number };
const LADDER_SOURCE: Record<string, string> = { owner: 'marked by you', loop: 'a loop run', bench: 'a test run' };

/** Every run the ladder counts at its rung, a page at a time (QC-ab4-18: the streak can be traced in full). */
function LadderRuns({ aid, any }: { aid: string; any: boolean }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [shown, setShown] = useState<{ runs: LadderRun[]; next: string | null } | null>(null);
  const load = (before: string | null) =>
    void run('ladder-runs', async () => {
      const page = await api.get<{ runs: LadderRun[]; next: string | null }>(`/hall/ladders/${aid}/runs${before ? `?before=${encodeURIComponent(before)}` : ''}`);
      setShown((s) => ({ runs: [...(before && s ? s.runs : []), ...page.runs], next: page.next }));
    });
  if (!shown) {
    return any ? (
      <Button size="sm" variant="ghost" busy={busy === 'ladder-runs'} onClick={() => load(null)}>
        Show the runs counted at this rung
      </Button>
    ) : null;
  }
  return (
    <>
      <h4 className="plan-sub">Runs counted at this rung, newest first</h4>
      {shown.runs.length === 0 ? (
        <p className="small muted">None at this rung yet.</p>
      ) : (
        <ol className="plan-runs">
          {shown.runs.map((r, i) => (
            <li key={`${r.ref}:${r.at}:${i}`} className="plan-run small">
              {r.verified ? <Badge tone="ok">Verified</Badge> : <Badge tone="err">Not verified</Badge>} {LADDER_SOURCE[r.source] ?? r.source} · <Time value={iso(r.at)} />
              {r.ref.startsWith('thr_') ? (
                <>
                  {' '}
                  · <Link to={`/conversations?t=${encodeURIComponent(r.ref)}`}>its conversation</Link>
                </>
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {shown.next ? (
        <Button size="sm" variant="ghost" busy={busy === 'ladder-runs'} onClick={() => load(shown.next)}>
          Show older runs
        </Button>
      ) : null}
    </>
  );
}

// ---- Versions -----------------------------------------------------------------------------------------------------------

function VersionsCard({ d, id }: { d: PlanDetail; id: string }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const neverApplied = d.versions.every((v) => v.applied_ms === null);
  return (
    <section className="card" id="plan-versions" aria-labelledby="plan-versions-h">
      <h2 id="plan-versions-h">
        <Icon name="history" /> Versions
      </h2>
      <ul className="hall-facts small">
        {d.versions.map((v) => (
          <li key={v.version}>
            Version {v.version}: saved <Time value={iso(v.saved_ms)} />
            {v.applied_ms ? (
              <>
                , applied <Time value={iso(v.applied_ms)} />
              </>
            ) : null}
            {v.undone_ms ? (
              <>
                , undone <Time value={iso(v.undone_ms)} />
              </>
            ) : null}
            {d.plan.active_version === v.version ? ' (in force)' : ''}.
          </li>
        ))}
      </ul>
      {neverApplied && d.plan.state === 'draft' ? (
        <div className="hall-actions">
          <Button variant="ghost" icon="x" busy={busy === 'delete'} onClick={() => void run('delete', async () => (await api.del(`/hall/plans/${encodeURIComponent(id)}`), navigate('/hall/plans')), 'Draft deleted.')}>
            Delete this draft
          </Button>
        </div>
      ) : null}
      {d.plan.state === 'retired' ? <p className="small muted">Retired plans are kept for their record.</p> : null}
    </section>
  );
}

