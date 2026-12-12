import { useState, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link, useLocation } from '../router';

// Operations → Graph health: what keeps the graph from being trusted or navigated, each with a fix in one click or a
// dismissal (it's fine as it is). Worked out on the server each time (graphhealth.ts).

interface Ref {
  id: string;
  title: string;
}

interface Health {
  generated_at: string;
  orphans: { total: number; items: (Ref & { type: string; project: string | null; created_at: string; indexed: boolean })[] };
  contradictions: {
    total: number;
    items: { edge_id: string; a: Ref; b: Ref; a_rev: string | null; b_rev: string | null; asserted_by: string; confidence: number | null; evidence: string | null; created_at: string }[];
    reports: number;
  };
  duplicates: {
    entities: { key: string; kind: string; a: { id: string; name: string; mentions: number }; b: { id: string; name: string; mentions: number }; why: string }[];
    projects: { key: string; a: { name: string; records: number }; b: { name: string; records: number }; why: string }[];
    records: number;
  };
  cycles: { key: string; rel: string; records: Ref[]; newest_edge_id: string; fixable: boolean }[];
  invalid_links: { edge_id: string; rel: string; src: Ref; dst: Ref; why: string; removable: boolean }[];
  topics: { key: string; id: string; title: string; members: number; current: number; stale: boolean; since: string; synthesis_record_id: string | null; pending: boolean; why: 'stale' | 'thin' }[];
  dismissed: number;
}

const BY: Record<string, string> = { owner: 'confirmed by you', system: 'recorded by TensorBank', source: 'stated in the text', ai: 'inferred by AI', agent: 'inferred by a bot' };

const Rec = ({ r }: { r: Ref }) => (
  <Link to={`/library?r=${encodeURIComponent(r.id)}`} className="health-rec">
    {r.title || 'Untitled'}
  </Link>
);

