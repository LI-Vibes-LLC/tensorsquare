import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Empty, ErrorBox, Skeleton, Tabs, Time, useToast } from '@tensorsquare/ui';
import { useEffect, useState } from 'react';
import { api, qs } from '../api';
import { Diff } from '../components/Diff';
import { useAction, useApi } from '../hooks';
import { evidenceLinksFrom } from './HealthFindings';
import { count, iso } from './seeTypes';

// TensorHall's suggestions (H6): each a card in five parts (what the Hall saw, what it suggests, the exact change
// as before and after, why this layer, how it will know), with Apply, Try it on the bench first, Not now (30 days) and
// Never. Nothing is applied without you, and no agent can apply one. After Apply the Hall measures whether it worked
// (better, no clear change, worse), and offers Undo for "worse".

interface Change {
  target: { kind: string };
  before: unknown;
  after: unknown;
  words?: { what: string; before: string; after: string };
}
interface Card {
  saw: string;
  evidence: Record<string, unknown>;
  suggest: string;
  changes: Change[];
  instruction?: { text: string; link: string; label: string };
  brief?: string;
  why: string;
  measure: { metric: string; words: string };
  plan?: boolean;
  bench_first?: boolean;
}
interface Reading {
  /** Null: nothing to measure in the span (never zero: QC-h6-12). */
  value: number | null;
  events: number;
  /** The span measured (absent on a card measured before QC round h6). */
  from_ms?: number;
  to_ms?: number;
  count?: number;
  undelivered?: number;
  insufficient?: boolean;
}
export interface Suggestion {
  id: string;
  kind: string;
  layer: number;
  source: 'detector' | 'analyst';
  tested: boolean;
  card: Card;
  state: 'new' | 'applied' | 'measured' | 'undone' | 'snoozed' | 'never' | 'gone';
  finding_id: string | null;
  created_ms: number;
  state_ms: number;
  snooze_until_ms: number | null;
  applied_ms: number | null;
  baseline: Reading | null;
  result: 'better' | 'no_change' | 'worse' | null;
  measured: Reading | null;
  can_undo: boolean;
}
interface Page {
  suggestions: Suggestion[];
  counts: Record<Suggestion['state'], number>;
  plans_available: boolean;
  bench_available: boolean;
  next: string | null;
}

export const LAYERS: Record<number, string> = {
  1: 'Remove the step',
  2: 'A script does it',
  3: 'A Square rule',
  4: 'A contract in a plan',
  5: 'The schedule or how it is woken',
  6: 'Which agent or model does it',
  7: 'The words',
  8: 'A note for you',
};
const RESULT: Record<string, { label: string; tone: 'ok' | 'neutral' | 'err' }> = { better: { label: 'Better', tone: 'ok' }, no_change: { label: 'No clear change', tone: 'neutral' }, worse: { label: 'Worse', tone: 'err' } };

function fmt(metric: string, v: number | null | undefined): string {
  if (v === undefined) return '—';
  if (v === null) return 'nothing to measure';
  if (metric === 'edge_wait' || metric === 'agent_pickup') return `about ${Math.round(v / 60_000)} min`;
  if (metric === 'finding_open') return v ? 'still found' : 'not found';
  return `${Math.round(v * 10) / 10} a day`;
}

