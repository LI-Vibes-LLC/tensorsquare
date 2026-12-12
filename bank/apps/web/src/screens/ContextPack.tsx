import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Empty, ReviewBadge, Time, useToast } from '../components/ui';
import { plural, shortDate } from '../format';
import { Link } from '../router';
import './pack.css';

// Ask → Context pack: the bundle an app gets from TensorBank's context tool for a task, built here as the
// owner's own apps would see it, so the owner can check what would be handed over before an app asks.

interface PackItem {
  record_id: string;
  title: string;
  type: string;
  kind: string;
  project: string | null;
  source: string;
  written_by: string;
  date: string | null;
  updated_at: string;
  status: 'current' | 'superseded' | 'archived' | 'expired';
  review_state: string;
  freshness: number;
  freshness_class: string;
  freshness_uncertain: boolean;
  stale?: boolean;
  excerpt: string;
  cut: boolean;
}

interface Pack {
  task: string;
  as_of: string | null;
  generated_at: string;
  notice: string;
  budget_chars: number;
  used_chars: number;
  items: PackItem[];
  omitted: number;
  collection: { source: string; last_received_at: string | null }[];
}

const SIZES = [
  { chars: 6000, label: 'Small (6,000 characters)' },
  { chars: 12000, label: 'Standard (12,000 characters)' },
  { chars: 24000, label: 'Large (24,000 characters)' },
  { chars: 60000, label: 'Largest (60,000 characters)' },
];

const STATUS_TONE: Record<PackItem['status'], 'ok' | 'warn' | 'neutral' | 'err'> = { current: 'ok', superseded: 'warn', archived: 'neutral', expired: 'err' };
const CLASS_LABEL: Record<string, string> = { transient: 'fades fast', ordinary: 'ordinary', durable: "doesn't fade" };

const today = () => new Date().toISOString().slice(0, 10);

