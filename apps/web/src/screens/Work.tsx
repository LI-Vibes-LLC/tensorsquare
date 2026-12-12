import { AddToBench } from '../hall/AddToBench';
import { useEffect, useState } from 'react';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { useRoster } from '../roster';
import { Crumbs, Views, WORK_VIEWS } from '../components/Wayfinding';

// Work (v0.2.1 work layer): items with a goal and acceptance criteria, an assignee and an independent reviewer. You
// see every result and review as written, accept a result once it has passed review against the current criteria,
// decide on proposed edits, take over a Workbench session, and export it all.

type State = 'draft' | 'ready' | 'working' | 'submitted' | 'under_review' | 'changes_requested' | 'accepted' | 'canceled';
interface Version {
  id: string;
  artifact_id: string;
  seq: number;
  media_type: string;
  sha256: string;
  size: number;
  author_id: string;
  proposed: number;
  note: string | null;
  created_at: string;
}
interface Finding {
  criterion_id: string;
  status: 'passed' | 'failed' | 'not_checked' | 'unavailable';
  evidence_refs: string[];
  explanation: string;
}
interface WorkView {
  id: string;
  title: string;
  goal: string;
  criteria: { id: string; text: string }[];
  criteria_rev: number;
  state: State;
  rev: number;
  assignee_id: string | null;
  reviewer_id: string | null;
  assignee_name: string | null;
  reviewer_name: string | null;
  created_by_name: string | null;
  accepted_result_id: string | null;
  accepted_note: string | null;
  updated_at: string;
  artifacts: { id: string; name: string; versions: Version[] }[];
  criteria_history: Record<string, { id: string; text: string }[]>;
  results: { id: string; seq: number; author_id: string; criteria_rev: number; artifacts: { artifact_id: string; version_id: string; sha256: string }[]; summary: string; limitations: string[]; created_at: string }[];
  reviews: { id: string; result_id: string; reviewer_id: string; criteria_rev: number; findings: Finding[]; limitations: string[]; verdict: string; superseded_at: string | null; created_at: string }[];
}
interface ProposalView {
  id: string;
  target_kind: 'message' | 'artifact';
  target_id: string;
  author_name: string;
  state: string;
  note: string | null;
  base_text: string | null;
  proposed_text: string | null;
  created_at: string;
}
interface SessionView {
  id: string;
  mode: string;
  renderer: string;
  controller_id: string | null;
  controller_name: string | null;
  fencing: number;
  state: string;
  created_at: string;
}

const STATE_TONE: Record<State, 'neutral' | 'info' | 'warn' | 'ok' | 'err' | 'accent'> = {
  draft: 'neutral',
  ready: 'info',
  working: 'accent',
  submitted: 'info',
  under_review: 'warn',
  changes_requested: 'err',
  accepted: 'ok',
  canceled: 'neutral',
};
const STATE_LABEL: Record<State, string> = { draft: 'draft', ready: 'ready', working: 'working', submitted: 'submitted', under_review: 'in review', changes_requested: 'changes requested', accepted: 'accepted', canceled: 'canceled' };
const FINDING_TONE = { passed: 'ok', failed: 'err', not_checked: 'neutral', unavailable: 'warn' } as const;

