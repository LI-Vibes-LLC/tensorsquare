import { useState } from 'react';
import { api, ApiError } from '../api';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { Badge, Button, ErrorBox, Skeleton, useToast } from './ui';

export interface DependentsData {
  dependents: { record_id: string; title: string; type: string; kind: string; stale: boolean; depth: number; via: string; made_by: string | null; refresh: 'requeue' | 'schedule' | 'none' }[];
  truncated: boolean;
  other_uses: { kind: string; id: string; label: string; refreshable: boolean }[];
  outside_copies: { readers: { id: string; name: string; kind: string; last_at: string }[]; notes: string[] };
}

/** As many as the server refreshes in one request (admin/upkeep.ts). */
const REFRESH_BATCH = 50;

const MADE_BY: Record<string, string> = {
  digest: 'digest',
  brief: 'project brief',
  answer: 'answer',
  summarize: 'summary',
  briefing: 'briefing',
  conflicts: 'contradiction check',
  commitments: 'commitments reading',
};

export const REFRESH_RESULT: Record<string, string> = {
  queued: 'queued',
  scheduled: 'scheduled',
  queued_already: 'already queued',
  current: 'already up to date',
  waiting: 'waiting for digests',
  not_refreshable: 'not refreshable',
  not_found: 'no longer built on this',
};

/**
 * A record's "Used by" (I, docs/upkeep.md): everything built on it, nearest first, with a refresh for what TensorBank
 * wrote; its other uses (a bot's index, open handoffs); and who read it (copies TensorBank can't remove).
 */
export function DependentsPanel({ recordId }: { recordId: string }) {
  const q = useApi<DependentsData>(`/records/${recordId}/dependents`);
  const toast = useToast();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const d = q.data;
  const refreshable = (d?.dependents ?? []).filter((x) => x.refresh !== 'none');
  const refresh = async (body: { record_ids?: string[]; uses?: { kind: string; id: string }[] }) => {
    setBusy(true);
    try {
      // In batches the server takes (50 at a time), the results put together.
      const ids = body.record_ids ?? [];
      const batches = ids.length ? Array.from({ length: Math.ceil(ids.length / REFRESH_BATCH) }, (_, i) => ({ record_ids: ids.slice(i * REFRESH_BATCH, (i + 1) * REFRESH_BATCH) })) : [body];
      const r = { results: [] as { id: string; result: string }[] };
      for (const b of batches) r.results.push(...(await api.post<{ results: { id: string; result: string }[] }>(`/records/${recordId}/dependents/refresh`, b)).results);
      const n = r.results.filter((x) => x.result === 'queued' || x.result === 'scheduled').length;
      const other = [...new Set(r.results.filter((x) => x.result !== 'queued' && x.result !== 'scheduled').map((x) => REFRESH_RESULT[x.result] ?? x.result))];
      toast('ok', `${n ? `${plural(n, 'refresh')} queued` : 'Nothing queued'}${other.length ? ` (others: ${other.join(', ')})` : ''}.`);
      setPicked(new Set());
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!d) return <Skeleton lines={4} />;
  const toggle = (id: string) => setPicked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  return (
    <div className="dependents small">
      {d.dependents.length ? (
        <>
          <div className="row-gap">
            <span className="muted">
              {plural(d.dependents.length, 'record')}
              {d.truncated ? ' (the nearest shown)' : ''} built on this. Refreshing one queues the work that wrote it again, from the records as they are now.
            </span>
            <span className="grow" />
            {refreshable.length ? (
              <>
                <Button size="sm" variant="ghost" onClick={() => setPicked(new Set(refreshable.filter((x) => x.stale).map((x) => x.record_id)))}>
                  Pick the out-of-date ones
                </Button>
                <Button size="sm" variant="primary" icon="refresh" busy={busy} disabled={!picked.size} onClick={() => void refresh({ record_ids: [...picked] })}>
                  Refresh {picked.size ? picked.size : ''}
                </Button>
              </>
            ) : null}
          </div>
          <ul className="plain-list dependents-list">
            {d.dependents.map((x) => (
              <li key={x.record_id} style={{ paddingLeft: `${(x.depth - 1) * 14}px` }}>
                {x.refresh !== 'none' ? (
                  <input type="checkbox" aria-label={`Refresh ${x.title}`} checked={picked.has(x.record_id)} onChange={() => toggle(x.record_id)} />
                ) : (
                  <span className="dependents-spacer" />
                )}
                <Link to={`/library?r=${encodeURIComponent(x.record_id)}`}>{x.title}</Link>{' '}
                <span className="muted">
                  {x.made_by ? (MADE_BY[x.made_by] ?? x.made_by) : x.type}
                  {x.via === 'cites' ? ' · cites it' : ''}
                  {x.depth > 1 ? ' · through another' : ''}
                </span>{' '}
                {x.stale ? <Badge tone="warn">out of date</Badge> : null}
                {x.refresh === 'none' && x.kind !== 'derived' ? <span className="muted"> (yours or a source’s: edit it yourself)</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">Nothing in the bank is built on this record.</p>
      )}
      {d.other_uses.length ? (
        <>
          <h3 className="section-label">Also used by</h3>
          <ul className="plain-list">
            {d.other_uses.map((u) => (
              <li key={`${u.kind}:${u.id}`} className="row-gap">
                <span>{u.label}</span>
                {u.kind === 'handoff' ? <span className="muted">(handed over as it was then; the receiver sees it marked changed)</span> : null}
                {u.refreshable ? (
                  <Button size="sm" variant="ghost" icon="refresh" busy={busy} onClick={() => void refresh({ uses: [{ kind: u.kind, id: u.id }] })}>
                    Refresh
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {d.outside_copies.readers.length ? (
        <>
          <h3 className="section-label">Copies outside the bank</h3>
          <p>
            Read by {d.outside_copies.readers.map((r) => r.name).join(', ')}. {d.outside_copies.notes.join(' ')}
          </p>
        </>
      ) : null}
    </div>
  );
}