export function ContextPackPanel() {
  // ?task=… (and ?project=…) prefill the form and build at once, so a pack can be linked to.
  const [initial] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return { task: p.get('task')?.slice(0, 500) ?? '', project: p.get('project')?.slice(0, 80) ?? '' };
  });
  const [task, setTask] = useState(initial.task);
  const [project, setProject] = useState(initial.project);
  const [asOf, setAsOf] = useState('');
  const [size, setSize] = useState(12000);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ pack: Pack; text: string; project: string } | null>(null);
  const toast = useToast();

  const build = async () => {
    const t = task.trim();
    if (!t) return;
    setBusy(true);
    setError(undefined);
    try {
      const out = await api.post<{ pack: Pack; text: string }>('/context-pack', {
        task: t,
        ...(project.trim() ? { project: project.trim() } : {}),
        ...(asOf ? { as_of: asOf } : {}),
        max_chars: size,
      });
      setResult({ ...out, project: project.trim() });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (initial.task.trim()) void build();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast('ok', 'Context pack copied as text'),
      () => toast('err', 'Copy failed. Open "Show as text" and copy it manually.'),
    );

  return (
    <>
      <form
        className="ask-box card pack-form"
        onSubmit={(e) => {
          e.preventDefault();
          void build();
        }}
      >
        <label className="sr-only" htmlFor="pack-task">
          Task
        </label>
        <textarea
          id="pack-task"
          rows={2}
          maxLength={500}
          placeholder="Describe a task, as an app would: draft the Lantern launch update, plan next week's Tide work…"
          value={task}
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void build();
            }
          }}
          autoFocus
        />
        <div className="pack-options">
          <label className="field">
            <span>Project (optional)</span>
            <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} placeholder="Any project" />
          </label>
          <label className="field">
            <span>As of (optional)</span>
            <input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value)} />
          </label>
          <label className="field">
            <span>Size</span>
            <select value={size} onChange={(e) => setSize(Number(e.target.value))}>
              {SIZES.map((s) => (
                <option key={s.chars} value={s.chars}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="ask-actions">
          <span className="muted small">Ctrl+Enter to build · nothing is sent anywhere</span>
          <Button variant="primary" type="submit" icon="layers" busy={busy} disabled={!task.trim()}>
            Build pack
          </Button>
        </div>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
      </form>

      {result ? (
        <PackView pack={result.pack} text={result.text} project={result.project} onCopy={() => void copy(result.text)} />
      ) : (
        <Empty icon="layers" title="See what an app would be given">
          When ChatGPT, Claude or a bot starts a task, it can ask TensorBank for a context pack: the records that matter, each with its citation, status and freshness, under a size
          budget. Describe a task above to see the pack it would get. Bots with narrower access get less.
        </Empty>
      )}
    </>
  );
}

function PackView({ pack, text, project, onCopy }: { pack: Pack; text: string; project: string; onCopy: () => void }) {
  const pct = pack.budget_chars ? Math.min(100, Math.round((pack.used_chars / pack.budget_chars) * 100)) : 0;
  return (
    <div className="pack-layout" aria-live="polite">
      <section className="pack-main" aria-label="Records in the pack">
        <h2 className="section-label">Records in the pack ({pack.items.length})</h2>
        {pack.items.length === 0 ? (
          <Empty icon="search" title="Nothing relevant found">
            No records match this task{project ? ` in ${project}` : ''}. An app would get only the notice. Try other words or another project.
          </Empty>
        ) : (
          <ol className="pack-items">
            {pack.items.map((it, i) => (
              <li key={it.record_id}>
                <PackCard item={it} rank={i + 1} />
              </li>
            ))}
          </ol>
        )}
        {pack.omitted ? (
          <p className="pack-omitted small">
            <Icon name="info" size={14} /> {plural(pack.omitted, 'more relevant record')} left out to stay within the size. An app can still search or fetch them.
          </p>
        ) : null}
      </section>

      <aside className="pack-side">
        <section className="card pack-summary">
          <div className="pack-task">{pack.task}</div>
          <div className="muted small pack-sub">
            {[project || 'All projects', pack.as_of ? `as of ${shortDate(pack.as_of)}` : 'as of now'].join(' · ')} · built <Time value={pack.generated_at} />
          </div>
          <div className="pack-budget">
            <div className="pack-budget-row">
              <span>Size used</span>
              <span>
                <strong>{pack.used_chars.toLocaleString()}</strong> / {pack.budget_chars.toLocaleString()} characters
              </span>
            </div>
            <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={pack.budget_chars} aria-valuenow={pack.used_chars} aria-label="Size used">
              <span style={{ width: `${pct}%` }} className={pct >= 95 ? 'meter-warn' : undefined} />
            </div>
            <div className="muted small">
              {plural(pack.items.length, 'record')} · {pct}% of the budget
              {pack.omitted ? ` · ${pack.omitted} left out` : ''}
            </div>
          </div>
          <Button variant="primary" icon="copy" className="full" onClick={onCopy}>
            Copy as text
          </Button>
          <details className="pack-text">
            <summary className="muted small">Show as text</summary>
            <pre className="cmd">{text}</pre>
          </details>
        </section>

        <section className="card pack-notice">
          <h3>
            <Icon name="shield" size={14} /> Notice at the top
          </h3>
          <p>{pack.notice}</p>
        </section>

        <section className="card pack-collection">
          <h3>
            <Icon name="clock" size={14} /> How current the sources are
          </h3>
          {pack.collection.length ? (
            <ul className="plain-list">
              {pack.collection.map((c) => (
                <li key={c.source}>
                  <span className="mono">{c.source}</span>
                  <span className="muted small">{c.last_received_at ? <>last received <Time value={c.last_received_at} /></> : 'nothing received yet'}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">No sources in this pack.</p>
          )}
          <p className="muted small pack-collection-note">The newest a record in the pack can be, source by source.</p>
        </section>
      </aside>
    </div>
  );
}

function PackCard({ item, rank }: { item: PackItem; rank: number }) {
  const [open, setOpen] = useState(false);
  const long = item.excerpt.length > 320 || item.excerpt.split('\n').length > 5;
  return (
    <article className="pack-item">
      <div className="pack-item-head">
        <span className="evidence-rank">{rank}</span>
        <Link to={`/library?r=${encodeURIComponent(item.record_id)}`} className="pack-item-title">
          {item.title}
        </Link>
        <Badge tone={STATUS_TONE[item.status] ?? 'neutral'}>{item.status}</Badge>
        {item.stale ? (
          <Badge tone="warn" icon="alert">
            sources changed
          </Badge>
        ) : null}
      </div>
      <div className="pack-item-meta">
        <code className="pack-cite" title="The citation an app uses for this record">
          {item.record_id}
        </code>
        <Freshness item={item} />
        <span className="muted small">{item.date ? shortDate(item.date) : 'undated'}</span>
        {item.project ? <span className="meta-pill">{item.project}</span> : null}
        <span className="meta-pill">{item.type}</span>
        <span className="muted small">
          {item.source} · by {item.written_by}
        </span>
        {item.review_state !== 'confirmed' ? <ReviewBadge state={item.review_state} /> : null}
      </div>
      <p className={open || !long ? 'pack-excerpt' : 'pack-excerpt clamped'}>{item.excerpt}</p>
      <div className="pack-item-foot">
        {item.cut ? <span className="muted small">Excerpt; the full record is longer.</span> : null}
        {long ? (
          <button type="button" className="link-btn small" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? 'Show less' : 'Show more'}
          </button>
        ) : null}
      </div>
    </article>
  );
}

function Freshness({ item }: { item: PackItem }) {
  if (item.freshness_uncertain) {
    return (
      <span className="pack-fresh unknown" title="This record has no reliable date, so its freshness is a guess">
        <Icon name="clock" size={12} /> date unknown
      </span>
    );
  }
  const pct = Math.round(item.freshness * 100);
  const tone = pct >= 66 ? 'ok' : pct >= 33 ? 'warn' : 'err';
  const cls = CLASS_LABEL[item.freshness_class] ?? item.freshness_class;
  return (
    <span className={`pack-fresh tone-${tone}`} title={`Freshness ${pct}% (${cls}). Older records count for less in ranking.`}>
      <span className="pack-fresh-bar" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </span>
      {pct}% fresh · {cls}
    </span>
  );
}