function ChangeRows({ changes }: { changes: Change[] }) {
  return (
    <div className="see-table-wrap">
      <table className="see-table improve-diff">
        <caption className="muted small">Exactly what changes</caption>
        <thead>
          <tr>
            <th scope="col">Setting</th>
            <th scope="col">Now</th>
            <th scope="col">After</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((c, i) =>
            c.target.kind === 'schedule_prompt' ? (
              <tr key={i}>
                <th scope="row">{c.words?.what ?? 'The prompt'}</th>
                <td colSpan={2} data-label="Change">
                  <Diff before={String(c.before ?? '')} after={String(c.after ?? '')} />
                </td>
              </tr>
            ) : (
              <tr key={i}>
                <th scope="row">{c.words?.what ?? c.target.kind}</th>
                <td data-label="Now">{c.words?.before ?? String(c.before)}</td>
                <td data-label="After">{c.words?.after ?? String(c.after)}</td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Where the card's evidence opens (QC-h6-19, H-15): its finding, and the conversations, schedule, work or map it names. */
function EvidenceLinks({ s }: { s: Suggestion }) {
  const links = evidenceLinksFrom(s.card.evidence, {}, s.kind === 'deny_rule');
  if (s.finding_id) links.unshift({ to: `/hall/findings#${s.finding_id}`, label: 'The finding' });
  if (!links.length) return null;
  return (
    <span className="health-links small">
      {' '}
      {links.map((l, i) => (
        <span key={l.to + i}>
          {i ? ' · ' : ''}
          <Link to={l.to}>{l.label}</Link>
        </span>
      ))}
    </span>
  );
}

/** What was measured, over exactly which spans (QC-h6-15, -19): the week before Apply and the watch after it. */
function Measured({ s }: { s: Suggestion }) {
  const c = s.card;
  const m = s.measured!;
  const b = s.baseline;
  const noun = ({ pair_loops: 'loop', agent_failures: 'failure', schedule_runs: 'run' } as Record<string, string>)[c.measure.metric] ?? 'event';
  const words = c.measure.words.charAt(0).toUpperCase() + c.measure.words.slice(1);
  const span = (r: Reading | null | undefined) =>
    r?.from_ms !== undefined && r.to_ms !== undefined ? (
      <>
        <Time value={iso(r.from_ms)} abs /> to <Time value={iso(r.to_ms)} abs />
      </>
    ) : (
      'the week'
    );
  return (
    <>
      <p>
        {`${words}: before, ${fmt(c.measure.metric, b?.value)}; after, ${fmt(c.measure.metric, m.value)}.`}{' '}
        {m.insufficient ? 'Not enough to tell: there was nothing to measure in one of the two spans.' : s.result ? `${RESULT[s.result]!.label}.` : ''}
        {m.undelivered ? ` ${count(m.undelivered, 'message')} to it weren’t picked up at all.` : ''}
      </p>
      <p className="muted small">
        Before: {span(b)}
        {b?.count !== undefined ? ` (${count(b.count, noun)})` : ''}. After: {span(m)}
        {m.count !== undefined ? ` (${count(m.count, noun)})` : ''}. Approximate, from your Square’s own record.
      </p>
    </>
  );
}

export function SuggestionCard({ s, page, onChanged }: { s: Suggestion; page: Pick<Page, 'plans_available' | 'bench_available'>; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const c = s.card;
  const act = (a: 'apply' | 'undo' | 'snooze' | 'never' | 'bench', done: string) => void run(a, async () => (await api.post(`/hall/suggestions/${s.id}`, { act: a }), onChanged()), done);
  const needsPlan = !!c.plan && !page.plans_available;
  return (
    <article className="card improve-card" id={s.id} aria-labelledby={`${s.id}-h`}>
      <div className="health-head">
        <Badge tone="info">{`Layer ${s.layer}: ${LAYERS[s.layer] ?? ''}`}</Badge>
        {s.source === 'analyst' ? <Badge tone={s.tested ? 'ok' : 'warn'}>{s.tested ? 'Tested on the bench' : 'Untested idea'}</Badge> : null}
        {s.measured?.insufficient ? <Badge tone="neutral">Not enough to tell</Badge> : s.result ? <Badge tone={RESULT[s.result]!.tone}>{RESULT[s.result]!.label}</Badge> : null}
        <span className="muted small">
          <Time value={iso(s.created_ms)} />
        </span>
      </div>
      <h2 id={`${s.id}-h`} className="improve-suggest">
        {c.suggest}
      </h2>
      <dl className="improve-parts">
        <dt>What the Hall saw</dt>
        <dd>
          {c.saw}
          <EvidenceLinks s={s} />
        </dd>
        <dt>The exact change</dt>
        <dd>
          {c.changes.length && !c.plan ? <ChangeRows changes={c.changes} /> : c.plan ? <p>{needsPlan ? 'A change to a plan. Plans come with TensorHall’s Shape round: this can be applied once they are in.' : <>No plan in force can make this one by itself: make it in the plan editor (<Link to="/hall/plans">Plans</Link>), then press “I’ve done it”. That only records it; nothing changes from this card.</>}</p> : c.instruction ? <p>{c.instruction.text}</p> : null}
          {c.instruction ? (
            <p>
              <Link to={c.instruction.link}>{c.instruction.label}</Link>
            </p>
          ) : null}
          {c.brief ? (
            <details className="improve-brief">
              <summary>The brief for the script</summary>
              <pre>{c.brief}</pre>
            </details>
          ) : null}
        </dd>
        <dt>Why this layer</dt>
        <dd>{c.why}</dd>
        <dt>How the Hall will know</dt>
        <dd>
          {(s.state === 'measured' || s.state === 'undone') && s.measured ? (
            <Measured s={s} />
          ) : s.state === 'applied' ? (
            `It is watching ${c.measure.words} for a week, or until ${count(10, 'event')} have happened (before: ${fmt(c.measure.metric, s.baseline?.value)}).`
          ) : (
            `It watches ${c.measure.words.replace(/, a week after$/, '')} for a week after you apply it, and tells you whether it got better.`
          )}
        </dd>
      </dl>
      <div className="health-actions">
        {s.state === 'new' || s.state === 'snoozed' ? (
          <>
            <Button size="sm" variant="primary" busy={busy === 'apply'} disabled={needsPlan} onClick={() => act('apply', c.changes.length && !c.plan ? 'Applied. The Hall watches whether it works.' : 'Noted as done. The Hall watches whether it works.')}>
              {c.changes.length && !c.plan ? (c.brief ? 'The script is in place: pause the routine' : 'Apply') : 'I’ve done it'}
            </Button>
            {s.state === 'new' ? (
              <>
                <Button size="sm" busy={busy === 'bench'} disabled={!page.bench_available} onClick={() => act('bench', 'On the bench.')}>
                  Try it on the bench first
                </Button>
                <Button size="sm" variant="ghost" busy={busy === 'snooze'} onClick={() => act('snooze', 'Not now: it comes back in 30 days.')}>
                  Not now
                </Button>
                <Button size="sm" variant="ghost" busy={busy === 'never'} onClick={() => act('never', 'The Hall won’t suggest this kind of change for this again.')}>
                  Never
                </Button>
              </>
            ) : (
              <span className="muted small">{s.snooze_until_ms ? <>Back on <Time value={iso(s.snooze_until_ms)} abs />.</> : null}</span>
            )}
          </>
        ) : null}
        {s.can_undo ? (
          <Button size="sm" variant={s.result === 'worse' ? 'primary' : 'secondary'} icon="undo" busy={busy === 'undo'} onClick={() => act('undo', 'Undone. Anything changed since, or still needed by an anti-job, was left as it is.')}>
            {s.result === 'worse' ? 'It made things worse: undo it' : 'Undo'}
          </Button>
        ) : null}
        {s.state === 'undone' ? <span className="muted small">Undone.</span> : null}
        {s.state === 'never' ? <span className="muted small">Never again for this.</span> : null}
      </div>
      {s.state === 'new' && !page.bench_available ? <p className="muted small">The bench comes with TensorHall’s Prove round: you’ll be able to try a change there first.</p> : null}
    </article>
  );
}

const TABS: { id: 'new' | 'applied' | 'snoozed' | 'never'; label: string }[] = [
  { id: 'new', label: 'New' },
  { id: 'applied', label: 'Applied' },
  { id: 'snoozed', label: 'Not now' },
  { id: 'never', label: 'Never' },
];

export function HallSuggestions() {
  const loc = useLocation();
  const state = (TABS.map((t) => t.id) as string[]).includes(loc.query.get('state') ?? '') ? (loc.query.get('state') as (typeof TABS)[number]['id']) : 'new';
  const q = useApi<Page>(`/hall/suggestions${qs({ state })}`);
  const n = (id: (typeof TABS)[number]['id']) => (!q.data ? undefined : id === 'applied' ? q.data.counts.applied + q.data.counts.measured + q.data.counts.undone : q.data.counts[id]);
  return (
    <div className="page hall">
      <div className="page-head">
        <div>
          <h1>Suggestions</h1>
          <p className="muted">What the Hall suggests from what it found, each as the exact change. Nothing is applied unless you apply it, and the Hall then measures whether it worked.</p>
        </div>
      </div>
      {q.data ? <OpenedSuggestion shown={q.data.suggestions.map((s) => s.id)} page={q.data} onChanged={q.reload} /> : null}
      <Tabs label="Which suggestions" tabs={TABS.map((t) => ({ id: t.id, label: n(t.id) === undefined ? t.label : `${t.label} (${n(t.id)})` }))} value={state} onChange={(v) => navigate(withQuery(loc, { state: v === 'new' ? null : v }), { replace: true })} />
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the suggestions" />
      ) : !q.data ? (
        <Skeleton lines={8} />
      ) : !q.data.suggestions.length ? (
        <Empty icon="sparkles" title={state === 'new' ? 'No suggestions' : 'Nothing here'}>
          {state === 'new' ? 'When the Hall finds something it can suggest a change for, it shows here.' : state === 'applied' ? 'Suggestions you apply show here, with whether they worked.' : state === 'snoozed' ? 'Suggestions you put off for now show here until they come back.' : 'Kinds of suggestion you said never to show here.'}
        </Empty>
      ) : (
        <>
          {q.data.suggestions.map((s) => (
            <SuggestionCard key={s.id} s={s} page={q.data!} onChanged={q.reload} />
          ))}
          {q.data.next ? <MoreSuggestions state={state} before={q.data.next} page={q.data} /> : null}
        </>
      )}
    </div>
  );
}

/** The next page of a tab, when asked for (QC-h6-18), and after it the next. */
function MoreSuggestions({ state, before, page }: { state: string; before: string; page: Page }) {
  const [open, setOpen] = useState(false);
  const q = useApi<Page>(open ? `/hall/suggestions${qs({ state, before })}` : null);
  if (!open)
    return (
      <p>
        <Button size="sm" onClick={() => setOpen(true)}>
          Show more
        </Button>
      </p>
    );
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} what="more suggestions" />;
  if (!q.data) return <Skeleton lines={3} />;
  return (
    <>
      {q.data.suggestions.map((s) => (
        <SuggestionCard key={s.id} s={s} page={page} onChanged={q.reload} />
      ))}
      {q.data.next ? <MoreSuggestions state={state} before={q.data.next} page={page} /> : null}
    </>
  );
}

const hashId = () => (/^#(hsg_[0-9a-z]{9}[0-9a-f]{16})$/.exec(window.location.hash)?.[1] ?? null);

/** A card opened by its link (from a finding, the Overview or Today) that this tab's page doesn't show: shown on its own. */
function OpenedSuggestion({ shown, page, onChanged }: { shown: string[]; page: Page; onChanged: () => void }) {
  const [id, setId] = useState(hashId);
  useEffect(() => {
    const on = () => setId(hashId());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const missing = !!id && !shown.includes(id);
  const q = useApi<{ suggestion: Suggestion }>(missing ? `/hall/suggestions/${id}` : null);
  if (!missing || !q.data) return null;
  return (
    <section aria-label="The suggestion you opened">
      <h2 className="small muted">The suggestion you opened</h2>
      <SuggestionCard
        s={q.data.suggestion}
        page={page}
        onChanged={() => {
          q.reload();
          onChanged();
        }}
      />
    </section>
  );
}

/** The Overview's newest suggestions. */
export function NewestSuggestions() {
  const q = useApi<Page>(`/hall/suggestions${qs({ state: 'new', limit: 3 })}`, { pollMs: 120_000 });
  if (!q.data || !q.data.suggestions.length) return null;
  const d = q.data;
  return (
    <section className="card hall-sentences" aria-labelledby="hall-sugg-h">
      <h2 id="hall-sugg-h">Suggestions</h2>
      <p>
        The Hall has <strong>{count(d.counts.new, 'suggestion')}</strong> for you. The newest:
      </p>
      <ul className="see-looks hall-newest">
        {d.suggestions.map((s) => (
          <li key={s.id}>
            {s.card.saw} <Link to={`/hall/suggestions#${s.id}`}>{s.card.suggest}</Link> <span className="muted small">({LAYERS[s.layer]})</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
