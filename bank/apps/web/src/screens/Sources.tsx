import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { googleOffered } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)

type Mode = 'collect' | 'paused' | 'off';
type Privacy = 'normal' | 'sensitive' | 'owner-only';
type Decay = 'transient' | 'ordinary' | 'durable';

interface Rule {
  source: string;
  mode: Mode;
  interval_minutes: number | null;
  include: string[];
  exclude: string[];
  default_project: string | null;
  tags: string[];
  privacy: Privacy;
  review: 'unreviewed' | 'confirmed';
  min_chars: number;
  /** How fast its records age in ranking; null = TensorBank's default for the source. */
  decay_class: Decay | null;
  last_run_at: string | null;
}

const DECAY_SUMMARY: Record<Decay, string> = { transient: 'fades fast', ordinary: 'ordinary freshness', durable: "doesn't fade" };

interface Source {
  source: string;
  label: string;
  kind: 'collector' | 'google' | 'service' | 'import' | 'app' | 'bot' | 'other';
  records: number;
  last_at: string | null;
  scheduled: boolean;
  min_interval: number | null;
  interval_minutes: number | null;
  next_run_at: string | null;
  rule: Rule;
}

const KIND_LABEL: Record<Source['kind'], string> = {
  collector: 'Collected from this PC',
  google: 'Google',
  service: 'Online services',
  import: 'Uploads and imports',
  app: 'Saved by your apps',
  bot: 'Saved by bots',
  other: 'Other',
};

const MODE_TONE: Record<Mode, 'ok' | 'warn' | 'neutral'> = { collect: 'ok', paused: 'warn', off: 'neutral' };

function every(minutes: number | null): string {
  if (minutes === null) return '';
  if (minutes % 1440 === 0) return `every ${plural(minutes / 1440, 'day')}`;
  if (minutes % 60 === 0) return `every ${plural(minutes / 60, 'hour')}`;
  return `every ${minutes} minutes`;
}

