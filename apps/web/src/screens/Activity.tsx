import { useEffect, useRef, useState } from 'react';
import { navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api, qs } from '../api';
import { answerTo, useAction, useApi } from '../hooks';
import { CustodyBadge } from './Today';
import { useRoster, Who } from '../roster';
import type { ActivityEvent, CustodyStatus, VerifyReport } from '../types';
import { ACTIVITY_VIEWS, Views } from '../components/Wayfinding';
import { eventWords } from '../words';

const TYPES: { v: string; l: string }[] = [
  { v: '', l: 'Everything' },
  { v: 'message', l: 'Messages' },
  { v: 'mediation', l: 'Your decisions' },
  { v: 'delivery', l: 'Deliveries and reads' },
  { v: 'request', l: 'Requests' },
  { v: 'principal', l: 'Agents' },
  { v: 'policy', l: 'Permissions' },
  { v: 'square', l: 'Pause and resume' },
  { v: 'owner', l: 'Sign-ins' },
  { v: 'history', l: 'Verifications' },
];

/** Activity: the history, who did what through whom, and Verify. */
export function Activity() {
  const loc = useLocation();
  const type = loc.query.get('type') ?? '';
  const actor = loc.query.get('actor') ?? '';
  // The filters are in the address (Back, Forward and the palette show the same view). Older events are loaded for one
  // filter only: kept with it, and never listed, counted or paged from under another (TensorBank's QC418-3, QC419-2).
  const filter = qs({ type, actor });
  const [older, setOlder] = useState<{ filter: string; events: ActivityEvent[]; before: number } | null>(null);
  const kept = older?.filter === filter ? older : null;
  const before = kept?.before ?? null;
  const path = `/activity${qs({ type, actor, before })}`;
  const q = useApi<{ events: ActivityEvent[] }>(path);
  const page = answerTo(q, path);
  const status = useApi<CustodyStatus>('/activity/status', { pollMs: 10_000 });
  const { list } = useRoster();
  const fresh = page.data?.events ?? [];
  const events = kept ? [...kept.events, ...fresh.filter((e) => !kept.events.some((x) => x.seq === e.seq))] : fresh;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Activity</h1>
          <p className="muted">Everything that happened in your Square, in order. Each entry is chained to the one before it, so changes to history show up when you verify.</p>
        </div>
      </div>
      <Views label="Activity" views={ACTIVITY_VIEWS} current="/activity" />
      <VerifyCard status={status.data} autoRun={loc.query.get('verify') === '1'} />
      <div className="gap" />
      <section className="card">
        <div className="card-head">
          <div className="composer-row">
            <select value={type} onChange={(e) => navigate(withQuery(loc, { type: e.target.value || null }))} aria-label="Kind of event">
              {TYPES.map((t) => (
                <option key={t.v} value={t.v}>
                  {t.l}
                </option>
              ))}
            </select>
            <select value={actor} onChange={(e) => navigate(withQuery(loc, { actor: e.target.value || null }))} aria-label="Who">
              <option value="">Anyone</option>
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.kind === 'owner' ? 'You' : p.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {page.error ? <ErrorBox error={page.error} onRetry={q.reload} what="your history" /> : null}
        {!page.data && !kept ? (
          <Skeleton lines={8} />
        ) : events.length === 0 ? (
          <Empty icon="history" title="Nothing here yet">
            Messages, your decisions on held ones, deliveries and changes to agents are recorded as they happen.
          </Empty>
        ) : (
          <>
            {events.map((e) => (
              <EventRow key={e.seq} e={e} />
            ))}
            {fresh.length >= 50 || (kept && !page.data) ? (
              <div style={{ marginTop: 10 }}>
                <Button
                  size="sm"
                  disabled={!page.data}
                  onClick={() => {
                    if (!page.data) return;
                    setOlder({ filter, events, before: events[events.length - 1]!.seq });
                  }}
                  busy={q.loading}
                >
                  Older
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

function EventRow({ e }: { e: ActivityEvent }) {
  return (
    <div className="event">
      <span className="seq">#{e.seq}</span>
      <span>
        <Time value={e.ts} abs />
      </span>
      <div>
        <div>
          <span className="event-what">{eventWords(e.type, e.payload)}</span> <span className="muted" aria-hidden="true">·</span> <Who id={e.actor} fallback={e.actor === 'system' ? 'The Square' : undefined} />
          {e.external ? (
            <>
              {' '}
              <Badge tone="info">external effect</Badge>
            </>
          ) : null}
        </div>
        {e.chain.length > 1 ? (
          <div className="chain">
            via{' '}
            {e.chain.map((c, i) => (
              <span key={i}>
                {i > 0 ? ' → ' : ''}
                <Who id={c} />
              </span>
            ))}
          </div>
        ) : null}
        {/* History’s own name for the event, and what it recorded, one step away. */}
        <details>
          <summary>Details</summary>
          <p className="small muted event-code">
            Recorded in history as <code>{e.type}</code>
          </p>
          {e.payload !== null && e.payload !== undefined ? <pre>{JSON.stringify(e.payload, null, 2)}</pre> : null}
        </details>
      </div>
      <span title={e.shipped ? 'In custody' : 'Not yet in custody'}>
        <Icon name={e.shipped ? 'lock' : 'clock'} size={13} className={e.shipped ? 'verify-ok' : 'muted'} />
      </span>
    </div>
  );
}

function VerifyCard({ status, autoRun }: { status: CustodyStatus | undefined; autoRun: boolean }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const verify = () => run('verify', async () => setReport(await api.post<VerifyReport>('/activity/verify')));
  const ran = useRef(false);
  useEffect(() => {
    if (autoRun && !ran.current) {
      ran.current = true;
      void verify();
    }
  });
  return (
    <section className="card" id="verify" aria-labelledby="verify-h">
      <div className="card-head">
        <h2 id="verify-h">
          <Icon name="shield" /> Verify history
        </h2>
        <Button variant="primary" size="sm" busy={busy === 'verify'} onClick={() => void verify()}>
          Verify now
        </Button>
      </div>
      {status ? (
        <>
          <div className="switch-row">
            <span>Custody</span>
            <span className="small" style={{ maxWidth: 620, textAlign: 'right' }}>
              <CustodyBadge kind={status.custody.kind} /> <span className="muted">{status.custody.label}</span>
            </span>
          </div>
          <div className="switch-row">
            <span>Kept for</span>
            <span className="muted">{status.retention_days} days, then condensed into a summary in TensorBank and removed here{status.pruned_through_seq ? ` (summarised through #${status.pruned_through_seq})` : ''}.</span>
          </div>
          <div className="switch-row">
            <span>Not yet in custody</span>
            <span className={status.lag_exceeded ? 'verify-bad' : 'muted'}>
              {status.unshipped} event(s){status.oldest_unshipped_age_sec !== null ? `, oldest ${status.oldest_unshipped_age_sec} s` : ''}. Your own agents' messages may run up to 30 s ahead of custody; anything leaving your Square waits for it.
            </span>
          </div>
        </>
      ) : (
        <Skeleton lines={3} />
      )}
      {report ? (
        <div className={report.ok ? 'callout tone-ok' : 'callout tone-err'} role="status" style={{ marginTop: 12 }}>
          <Icon name={report.ok ? 'check' : 'alert'} />
          <div className="callout-body">
            <div className="callout-title">{report.ok ? 'History verified' : `${report.problems.length} problem(s) found`}</div>
            <div>
              {report.checked_events} events and {report.checked_segments} sealed segments checked; {report.custody_segments} compared with custody; {report.checkpoints} daily checkpoint(s); {report.stamps.checked} public timestamp(s), {report.stamps.anchored} anchored in Bitcoin{report.stamps.blocks_checked ? ` (${report.stamps.blocks_checked} checked against the block)` : ''}.
              {report.unshipped_events ? ` ${report.unshipped_events} recent event(s) aren't in custody yet, so changes to them can't be detected.` : ''}
              {!report.complete ? ` ${report.stamps.blocks_unavailable} Bitcoin block(s) couldn't be fetched to check their proofs: this check is incomplete; run it again later.` : ''}
            </div>
            {report.problems.length ? (
              <ul>
                {report.problems.slice(0, 20).map((p, i) => (
                  <li key={i}>{p.detail}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