export function Work() {
  const loc = useLocation();
  const id = loc.path.startsWith('/work/') ? loc.path.slice('/work/'.length) : null;
  const q = useApi<{ work: WorkView[]; next_before: string | null }>('/work', { pollMs: 10_000 });
  // Older pages, on request (QC19-21); the first page keeps refreshing.
  const [older, setOlder] = useState<{ work: WorkView[]; next: string | null } | null>(null);
  const pending = useApi<{ proposals: ProposalView[]; next_before: string | null }>('/proposals?state=pending&kind=message', { pollMs: 15_000 });
  // Older pending message proposals, on request (QC21-11).
  const [olderProps, setOlderProps] = useState<{ proposals: ProposalView[]; next: string | null } | null>(null);
  // Once older pages are loaded, every refresh of the first page joins the loaded set (QC21-10).
  useEffect(() => {
    if (q.data && older) setOlder((o) => (o ? { ...o, work: Object.values({ ...Object.fromEntries(o.work.map((x) => [x.id, x])), ...Object.fromEntries(q.data!.work.map((x) => [x.id, x])) }) } : o));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data]);
  // The same for pending message proposals (QC22-17): each refreshed first page joins the loaded set by id, and one
  // within the first page's span that it no longer lists was decided meanwhile, so it goes.
  useEffect(() => {
    const fresh = pending.data?.proposals;
    if (!fresh || !olderProps) return;
    // The page's boundary is its last row in the server's order, (created_at, id) newest first (QC23-12): a row after
    // it, ties on created_at included, is simply on a later page.
    const after = (a: ProposalView, b: ProposalView) => a.created_at < b.created_at || (a.created_at === b.created_at && a.id < b.id);
    const boundary = fresh.length ? fresh.reduce((m, x) => (after(x, m) ? x : m), fresh[0]!) : null;
    setOlderProps((o) => {
      if (!o) return o;
      const kept = o.proposals.filter((x) => fresh.some((y) => y.id === x.id) || (boundary !== null && after(x, boundary)));
      const byId = Object.fromEntries([...kept, ...fresh].map((x) => [x.id, x]));
      return { ...o, proposals: Object.values(byId) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.data]);
  if (id) return <WorkDetail key={id} id={id} />;
  const next = older ? older.next : (q.data?.next_before ?? null);
  const loadOlder = async () => {
    if (!next) return;
    const out = await api.get<{ work: WorkView[]; next_before: string | null }>(`/work?before=${encodeURIComponent(next)}`);
    // The first page as it is now joins the loaded set too, so nothing it drops falls between pages.
    setOlder({ work: [...(older?.work ?? []), ...(q.data?.work ?? []), ...out.work], next: out.next_before });
  };
  // Once older pages are loaded, items pushed off the refreshing first page stay listed (QC20-18).
  const shown = q.data
    ? Object.values({ ...Object.fromEntries((older?.work ?? []).map((x) => [x.id, x])), ...Object.fromEntries(q.data.work.map((x) => [x.id, x])) }).sort((a, b) => (a.updated_at === b.updated_at ? (a.id < b.id ? 1 : -1) : a.updated_at < b.updated_at ? 1 : -1))
    : [];
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  const messageProposals = Object.values({ ...Object.fromEntries((olderProps?.proposals ?? []).map((x) => [x.id, x])), ...Object.fromEntries((pending.data?.proposals ?? []).map((x) => [x.id, x])) }).sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1));
  const nextProps = olderProps ? olderProps.next : (pending.data?.next_before ?? null);
  const loadOlderProps = async () => {
    if (!nextProps) return;
    const out = await api.get<{ proposals: ProposalView[]; next_before: string | null }>(`/proposals?state=pending&kind=message&before=${encodeURIComponent(nextProps)}`);
    // The first page as it is now joins the loaded set too, so nothing it drops falls between pages.
    const byId = Object.fromEntries([...(olderProps?.proposals ?? []), ...(pending.data?.proposals ?? []), ...out.proposals].map((x) => [x.id, x]));
    setOlderProps({ proposals: Object.values(byId), next: out.next_before });
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Work</h1>
          <p className="muted">
            Work for your agents, with criteria fixed up front, an independent review, and your acceptance.
          </p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => navigate(withQuery(loc, { new: '1' }))}>
          New work item
        </Button>
      </div>
      <Views label="Work" views={WORK_VIEWS} current="/work" />
      {messageProposals.length ? (
        <section className="card" id="proposals" style={{ marginBottom: 16 }}>
          <div className="card-head">
            <h2>Proposed edits to messages</h2>
          </div>
          {messageProposals.map((p) => (
            <ProposalCard key={p.id} p={p} onDone={() => (setOlderProps(null), pending.reload())} />
          ))}
          {nextProps ? (
            <Button size="sm" variant="ghost" onClick={() => void loadOlderProps()}>
              Older proposals
            </Button>
          ) : null}
        </section>
      ) : null}
      {!q.data ? (
        <Skeleton lines={5} />
      ) : q.data.work.length === 0 ? (
        <Empty icon="briefcase" title="No work yet">
          Give an agent something to do, with the criteria its result is reviewed against.
        </Empty>
      ) : (
        <div className="roster">
          {shown.map((w) => (
            <Link key={w.id} to={`/work/${w.id}`} className="card agent-card" style={{ color: 'inherit', textDecoration: 'none' }}>
              <div className="agent-name">
                <Icon name="briefcase" />
                {w.title}
                <span className="grow" />
                <Badge tone={STATE_TONE[w.state]}>{STATE_LABEL[w.state]}</Badge>
              </div>
              <div className="agent-desc">{w.goal.slice(0, 160)}</div>
              <div className="agent-foot">
                {w.assignee_name ?? 'nobody yet'} → reviewed by {w.reviewer_name ?? 'nobody yet'}
                <span className="grow" />
                <Time value={w.updated_at} />
              </div>
            </Link>
          ))}
          {next ? (
            <Button variant="ghost" onClick={() => void loadOlder()}>
              Older work items
            </Button>
          ) : null}
        </div>
      )}
      <NewWork open={loc.query.get('new') === '1'} onClose={() => navigate(withQuery(loc, { new: null }), { replace: true })} onMade={(wid) => (q.reload(), navigate(`/work/${wid}`))} />
    </div>
  );
}