/** Sources: what each source of records brings and the rule it follows. */
export function Sources() {
  const q = useApi<{ sources: Source[] }>('/sources');
  // ?rules=<source> opens that source's rules (a link from elsewhere).
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get('rules'));
  const sources = (q.data?.sources ?? []).filter((s) => s.kind !== 'google' || googleOffered()); // TensorSquare fork (docs/fork-ledger.md)
  const groups = (Object.keys(KIND_LABEL) as Source['kind'][]).map((kind) => ({ kind, items: sources.filter((s) => s.kind === kind) })).filter((g) => g.items.length);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Sources</h1>
          <p className="muted">
            Where records come from, and the rule each follows: whether it is collected, which projects, how often it runs, and what new records start with. Rules apply on the
            server as items arrive, whoever sends them.
          </p>
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={8} /> : null}
      {groups.map((g) => (
        <section key={g.kind} className="card">
          <div className="card-head">
            <h2>{KIND_LABEL[g.kind]}</h2>
          </div>
          <ul className="plain-list sources-list">
            {g.items.map((s) => (
              <li key={s.source}>
                <div className="row-gap source-row">
                  <span className="grow">
                    <strong>{s.label}</strong> <code className="muted small">{s.source}</code>
                  </span>
                  <Badge tone={MODE_TONE[s.rule.mode]}>{s.rule.mode === 'collect' ? 'collected' : s.rule.mode}</Badge>
                  {s.scheduled ? <span className="muted small">{every(s.interval_minutes)}</span> : null}
                  <span className="muted small">
                    {plural(s.records, 'record')}
                    {s.last_at ? (
                      <>
                        {' '}
                        · last <Time value={s.last_at} />
                      </>
                    ) : null}
                  </span>
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => setOpen(open === s.source ? null : s.source)} aria-expanded={open === s.source}>
                    Rules
                  </Button>
                </div>
                {summary(s) ? <p className="muted small source-summary">{summary(s)}</p> : null}
                {open === s.source ? <RuleEditor key={s.source} source={s} onSaved={q.reload} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function summary(s: Source): string {
  const r = s.rule;
  const parts: string[] = [];
  if (r.include.length) parts.push(`only ${r.include.join(', ')}`);
  if (r.exclude.length) parts.push(`not ${r.exclude.join(', ')}`);
  if (r.min_chars) parts.push(`at least ${r.min_chars} characters`);
  if (r.default_project) parts.push(`project ${r.default_project} when none`);
  if (r.tags.length) parts.push(`tagged ${r.tags.join(', ')}`);
  if (r.privacy !== 'normal') parts.push(r.privacy === 'owner-only' ? 'owner-only (bots never read)' : 'sensitive');
  if (r.review === 'confirmed') parts.push('confirmed on arrival');
  if (r.decay_class) parts.push(DECAY_SUMMARY[r.decay_class]);
  return parts.join(' · ');
}

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

function RuleEditor({ source, onSaved }: { source: Source; onSaved: () => void }) {
  const r = source.rule;
  const toast = useToast();
  const [mode, setMode] = useState<Mode>(r.mode);
  const [interval, setInterval] = useState(String(source.interval_minutes ?? ''));
  const [include, setInclude] = useState(r.include.join('\n'));
  const [exclude, setExclude] = useState(r.exclude.join('\n'));
  const [project, setProject] = useState(r.default_project ?? '');
  const [tags, setTags] = useState(r.tags.join(', '));
  const [privacy, setPrivacy] = useState<Privacy>(r.privacy);
  const [review, setReview] = useState(r.review);
  const [minChars, setMinChars] = useState(String(r.min_chars));
  const [decay, setDecay] = useState<Decay | ''>(r.decay_class ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => setMode(r.mode), [r.mode]);
  const projectRules = source.kind === 'collector' || source.kind === 'service' || source.kind === 'other';
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/sources/${encodeURIComponent(source.source)}`, {
        mode,
        ...(source.scheduled ? { interval_minutes: interval.trim() ? Number(interval) : null } : {}),
        include: lines(include),
        exclude: lines(exclude),
        default_project: project.trim() || null,
        tags: tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        privacy,
        review,
        min_chars: Number(minChars) || 0,
        decay_class: decay || null,
      });
      toast('ok', 'Rules saved');
      onSaved();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="source-editor"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="grid-2">
        <label className="field">
          <span>Collect</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
            <option value="collect">Collected</option>
            <option value="paused">Paused (held, sent again when collected)</option>
            <option value="off">Off (not stored)</option>
          </select>
        </label>
        {source.scheduled ? (
          <label className="field">
            <span>Run every (minutes)</span>
            <input type="number" min={source.min_interval ?? 5} max={10080} value={interval} onChange={(e) => setInterval(e.target.value)} placeholder="15" />
            <span className="muted small">
              At most every {source.min_interval} minutes.
              {source.next_run_at && mode === 'collect' ? (
                <>
                  {' '}
                  Next run about <Time value={source.next_run_at} />.
                </>
              ) : null}
            </span>
          </label>
        ) : null}
        {projectRules ? (
          <>
            <label className="field">
              <span>Only these projects (one per line; * and ? wildcards; (none) for no project)</span>
              <textarea rows={3} value={include} onChange={(e) => setInclude(e.target.value)} placeholder={'Orbit*\nTensorBank'} />
            </label>
            <label className="field">
              <span>Never these projects</span>
              <textarea rows={3} value={exclude} onChange={(e) => setExclude(e.target.value)} placeholder={'scratch*\nSystem32'} />
            </label>
            <label className="field">
              <span>Smallest kept (characters)</span>
              <input type="number" min={0} max={100000} value={minChars} onChange={(e) => setMinChars(e.target.value)} />
            </label>
          </>
        ) : null}
        <label className="field">
          <span>Project when none is given</span>
          <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} />
        </label>
        <label className="field">
          <span>Tags for new records (comma-separated)</span>
          <input value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>
        <label className="field">
          <span>Privacy of new records</span>
          <select value={privacy} onChange={(e) => setPrivacy(e.target.value as Privacy)}>
            <option value="normal">Normal (as policies allow)</option>
            <option value="sensitive">Tagged sensitive</option>
            <option value="owner-only">Owner-only (your apps only; bots never)</option>
          </select>
        </label>
        {source.source === 'manual' || source.source === 'chatgpt-memory' ? (
          <p className="muted small">New records arrive confirmed: you wrote them, or chose them in the import.</p>
        ) : (
          <label className="field">
            <span>New records arrive</span>
            <select value={review} onChange={(e) => setReview(e.target.value as 'unreviewed' | 'confirmed')}>
              <option value="unreviewed">Unreviewed (in the review queue)</option>
              <option value="confirmed">Confirmed</option>
            </select>
          </label>
        )}
        <label className="field">
          <span>Freshness</span>
          <select value={decay} onChange={(e) => setDecay(e.target.value as Decay | '')}>
            <option value="">Default</option>
            <option value="transient">Fades fast (14 days)</option>
            <option value="ordinary">Ordinary (90 days)</option>
            <option value="durable">Doesn't fade</option>
          </select>
          <span className="muted small">How quickly this source's records count as old in search ranking; a record can override it.</span>
        </label>
      </div>
      {source.kind === 'google' && googleOffered() ? (
        <p className="muted small">
          <Icon name="info" /> Which labels, folders and calendars are collected is chosen in <Link to="/import">Import › Google</Link>.
        </p>
      ) : null}
      <div className="row-gap end">
        <Button type="submit" variant="primary" size="sm" busy={busy}>
          Save rules
        </Button>
      </div>
    </form>
  );
}
