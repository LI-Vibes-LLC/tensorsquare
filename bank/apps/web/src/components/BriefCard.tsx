import { useState } from 'react';
import { api, ApiError } from '../api';
import { plural, shortDate } from '../format';
import { Link } from '../router';
import type { BriefComparison, ProjectHub } from '../types';
import { MakeRepeatable } from './MakeRepeatable';
import { Markdown } from './Markdown';
import { Badge, Button, Time, useToast } from './ui';
import '../screens/evals.css';

const REFRESH: Record<string, string> = {
  queued: 'Queued: ChatGPT writes it on its next run.',
  current: 'Already up to date with what it is written from.',
  waiting: 'Waiting for the project’s digests first.',
  queued_already: 'Already queued.',
  too_few: 'Not enough records for a brief yet.',
  not_a_project: 'Not enough records for a brief yet.',
};

/**
 * A project's current-state brief on its hub (J, docs/briefs.md): the current one, whether it is accepted, a newer one
 * waiting for review (compared by section, with Accept or Reject), how fresh it is, and Refresh now.
 */
export function BriefCard({ name, h, onChanged }: { name: string; h: ProjectHub; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [showNew, setShowNew] = useState(false);
  const s = h.brief_status;
  const review = async (recordId: string, revisionId: string | null, decision: 'accept' | 'reject') => {
    setBusy(`${decision}:${recordId}`);
    try {
      await api.post('/projects/brief/review', { name, record_id: recordId, decision, revision_id: revisionId });
      toast('ok', decision === 'accept' ? 'Brief accepted' : 'Brief rejected');
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const refresh = async () => {
    setBusy('refresh');
    try {
      const r = await api.post<{ result: string }>('/projects/brief/refresh', { name });
      toast(r.result === 'queued' ? 'ok' : 'info', REFRESH[r.result] ?? r.result);
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const p = h.pending_brief;
  return (
    <section className="card">
      <div className="card-head">
        <h2>Where it stands</h2>
        {h.brief ? (
          <span className="muted small row-gap">
            {h.brief.accepted ? <Badge tone="ok">accepted</Badge> : <Badge tone="neutral">not reviewed</Badge>}
            {h.brief.stale ? <Badge tone="warn">out of date</Badge> : null} <Time value={h.brief.updated_at} />
          </span>
        ) : null}
        <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'refresh'} onClick={() => void refresh()}>
          Refresh now
        </Button>
        <MakeRepeatable key={`brief:${name}`} from={{ kind: 'brief', project: name }} />
      </div>
      <p className="muted small">
        {s.newest_input_at ? <>Newest of its {plural(s.inputs, 'source')}: {shortDate(s.newest_input_at)}. </> : null}
        {s.written_at ? (
          <>
            Last written <Time value={s.written_at} />
            {s.up_to_date ? ', up to date' : ', its sources have changed since'}.{' '}
          </>
        ) : null}
        {s.last_work && s.last_work.status !== 'done' ? <>Last brief work: {s.last_work.status}{s.last_work.cancel_reason ? ` (${s.last_work.cancel_reason.replace(/_/g, ' ')})` : ''}. </> : null}
        Bots read {s.bots_read === 'newest' ? 'the newest brief' : 'the one you accepted'} (Settings).
      </p>
      {s.open_contradictions.length ? (
        <p className="warn-text small">
          {plural(s.open_contradictions.length, 'open contradiction')}:{' '}
          {s.open_contradictions.slice(0, 3).map((c, i) => (
            <span key={c.id}>
              {i ? ', ' : ''}
              <Link to={`/library?r=${encodeURIComponent(c.id)}`}>{c.title}</Link>
            </span>
          ))}
          {s.open_contradictions.length > 3 ? '…' : ''} (<Link to="/review?lane=conflicts">Review</Link>)
        </p>
      ) : null}
      {p ? (
        <div className="brief-pending">
          <div className="row-gap">
            <strong>A newer brief is waiting for you</strong>
            <span className="muted small">
              written <Time value={p.created_at} />
            </span>
            {p.stale ? <Badge tone="warn">out of date</Badge> : null}
            <span className="grow" />
            <Button size="sm" variant="primary" busy={busy === `accept:${p.id}`} onClick={() => void review(p.id, p.revision_id, 'accept')}>
              Accept
            </Button>
            <Button size="sm" variant="ghost" icon="x" busy={busy === `reject:${p.id}`} onClick={() => void review(p.id, p.revision_id, 'reject')}>
              Reject
            </Button>
          </div>
          {p.comparison ? <Comparison c={p.comparison} /> : null}
          <Button size="sm" variant="ghost" onClick={() => setShowNew((x) => !x)}>
            {showNew ? 'Hide the new brief' : 'Read the new brief whole'}
          </Button>
          {showNew ? <Markdown text={p.body_md} /> : null}
        </div>
      ) : null}
      {h.brief ? (
        <>
          {!h.brief.accepted ? (
            <p className="muted small row-gap">
              Accept it to review newer briefs before bots see them.
              <Button size="sm" busy={busy === `accept:${h.brief.id}`} onClick={() => void review(h.brief!.id, h.brief!.revision_id, 'accept')}>
                Accept this brief
              </Button>
            </p>
          ) : null}
          <Markdown text={h.brief.body_md} />
        </>
      ) : (
        <p className="muted">No brief yet: ChatGPT writes one on its scheduled runs once the project's records have digests.</p>
      )}
    </section>
  );
}

/** What changed, by section: added, removed, and each changed one line by line. */
function Comparison({ c }: { c: BriefComparison }) {
  if (!c.added.length && !c.removed.length && !c.changed.length) return <p className="muted small">No change of substance (only whitespace).</p>;
  return (
    <div className="brief-compare small">
      <p className="muted">
        {plural(c.changed.length, 'section')} changed, {c.added.length} added, {c.removed.length} removed, {c.unchanged} the same.
      </p>
      {c.changed.map((x) => (
        <details key={`c:${x.name}`} open>
          <summary>
            <Badge tone="info">changed</Badge> {x.name}
          </summary>
          {x.lines ? (
            <pre className="small docpress-diff" aria-label="Differences">
              {x.lines.map((l, i) => (
                <div key={i} className={l.op === '+' ? 'add' : l.op === '-' ? 'del' : ''}>
                  {l.op} {l.line}
                </div>
              ))}
            </pre>
          ) : (
            <div className="grid-2">
              <Markdown text={x.before ?? ''} />
              <Markdown text={x.after ?? ''} />
            </div>
          )}
        </details>
      ))}
      {c.added.map((x) => (
        <details key={`a:${x.name}`}>
          <summary>
            <Badge tone="ok">added</Badge> {x.name}
          </summary>
          <Markdown text={x.text} />
        </details>
      ))}
      {c.removed.map((x) => (
        <details key={`r:${x.name}`}>
          <summary>
            <Badge tone="warn">removed</Badge> {x.name}
          </summary>
          <Markdown text={x.text} />
        </details>
      ))}
    </div>
  );
}