function AgentPick({ value, onChange, label, exclude }: { value: string; onChange: (v: string) => void; label: string; exclude?: string }) {
  const { list } = useRoster();
  const agents = list.filter((p) => p.kind === 'agent' && p.status === 'active' && p.id !== exclude);
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Nobody yet</option>
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function NewWork({ open, onClose, onMade }: { open: boolean; onClose: () => void; onMade: (id: string) => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [criteria, setCriteria] = useState('');
  const [assignee, setAssignee] = useState('');
  const [reviewer, setReviewer] = useState('');
  const lines = criteria.split('\n').map((s) => s.trim()).filter(Boolean);
  const make = () =>
    void run('make', async () => {
      const out = await api.post<{ work: { id: string } }>('/work', { title: title.trim(), goal: goal.trim(), criteria: lines, assignee_id: assignee || null, reviewer_id: reviewer || null });
      setTitle('');
      setGoal('');
      setCriteria('');
      onMade(out.work.id);
    });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New work item"
      wide
      footer={
        <Button variant="primary" icon="plus" disabled={!title.trim() || !goal.trim() || lines.length === 0 || (!!assignee && assignee === reviewer)} busy={busy === 'make'} onClick={make}>
          Create
        </Button>
      }
    >
      <label className="field">
        <span>Title</span>
        <input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} autoFocus />
      </label>
      <label className="field">
        <span>Goal</span>
        <textarea rows={3} maxLength={5000} value={goal} onChange={(e) => setGoal(e.target.value)} />
      </label>
      <label className="field">
        <span>Acceptance criteria (one per line): what the review checks</span>
        <textarea rows={4} value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={'Totals reconcile with the source\nEvery claim has a link'} />
      </label>
      <div style={{ display: 'flex', gap: 12 }}>
        <AgentPick label="Who does it" value={assignee} onChange={setAssignee} />
        <AgentPick label="Who reviews it (someone else)" value={reviewer} onChange={setReviewer} exclude={assignee} />
      </div>
    </Dialog>
  );
}