export function GraphHealth() {
  const loc = useLocation();
  const [fixtures, setFixtures] = useState(loc.query.get('fixtures') === 'include');
  const q = useApi<Health>(`/graph/health${fixtures ? '?fixtures=include' : ''}`);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<{ done?: string } | unknown>, done?: string) => {
    setBusy(key);
    try {
      const out = (await fn()) as { done?: string } | undefined;
      toast('ok', out?.done ?? done ?? 'Done');
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const fix = (key: string, body: Record<string, string | null>) => act(key, () => api.post('/graph/health/fix', body));
  const dismiss = (kind: string, key: string) => act(`d:${kind}:${key}`, () => api.post('/graph/health/dismiss', { kind, key }), 'Dismissed');
  const Dismiss = ({ kind, k }: { kind: string; k: string }) => (
    <Button size="sm" variant="ghost" busy={busy === `d:${kind}:${k}`} onClick={() => void dismiss(kind, k)} title="It's fine as it is; don't show it again">
      Dismiss
    </Button>
  );

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  const h = q.data;
  if (!h) return <Skeleton lines={8} height={28} />;
  const issues =
    h.orphans.total + h.contradictions.total + h.duplicates.entities.length + h.duplicates.projects.length + h.cycles.length + h.invalid_links.length + h.topics.length;

  return (
    <div className="graph-health">
      <div className="row-gap health-head">
        <p className="muted small grow">
          {issues ? `${plural(issues, 'thing')} to look at.` : 'Nothing to look at: every check passed.'} Checked <Time value={h.generated_at} />.
        </p>
        <label className="row-gap small">
          <input type="checkbox" checked={fixtures} onChange={(e) => setFixtures(e.target.checked)} /> Include demo records
        </label>
        <Button size="sm" variant="ghost" icon="refresh" onClick={q.reload}>
          Check again
        </Button>
      </div>

      <Section
        title="Contradictions"
        count={h.contradictions.total}
        help="Records linked as contradicting each other, both still current. Keep one (the other is marked superseded by it) or let both stand."
        note={
          h.contradictions.reports ? (
            <p className="small">
              <Link to="/review">{plural(h.contradictions.reports, 'AI conflict report')} waiting in Review</Link>.
            </p>
          ) : null
        }
      >
        {h.contradictions.items.map((c) => (
          <Row key={c.edge_id} sub={[BY[c.asserted_by] ?? c.asserted_by, c.confidence !== null ? `${Math.round(c.confidence * 100)}% sure` : null, c.evidence ? `“${c.evidence}”` : null]}>
            <Rec r={c.a} /> <span className="muted">contradicts</span> <Rec r={c.b} />
            <Actions>
              <Button size="sm" busy={busy === `${c.edge_id}:a`} onClick={() => void fix(`${c.edge_id}:a`, { kind: 'contradiction', edge_id: c.edge_id, action: 'keep_a', a_rev: c.a_rev, b_rev: c.b_rev })} title={`Keep "${c.a.title}"; the other is superseded by it`}>
                Keep first
              </Button>
              <Button size="sm" busy={busy === `${c.edge_id}:b`} onClick={() => void fix(`${c.edge_id}:b`, { kind: 'contradiction', edge_id: c.edge_id, action: 'keep_b', a_rev: c.a_rev, b_rev: c.b_rev })} title={`Keep "${c.b.title}"; the other is superseded by it`}>
                Keep second
              </Button>
              <Button size="sm" variant="ghost" busy={busy === `${c.edge_id}:both`} onClick={() => void fix(`${c.edge_id}:both`, { kind: 'contradiction', edge_id: c.edge_id, action: 'both_stand', a_rev: c.a_rev, b_rev: c.b_rev })}>
                Both stand
              </Button>
            </Actions>
          </Row>
        ))}
      </Section>

      <Section
        title="Likely duplicate names"
        count={h.duplicates.entities.length + h.duplicates.projects.length}
        help="People, organizations and projects whose names differ by little. Merging keeps the first (more mentions or records) and folds the other into it."
        note={
          <p className="small">
            Records that say the same thing are checked separately:{' '}
            <Link to="/review?lane=duplicates">{h.duplicates.records ? `${plural(h.duplicates.records, 'likely duplicate pair')} in Review › Duplicates` : 'none in Review › Duplicates'}</Link>.
          </p>
        }
      >
        {h.duplicates.entities.map((d) => (
          <Row key={d.key} sub={[d.why]}>
            <Badge tone="neutral">{d.kind}</Badge> <strong>{d.a.name}</strong> <span className="muted small">({plural(d.a.mentions, 'mention')})</span> <span className="muted">and</span>{' '}
            <strong>{d.b.name}</strong> <span className="muted small">({plural(d.b.mentions, 'mention')})</span>
            <Actions>
              <Button size="sm" busy={busy === d.key} onClick={() => void fix(d.key, { kind: 'duplicate_entity', keep: d.a.id, merge: d.b.id, action: 'merge' })}>
                Merge into {d.a.name}
              </Button>
              <Dismiss kind="duplicate_entity" k={d.key} />
            </Actions>
          </Row>
        ))}
        {h.duplicates.projects.map((d) => (
          <Row key={d.key} sub={[d.why]}>
            <Badge tone="neutral">project</Badge> <strong>{d.a.name}</strong> <span className="muted small">({plural(d.a.records, 'record')})</span> <span className="muted">and</span>{' '}
            <strong>{d.b.name}</strong> <span className="muted small">({plural(d.b.records, 'record')})</span>
            <Actions>
              <Button size="sm" busy={busy === d.key} onClick={() => void fix(d.key, { kind: 'duplicate_project', keep: d.a.name, merge: d.b.name, action: 'merge' })}>
                Merge into {d.a.name}
              </Button>
              <Dismiss kind="duplicate_project" k={d.key} />
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Stale topics" count={h.topics.length} help="Topics whose summary is out of date for over a week, or left with fewer than two current records.">
        {h.topics.map((t) => (
          <Row key={t.key} sub={[t.why === 'thin' ? `Only ${plural(t.current, 'current record')} of ${t.members}` : 'Its summary is out of date', t.pending ? 'a new summary is queued' : null]}>
            <strong>{t.title}</strong> {t.why === 'stale' ? <span className="muted small">since <Time value={t.since} /></span> : null}
            <Actions>
              {t.why === 'stale' ? (
                <Button size="sm" busy={busy === `${t.id}:r`} onClick={() => void fix(`${t.id}:r`, { kind: 'topic', node_id: t.id, action: 'refresh' })}>
                  Write a new summary
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" busy={busy === `${t.id}:x`} onClick={() => void fix(`${t.id}:x`, { kind: 'topic', node_id: t.id, action: 'remove' })} title="Its records (and any summary) are kept">
                Remove topic
              </Button>
              <Dismiss kind="topic" k={t.key} />
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Circles" count={h.cycles.length} help="Replacements or derivations that lead back to where they started. A replacement circle hides every record in it; removing its newest link fixes it.">
        {h.cycles.map((c) => (
          <Row key={c.key} sub={[c.fixable ? null : 'Who may read these records depends on these links, so they stay.']}>
            <Badge tone="warn">{c.rel === 'supersedes' ? 'replacements' : 'derivations'}</Badge>{' '}
            {c.records.map((r, i) => (
              <span key={r.id}>
                {i ? <span className="muted"> → </span> : null}
                <Rec r={r} />
              </span>
            ))}
            <Actions>
              {c.fixable ? (
                <Button size="sm" busy={busy === c.key} onClick={() => void fix(c.key, { kind: 'cycle', edge_id: c.newest_edge_id, action: 'break' })}>
                  Remove newest link
                </Button>
              ) : null}
              <Dismiss kind="cycle" k={c.key} />
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Links the registry doesn't allow" count={h.invalid_links.length} help="Links stored before TensorBank checked each new one against its relation registry.">
        {h.invalid_links.map((l) => (
          <Row key={l.edge_id} sub={[l.why, l.removable ? null : 'Who may read the record depends on it, so it stays.']}>
            <Rec r={l.src} /> <span className="muted">{l.rel.replaceAll('_', ' ')}</span> <Rec r={l.dst} />
            <Actions>
              {l.removable ? (
                <Button size="sm" busy={busy === l.edge_id} onClick={() => void fix(l.edge_id, { kind: 'invalid_link', edge_id: l.edge_id, action: 'remove' })}>
                  Remove link
                </Button>
              ) : null}
              <Dismiss kind="invalid_link" k={l.edge_id} />
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Unlinked records" count={h.orphans.total} help="Current records over a day old with no links, no neighbours in meaning and no topic. Archive what no longer matters, or dismiss what is fine on its own.">
        {h.orphans.items.map((o) => (
          <Row key={o.id} sub={[o.type, o.project ?? 'no project', o.indexed ? null : 'not read for meaning yet']}>
            <Rec r={o} /> <span className="muted small"><Time value={o.created_at} /></span>
            <Actions>
              <Button size="sm" variant="ghost" busy={busy === o.id} onClick={() => void fix(o.id, { kind: 'orphan', record_id: o.id, action: 'archive' })}>
                Archive
              </Button>
              <Dismiss kind="orphan" k={o.id} />
            </Actions>
          </Row>
        ))}
        {h.orphans.total > h.orphans.items.length ? <p className="muted small">And {plural(h.orphans.total - h.orphans.items.length, 'more')}.</p> : null}
      </Section>

      {h.dismissed ? (
        <p className="muted small row-gap">
          {plural(h.dismissed, 'finding')} dismissed.
          <Button size="sm" variant="ghost" busy={busy === 'undismiss'} onClick={() => void act('undismiss', () => api.del('/graph/health/dismissals'), 'Shown again')}>
            Show them again
          </Button>
        </p>
      ) : null}
    </div>
  );
}

function Section({ title, count, help, note, children }: { title: string; count: number; help: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className={`card health-section${count ? '' : ' is-clear'}`}>
      <div className="card-head">
        <h2>{title}</h2>
        <Badge tone={count ? 'warn' : 'ok'}>{count ? count : 'none'}</Badge>
      </div>
      <p className="muted small">{help}</p>
      {note}
      {count ? <ul className="plain-list health-list">{children}</ul> : null}
    </section>
  );
}

function Row({ sub, children }: { sub: (string | null)[]; children: ReactNode }) {
  const detail = sub.filter(Boolean).join(' · ');
  return (
    <li className="health-row">
      <div className="health-main">{children}</div>
      {detail ? <div className="muted small">{detail}</div> : null}
    </li>
  );
}

const Actions = ({ children }: { children: ReactNode }) => <span className="health-actions">{children}</span>;