function ProposalCard({ p, onDone }: { p: ProposalView; onDone: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const decide = (accept: boolean) => void run(accept ? 'yes' : 'no', async () => (await api.post(`/proposals/${p.id}/decide`, { accept }), onDone()), accept ? 'Accepted: a new version.' : 'Rejected (kept).');
  return (
    <div className="card" style={{ marginBottom: 8 }}>
      <p className="small">
        <strong>{p.author_name}</strong> proposes an edit <Time value={p.created_at} />
        {p.note ? <span className="untrusted"> “{p.note}”</span> : null}
      </p>
      <div className="grid-2">
        <div>
          <span className="small muted">Now</span>
          <pre className="preview-pre">{p.base_text ?? '(not text)'}</pre>
        </div>
        <div>
          <span className="small muted">Proposed</span>
          <pre className="preview-pre untrusted">{p.proposed_text ?? '(not text)'}</pre>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button size="sm" variant="primary" icon="check" busy={busy === 'yes'} onClick={() => decide(true)}>
          Accept
        </Button>
        <Button size="sm" variant="ghost" icon="x" busy={busy === 'no'} onClick={() => decide(false)}>
          Reject
        </Button>
      </div>
    </div>
  );
}

function WorkDetail({ id }: { id: string }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ work: WorkView; sessions: SessionView[]; proposals: ProposalView[] }>(`/work/${id}`, { pollMs: 8000 });
  // The draft and the revision it was made from (QC19-17): saved against that one, so a newer change elsewhere refuses it.
  const [editing, setEditing] = useState<{ text: string; rev: number } | null>(null);
  const [withoutReview, setWithoutReview] = useState<{ result: string; reason: string } | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  // Assignment changes, made from the revision shown when editing began (QC20-20, as QC19-17).
  const [people, setPeople] = useState<{ assignee: string; reviewer: string; rev: number } | null>(null);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={8} />;
  const { work: w, sessions, proposals } = q.data;
  const verName = (vid: string) => {
    for (const a of w.artifacts) for (const v of a.versions) if (v.id === vid) return `${a.name} v${v.seq}`;
    return vid;
  };
  const accept = (resultId: string, reason?: string) =>
    void run('accept', async () => (await api.post(`/work/${w.id}/accept`, { result_id: resultId, expected_rev: w.rev, ...(reason ? { without_review: reason } : {}) }), setWithoutReview(null), q.reload()), 'Accepted.');
  const saveCriteria = () => void run('criteria', async () => (await api.patch(`/work/${w.id}`, { expected_rev: editing!.rev, criteria: editing!.text.split('\n').map((s) => s.trim()).filter(Boolean) }), setEditing(null), q.reload()), 'New criteria: earlier reviews no longer count.');
  const open = w.state !== 'accepted' && w.state !== 'canceled';
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <Crumbs trail={[{ to: '/work', label: 'Work' }]} here={{ to: `/work/${w.id}`, label: 'This work item' }} />
          {/* Its title alone is the heading; where it stands is beside it. */}
          <div className="h-row">
            <h1>{w.title}</h1>
            <Badge tone={STATE_TONE[w.state]}>{STATE_LABEL[w.state]}</Badge>
          </div>
          <p className="muted">
            {w.assignee_name ?? 'Nobody'} does it; {w.reviewer_name ?? 'nobody'} reviews it. Created by {w.created_by_name}. <AddToBench kind="work" id={w.id} />{' '}
            {open ? (
              <Button size="sm" variant="ghost" icon="edit" onClick={() => setPeople({ assignee: w.assignee_id ?? '', reviewer: w.reviewer_id ?? '', rev: w.rev })}>
                Change who
              </Button>
            ) : null}
          </p>
          {people ? (
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end' }}>
              <AgentPick label="Who does it" value={people.assignee} onChange={(v) => setPeople({ ...people, assignee: v })} />
              <AgentPick label="Who reviews it" value={people.reviewer} onChange={(v) => setPeople({ ...people, reviewer: v })} exclude={people.assignee} />
              <Button
                size="sm"
                variant="primary"
                disabled={!!people.assignee && people.assignee === people.reviewer}
                busy={busy === 'people'}
                onClick={() => void run('people', async () => (await api.patch(`/work/${w.id}`, { expected_rev: people.rev, assignee_id: people.assignee || null, reviewer_id: people.reviewer || null }), setPeople(null), q.reload()), 'Saved.')}
              >
                Save
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPeople(null)}>
                Cancel
              </Button>
            </div>
          ) : null}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <a className="btn btn-secondary btn-md" href={`/api/v1/work/${w.id}/export`}>
            <Icon name="download" size={15} /> Export
          </a>
          {open ? (
            <Button variant="ghost" icon="x" busy={busy === 'cancel'} onClick={() => void run('cancel', async () => (await api.post(`/work/${w.id}/cancel`, { expected_rev: w.rev }), q.reload()), 'Canceled.')}>
              Cancel
            </Button>
          ) : (
            <Button icon="undo" busy={busy === 'reopen'} onClick={() => void run('reopen', async () => (await api.post(`/work/${w.id}/reopen`, { expected_rev: w.rev }), q.reload()), 'Reopened.')}>
              Reopen
            </Button>
          )}
        </div>
      </div>
      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <h2>Goal and criteria</h2>
            <span className="muted small">revision {w.criteria_rev}</span>
          </div>
          <p>{w.goal}</p>
          {editing !== null ? (
            <>
              <textarea rows={5} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
              {editing.rev !== w.rev ? <p className="callout tone-warn small">This work item changed since you started editing: saving will be refused. Cancel and start again.</p> : null}
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <Button size="sm" variant="primary" busy={busy === 'criteria'} onClick={saveCriteria}>
                  Save as a new revision
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
              </div>
              <p className="muted small">Reviews against the current criteria stop counting; results go back for review.</p>
            </>
          ) : (
            <>
              <ol>
                {w.criteria.map((c) => (
                  <li key={c.id}>{c.text}</li>
                ))}
              </ol>
              {open ? (
                <Button size="sm" icon="edit" onClick={() => setEditing({ text: w.criteria.map((c) => c.text).join('\n'), rev: w.rev })}>
                  Change criteria
                </Button>
              ) : null}
            </>
          )}
          {w.accepted_note ? <p className="callout tone-warn small">{w.accepted_note}</p> : null}
        </section>
        <section className="card">
          <div className="card-head">
            <h2>Artifacts</h2>
          </div>
          {w.artifacts.length === 0 ? <p className="muted small">None yet.</p> : null}
          {w.artifacts.map((a) => (
            <div key={a.id} style={{ marginBottom: 8 }}>
              <strong>{a.name}</strong>
              <ul className="plain-list small">
                {a.versions.map((v) => (
                  <li key={v.id}>
                    <button type="button" className="icon-btn" onClick={() => setViewing(v.id)} aria-label="View">
                      <Icon name="eye" size={13} />
                    </button>{' '}
                    v{v.seq} {v.proposed ? <Badge tone="info">proposed</Badge> : null} · {v.media_type} · {Math.ceil(v.size / 1024)} KB · <code>{v.sha256.slice(0, 12)}</code> · <Time value={v.created_at} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      </div>
      {proposals.filter((p) => p.state === 'pending').map((p) => (
        <ProposalCard key={p.id} p={p} onDone={q.reload} />
      ))}
      <section className="card" style={{ marginTop: 16 }}>
        <div className="card-head">
          <h2>Results and reviews</h2>
        </div>
        {w.results.length === 0 ? <p className="muted small">No result yet.</p> : null}
        {[...w.results].reverse().map((r) => {
          const reviews = w.reviews.filter((x) => x.result_id === r.id);
          const current = reviews.filter((x) => !x.superseded_at && x.criteria_rev === w.criteria_rev);
          const passed = current.some((x) => x.verdict === 'passed') && !current.some((x) => x.verdict === 'changes_requested');
          return (
            <div key={r.id} className="card" style={{ marginBottom: 12 }}>
              <div className="card-head">
                <div className="h-row">
                  <h3>Result {r.seq}</h3>
                  {w.accepted_result_id === r.id ? <Badge tone="ok">accepted</Badge> : null} {r.criteria_rev !== w.criteria_rev ? <Badge tone="neutral">for criteria rev {r.criteria_rev}</Badge> : null}
                </div>
                <Time value={r.created_at} />
              </div>
              <p className="untrusted">{r.summary}</p>
              <p className="small">Artifacts: {r.artifacts.map((a) => verName(a.version_id)).join(', ') || 'none'}</p>
              {r.limitations.length ? <p className="small muted">Limitations: {r.limitations.join('; ')}</p> : null}
              {reviews.map((rv) => (
                <div key={rv.id} style={{ borderTop: '1px solid var(--line)', paddingTop: 8, marginTop: 8 }}>
                  <p className="small">
                    Review <Badge tone={rv.verdict === 'passed' ? 'ok' : rv.verdict === 'changes_requested' ? 'err' : 'warn'}>{rv.verdict.replace('_', ' ')}</Badge> {rv.superseded_at ? <Badge tone="neutral">superseded</Badge> : null} · <Time value={rv.created_at} />
                  </p>
                  <table className="table small">
                    <tbody>
                      {rv.findings.map((f) => (
                        <tr key={f.criterion_id}>
                          <td>{w.criteria_history[String(rv.criteria_rev)] ? (w.criteria_history[String(rv.criteria_rev)]!.find((c) => c.id === f.criterion_id)?.text ?? f.criterion_id) : <span className="muted">{f.criterion_id} (criteria of revision {rv.criteria_rev} not kept)</span>}</td>
                          <td>
                            <Badge tone={FINDING_TONE[f.status]}>{f.status.replace('_', ' ')}</Badge>
                          </td>
                          <td className="untrusted">{f.explanation}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
              {open && r.criteria_rev === w.criteria_rev ? (
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <Button size="sm" variant="primary" icon="check" disabled={!passed} busy={busy === 'accept'} onClick={() => accept(r.id)} title={passed ? '' : 'It needs a passing review against the current criteria'}>
                    Accept this result
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setWithoutReview({ result: r.id, reason: '' })}>
                    Accept without a passing review…
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </section>
      <section className="card" style={{ marginTop: 16 }}>
        <div className="card-head">
          <h2>Workbench</h2>
        </div>
        {sessions.length === 0 ? <p className="muted small">No sessions. Agents open one to inspect artifacts as evidence; a browser for websites and renderers for Office files aren’t installed on this server yet.</p> : null}
        <ul className="plain-list small">
          {sessions.map((s) => (
            <li key={s.id}>
              {s.mode} · {s.renderer} · controlled by {s.controller_name ?? 'nobody'} (token {s.fencing}) · {s.state} · <Time value={s.created_at} />{' '}
              {s.state === 'open' ? (
                <Button size="sm" variant="ghost" busy={busy === `take:${s.id}`} onClick={() => void run(`take:${s.id}`, async () => (await api.post(`/workbench/${s.id}/takeover`), q.reload()), 'You have control: the agent’s next action is refused.')}>
                  Take over
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      <Dialog
        open={!!withoutReview}
        onClose={() => setWithoutReview(null)}
        title="Accept without a passing review?"
        footer={
          <Button variant="primary" disabled={!withoutReview?.reason.trim()} busy={busy === 'accept'} onClick={() => accept(withoutReview!.result, withoutReview!.reason.trim())}>
            Accept anyway
          </Button>
        }
      >
        <p>It is recorded as accepted without a passing independent review, with your reason.</p>
        <label className="field">
          <span>Why</span>
          <input value={withoutReview?.reason ?? ''} maxLength={500} onChange={(e) => setWithoutReview(withoutReview ? { ...withoutReview, reason: e.target.value } : null)} />
        </label>
      </Dialog>
      <VersionDialog workId={w.id} versionId={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

function VersionDialog({ workId, versionId, onClose }: { workId: string; versionId: string | null; onClose: () => void }) {
  const q = useApi<{ text?: string; base64?: string; version: Version; inspection: { coverage: string; checks: { name: string; status: string; detail: string }[]; limitations: string[] } }>(versionId ? `/work/${workId}/versions/${versionId}` : null);
  return (
    <Dialog open={!!versionId} onClose={onClose} title="Artifact version" wide>
      {!q.data ? (
        <Skeleton lines={4} />
      ) : (
        <>
          <p className="small">
            Checks ({q.data.inspection.coverage}):{' '}
            {q.data.inspection.checks.map((c) => (
              <span key={c.name} style={{ marginRight: 8 }}>
                <Badge tone={c.status === 'passed' ? 'ok' : c.status === 'failed' ? 'err' : 'warn'}>{c.name}</Badge> {c.detail}
              </span>
            ))}
          </p>
          {q.data.text !== undefined ? <pre className="preview-pre untrusted">{q.data.text}</pre> : q.data.version.media_type.startsWith('image/') ? <img alt="" style={{ maxWidth: '100%' }} src={`data:${q.data.version.media_type};base64,${q.data.base64}`} /> : <p className="muted">A {q.data.version.media_type} file ({q.data.version.size} bytes).</p>}
        </>
      )}
    </Dialog>
  );
}
