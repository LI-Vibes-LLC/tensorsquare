import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { Link, navigate, useLocation } from '@tensorsquare/shell';
import { api } from '../api';
import { useAction, useApi, type Query } from '../hooks';
import { Crumbs } from '../components/Wayfinding';
import { focusResult, focusWhenDrawn } from '../destinations';
import { forgetWaiting } from '../waiting';

// Publish (Public Feeds, S0; server: feeds/feeds.ts). The owner chooses one project, one tag and one bot; each record
// of that bot's with the tag gives one item, its json block, served to anyone at /pub/<slug>.json while the feed is
// live. In manual mode an item is served only once the owner publishes that exact version here (their review). Only the
// owner, here, creates or changes a feed; no agent ever can.

interface FeedView {
  id: string;
  slug: string;
  url: string;
  project: string;
  tag: string;
  bot: { id: string; name: string };
  schema: string;
  mode: 'manual' | 'auto';
  link_hosts: string[];
  state: 'live' | 'paused';
  rev: number;
  counts: { published: number; waiting: number; blocked: number; held: number };
  synced_at: string | null;
  sync_error: string | null;
  created_at: string;
}

interface RecordView {
  record_id: string;
  title: string;
  state: 'published' | 'waiting' | 'blocked' | 'held' | 'ignored';
  reason: string | null;
  version: string | null;
  served_version: string | null;
  served_reviewed: boolean;
  owner_held: boolean;
  updated_at: string;
}

interface Preview {
  version: string;
  title: string;
  item_id: string;
  ok: boolean;
  reason: string | null;
  data: unknown;
}

const STATE_WORDS: Record<RecordView['state'], [string, 'ok' | 'warn' | 'err' | 'neutral' | 'info']> = {
  published: ['Published', 'ok'],
  waiting: ['Waiting for you', 'info'],
  blocked: ['Blocked', 'err'],
  held: ['Held by you', 'neutral'],
  ignored: ['Not this feed’s', 'neutral'],
};

async function copy(text: string, toast: (tone: 'ok' | 'err' | 'info', text: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
    toast('ok', 'The feed’s public address is copied.');
  } catch {
    toast('err', 'Couldn’t copy: select the address and copy it yourself.');
  }
}

export function Publish() {
  const loc = useLocation();
  const id = loc.path.startsWith('/publish/') ? loc.path.slice('/publish/'.length) : null;
  // Keyed by its feed (QC5-1): going from one feed to another (the palette links them directly) starts the page afresh,
  // so nothing typed, opened or said on one feed's page is ever shown under, or saved to, another.
  return id ? <FeedPage key={id} id={id} /> : <FeedList />;
}

function FeedList() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ feeds: FeedView[]; bots: { id: string; name: string }[] }>('/feeds');
  const [slug, setSlug] = useState('');
  const [project, setProject] = useState('');
  const [tag, setTag] = useState('');
  const [botId, setBotId] = useState('');
  const [schema, setSchema] = useState('');
  const [mode, setMode] = useState<'manual' | 'auto'>('manual');
  const [hosts, setHosts] = useState('');
  const hostList = hosts
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  // The form for a new feed is open while there is no feed yet; once there is one, it opens from New feed.
  const [adding, setAdding] = useState(false);
  const none = q.data?.feeds.length === 0;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Publish</h1>
          <p className="muted">
            Public feeds: you choose a narrow set of TensorBank records, and anyone can read the JSON inside them at a public address. Only the json block of each record is served, never its title,
            text or tags. A feed starts paused, and nothing is public until you make it live.
          </p>
        </div>
        {q.data && !none && !adding ? (
          <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
            New feed
          </Button>
        ) : null}
      </div>
      {q.error ? (
        <>
          <ErrorBox error={q.error} onRetry={() => q.reload()} what="your public feeds" />
          <div className="gap" />
        </>
      ) : null}
      {!q.data ? (
        q.error ? null : <Skeleton lines={3} />
      ) : q.data.feeds.length === 0 ? (
        <Empty icon="globe" title="No feeds yet">
          Make one below. It stays paused until you make it live.
        </Empty>
      ) : (
        q.data.feeds.map((f) => (
          <section className="card" key={f.id}>
            <div className="card-head">
              <h2>
                <Icon name="globe" /> <Link to={`/publish/${f.id}`}>{f.slug}</Link>
              </h2>
              <div className="composer-row">
                <Badge tone={f.state === 'live' ? 'ok' : 'neutral'}>{f.state === 'live' ? 'Live' : 'Paused'}</Badge>
                <Badge tone="neutral">{f.mode === 'manual' ? 'You review each version' : 'Automatic'}</Badge>
                {f.counts.waiting > 0 && <Badge tone="info">{f.counts.waiting} waiting for you</Badge>}
                {f.counts.blocked > 0 && <Badge tone="err">{f.counts.blocked} blocked</Badge>}
                {f.sync_error && <Badge tone="warn" title={f.sync_error}>TensorBank not read</Badge>}
              </div>
            </div>
            <p className="small">
              {f.bot.name}’s records in <strong>{f.project}</strong> tagged <code>{f.tag}</code> · {f.counts.published} published
            </p>
            <p className="small muted">
              <code>{f.url}</code>{' '}
              <Button size="sm" icon="copy" onClick={() => void copy(f.url, toast)}>
                Copy
              </Button>
            </p>
            {/* The way on, named for what waits there: its records, where each version is previewed and published. */}
            <div className="composer-row feed-open">
              <Link to={`/publish/${f.id}`} className={f.counts.waiting > 0 ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'} aria-label={f.counts.waiting > 0 ? `Review ${f.counts.waiting} waiting in ${f.slug}` : `Open its records: ${f.slug}`}>
                <Icon name="eye" size={14} /> {f.counts.waiting > 0 ? `Review ${f.counts.waiting} waiting` : 'Open its records'}
              </Link>
              {f.counts.waiting > 0 && f.mode === 'manual' ? <span className="muted small">Nothing new is public until you publish it there.</span> : null}
            </div>
          </section>
        ))
      )}
      {none || adding ? (
      <>
      <div className="gap" />
      <section className="card" id="new-feed">
        <div className="card-head">
          <h2>
            <Icon name="plus" /> New feed
          </h2>
          {none ? null : (
            <Button size="sm" variant="ghost" icon="x" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          )}
        </div>
        <p className="small muted">All three must match a record: the project, the tag and the bot that saved it. Making a feed asks you to confirm it’s you.</p>
        <label className="field">
          <span>Name (in the public address)</span>
          <input value={slug} maxLength={40} onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="release-watch-raw" />
        </label>
        <label className="field">
          <span>Project</span>
          <input value={project} maxLength={80} onChange={(e) => setProject(e.target.value)} placeholder="Release Watch Notes" />
        </label>
        <label className="field">
          <span>Tag</span>
          <input value={tag} maxLength={40} onChange={(e) => setTag(e.target.value)} placeholder="feed/release-watch-raw" />
        </label>
        <label className="field">
          <span>Bot</span>
          <select value={botId} onChange={(e) => setBotId(e.target.value)}>
            <option value="">Choose…</option>
            {(q.data?.bots ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        {/* What the schema is for, in plain words, and a whole example to start from: nobody has to know JSON Schema to
            make a first feed. The field, what the Square accepts and how it checks are unchanged. */}
        <label className="field">
          <span>What every item must contain (the feed’s schema)</span>
          <textarea rows={schema ? 10 : 4} value={schema} aria-describedby="feed-schema-says" onChange={(e) => setSchema(e.target.value)} placeholder="Start from the example below, or paste your own." style={{ fontFamily: 'monospace', fontSize: 12 }} />
        </label>
        <p className="field-hint feed-schema-says" id="feed-schema-says">
          The list of fields a record’s data must have (a title, a date…) and what kind each is. Your Square publishes only records that pass it, so nothing half-written goes public. It is written as JSON Schema (draft 2020-12).
        </p>
        <div className="composer-row feed-schema-do">
          <Button size="sm" icon="file" disabled={schema.trim() === SCHEMA_EXAMPLE.trim()} onClick={() => setSchema(SCHEMA_EXAMPLE)}>
            {schema.trim() ? 'Replace with the example' : 'Start from an example'}
          </Button>
          <span className="small muted">A title, a date, a summary and links: rename the fields to match what your bot saves.</span>
        </div>
        <label className="field">
          <span>Or load the schema from a file</span>
          <input
            type="file"
            accept=".json,application/json"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void file.text().then(setSchema);
            }}
          />
        </label>
        <label className="field">
          <span>Hosts links may point to (others are refused), separated by spaces or commas</span>
          <input value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder="x.com openai.com anthropic.com" />
        </label>
        <div className="checks">
          <label>
            <input type="radio" checked={mode === 'manual'} onChange={() => setMode('manual')} /> You review each version before it is published
          </label>
          <label>
            <input type="radio" checked={mode === 'auto'} onChange={() => setMode('auto')} /> Publish every version that passes the rules
          </label>
        </div>
        <Button
          variant="primary"
          icon="plus"
          busy={busy === 'add'}
          disabled={!slug || !project.trim() || !tag.trim() || !botId || !schema.trim()}
          onClick={() =>
            void run(
              'add',
              async () => {
                const r = await api.post<{ feed: FeedView }>('/feeds', { slug, project, tag, bot_id: botId, schema, mode, link_hosts: hostList });
                navigate(`/publish/${r.feed.id}`);
              },
              'Feed made. It is paused.',
            )
          }
        >
          Make feed
        </Button>
      </section>
      </>
      ) : null}
    </div>
  );
}

/** A whole schema to start a feed from: four everyday fields, two of them required, nothing else let through. */
const SCHEMA_EXAMPLE = `{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["title", "date"],
  "properties": {
    "title": { "type": "string", "maxLength": 200 },
    "date": { "type": "string" },
    "summary": { "type": "string" },
    "links": { "type": "array", "items": { "type": "string" } }
  },
  "additionalProperties": false
}
`;

/** A name as people read it: "run_date" is "Run date". */
const human = (k: string) => {
  const s = k.replace(/[_-]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** A value that says nothing: none, an empty text, a list or a group with nothing in it. */
const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === '' || (typeof v === 'object' && Object.keys(v as object).length === 0);

/** An item's data laid out to read: each name beside its value on one row, a list's entries numbered. What is empty takes
 * no row of its own: its names are said in one quiet line under the rows ("Empty: Model text, Note"), so nothing is left
 * out and a short item stays short. The same data as the exact JSON, one step away; a link is shown as text, never
 * something to click. */
function Outline({ value, inner = false }: { value: unknown; inner?: boolean }) {
  if (isEmpty(value)) return <span className="outline-empty">none</span>;
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== 'object')) return <>{value.map(String).join(', ')}</>;
    return (
      <ol className="outline-list">
        {value.map((v, i) => (
          <li key={i}>
            <Outline value={v} />
          </li>
        ))}
      </ol>
    );
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const filled = entries.filter(([, v]) => !isEmpty(v));
    const empty = entries.filter(([, v]) => isEmpty(v)).map(([k]) => human(k));
    // A small group of plain values inside another (its counts: opened 9, kept 1) reads on its name's own row.
    if (inner && !empty.length && filled.length <= 5 && filled.every(([, v]) => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 16)))
      return (
        <span className="outline-inline">
          {filled.map(([k, v]) => (
            <span key={k}>
              <span className="outline-inline-name">{human(k)}</span> {typeof v === 'string' ? <Words text={v} /> : String(v)}
            </span>
          ))}
        </span>
      );
    return (
      <>
        {filled.length ? (
          <dl className="outline">
            {filled.map(([k, v]) => (
              <div key={k}>
                <dt>{human(k)}</dt>
                <dd>
                  <Outline value={v} inner />
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {empty.length ? (
          <p className="outline-empties">
            <span className="outline-empties-lead">Empty:</span> {empty.join(', ')}
          </p>
        ) : null}
      </>
    );
  }
  if (typeof value === 'string') return <Words text={value} />;
  return <>{String(value)}</>;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

/** A text value as a person reads it. A date or a time written for machines ("2026-11-13T13:00:00Z") is said in words,
 * once, in UTC as it was written (the value as written is in the exact JSON, and shows on resting on the date); an
 * address wraps after a slash, never in the middle of a name or a number. Everything else is the text itself. */
/** Whether a date or time written for machines names a real moment as written: a real month and day (no 31 February,
 * which Date would quietly roll into March), an hour, minute and second on the clock, an offset that exists. One that
 * doesn't is shown as the text it is, never as a different date. */
function realCalendar(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-](\d{2}):?(\d{2})))?$/.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(2000, mo, 0)).getUTCDate() + (mo === 2 && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? -1 : 0)) return false;
  const within = (v: string | undefined, max: number) => v === undefined || Number(v) <= max;
  return within(m[4], 23) && within(m[5], 59) && within(m[6], 59) && within(m[7], 23) && within(m[8], 59);
}

function Words({ text }: { text: string }) {
  const when = (ISO_DAY.test(text) || ISO_TIME.test(text)) && realCalendar(text) ? new Date(ISO_DAY.test(text) ? `${text}T00:00:00Z` : text) : null;
  if (when && !Number.isNaN(when.getTime())) {
    const said = ISO_DAY.test(text)
      ? when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      : `${when.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })} UTC`;
    return (
      <>
        <time dateTime={text} title={text}>
          {said}
        </time>
        {/* A time's exact value, as written, beside its words (quiet): what the public receives, to the second. */}
        {ISO_DAY.test(text) ? null : <span className="outline-exact">{text}</span>}
      </>
    );
  }
  if (/^https?:\/\/\S+$/.test(text)) {
    const parts = text.split(/(?<=\/)(?=[^/])/);
    return (
      <span className="outline-url">
        {parts.map((p, i) => (
          <span key={i}>
            {i ? <wbr /> : null}
            {p}
          </span>
        ))}
      </span>
    );
  }
  return <>{text}</>;
}

// ---- The website update (server: feeds/dispatch.ts) -------------------------------------------------------------------

interface DispatchResult {
  at: string;
  outcome: 'started' | 'failed' | 'skipped_no_token' | 'token_unreadable' | 'not_readable' | 'withdrawn' | 'off' | 'interrupted';
  status: number | null;
  attempts: number;
  seq: number;
  covers: number;
  note: string | null;
}

interface DispatchView {
  host: string;
  settings: { enabled: boolean; repo: string; workflow: string; ref: string; rev: number };
  token: { stored: boolean; stored_at: string | null };
  pending: { seq: number; seen_at: string; checks: number; sending: boolean; attempts: number; held: 'custody' | null } | null;
  last: DispatchResult | null;
  readable_minutes: number;
}

const http = (status: number | null) => (status ? `HTTP ${status}` : 'no answer');
const tries = (n: number) => (n === 1 ? '1 try' : `${n} tries`);

/** The last request's result, or what is happening now, in plain words: one sentence, with its time. */
function DispatchSays({ v }: { v: DispatchView }) {
  if (v.pending?.held === 'custody') return <>waiting: history couldn’t reach custody, so nothing has been sent yet. It is tried again shortly.</>;
  if (v.pending?.sending) return <>{v.pending.attempts ? `try ${v.pending.attempts} failed; trying again (${v.pending.attempts + 1} of 3)…` : 'starting it now…'}</>;
  if (v.pending) return <>waiting for the feed to show the new item at its public address (since <Time value={v.pending.seen_at} abs />).</>;
  const l = v.last;
  if (!l) return <>{!v.settings.enabled ? 'off: nothing is started.' : v.token.stored ? 'nothing new published since it was set up.' : 'not started yet: no token stored.'}</>;
  const at = <Time value={l.at} abs />;
  switch (l.outcome) {
    case 'started':
      return <>started at {at} ({http(l.status)}).</>;
    case 'failed':
      return (
        <>
          failed: {http(l.status)} after {tries(l.attempts)} at {at}.{l.note ? <> GitHub said: “{l.note}”.</> : null}
        </>
      );
    case 'skipped_no_token':
      return <>skipped at {at}: no token stored.</>;
    case 'token_unreadable':
      return <>skipped at {at}: the stored token couldn’t be opened. Store it again.</>;
    case 'not_readable':
      return <>not started: the new item didn’t show at the public address within {v.readable_minutes} minutes (given up at {at}).</>;
    case 'withdrawn':
      return <>not started: the new item was taken back before it showed ({at}).</>;
    case 'off':
      return <>not started: it is off ({at}).</>;
    case 'interrupted':
      return <>unknown: GitHub’s answer never came back ({at}{l.status ? <>, {http(l.status)} from its gateway</> : null}), or the Square restarted while the request was on its way. It may have started, so it isn’t sent again: check the workflow’s runs on GitHub, and run it there if it didn’t start.</>;
  }
}

/**
 * Website update: when this feed publishes a new item (a record, or a new version), the Square starts a GitHub workflow,
 * once the item shows at the public address. Its token is entered once and never shown again: only when it was stored,
 * Replace and Remove. Storing it, and a new repository, workflow or branch, ask the owner to confirm it's them.
 */
function WebsiteUpdate({ feedId, slug, q }: { feedId: string; slug: string; q: Query<DispatchView> }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [token, setToken] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [edit, setEdit] = useState<{ repo: string; workflow: string; ref: string } | null>(null);
  const v = q.data;
  const s = v?.settings;
  const save = (key: string, change: Record<string, unknown>, done: string) => s && void run(key, async () => (await api.patch(`/feeds/${feedId}/dispatch`, { expected_rev: s.rev, ...change }), q.reload()), done);
  const storeToken = () =>
    void run(
      'token',
      async () => {
        const value = token;
        // Cleared at once, whatever the answer: the field never holds it longer than the request.
        setToken('');
        await api.put(`/feeds/${feedId}/dispatch/token`, { token: value });
        setReplacing(false);
        q.reload();
      },
      replacing ? 'Token replaced.' : 'Token stored.',
    );
  return (
    <section className="card feed-website" id="feed-website" aria-labelledby="feed-website-h">
      <div className="card-head">
        <h2 id="feed-website-h">
          <Icon name="zap" /> Website update
        </h2>
        {s ? <Badge tone={s.enabled && v.token.stored ? 'ok' : 'neutral'}>{!s.enabled ? 'Off' : v.token.stored ? 'On' : 'Needs a token'}</Badge> : null}
      </div>
      {q.error && !v ? <ErrorBox error={q.error} onRetry={() => q.reload()} what="the website update" /> : null}
      {!v || !s ? (
        q.error ? null : <Skeleton lines={2} />
      ) : (
        <>
          <p className="small muted">
            When {slug} publishes a new item, your Square starts the GitHub workflow {s.workflow ? <code>{s.workflow}</code> : '(none chosen)'} in {s.repo ? <code>{s.repo}</code> : '(no repository chosen)'} on{' '}
            <code>{s.ref}</code>, once the item shows at the public address. Taking an item back doesn’t start it. A request GitHub refused, or one known not to have gone, is tried twice more, then shown here as failed. One that may have started (a timeout, or a gateway error) is never sent again: it shows as interrupted, so check the workflow’s runs on GitHub. Either way, run the workflow there if the site must catch up (or let a schedule of your own in that workflow do it).
          </p>
          <p className="small feed-website-says" role="status">
            {v.last?.outcome === 'failed' && !v.pending ? <Icon name="alert" size={14} /> : null} <strong>Last:</strong> <DispatchSays v={v} />
          </p>
          <div className="switch-row">
            <span>{s.enabled ? 'On: a new item starts the workflow.' : 'Off: nothing is started.'}</span>
            <Button size="sm" icon={s.enabled ? 'pause' : 'play'} busy={busy === 'enabled'} onClick={() => save('enabled', { enabled: !s.enabled }, s.enabled ? 'Website update turned off.' : 'Website update turned on.')}>
              {s.enabled ? 'Turn off' : 'Turn on'}
            </Button>
          </div>
          {v.token.stored && !replacing ? (
            <div className="switch-row">
              <span>
                <Icon name="key" size={14} /> Token stored <Time value={v.token.stored_at} abs />. It is never shown again.
              </span>
              <span className="composer-row">
                <Button size="sm" icon="refresh" onClick={() => (setReplacing(true), focusWhenDrawn('feed-website-token'))}>
                  Replace
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  icon="x"
                  busy={busy === 'remove'}
                  onClick={() => {
                    if (window.confirm('Remove the stored GitHub token? Nothing is started until you store one again.')) void run('remove', async () => (await api.del(`/feeds/${feedId}/dispatch/token`), q.reload()), 'Token removed: nothing is started.');
                  }}
                >
                  Remove
                </Button>
              </span>
            </div>
          ) : (
            <form
              className="feed-website-token"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                if (token.trim()) storeToken();
              }}
            >
              <label className="field">
                <span>{replacing ? 'New GitHub token' : 'GitHub token'}</span>
                <input id="feed-website-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} aria-describedby="feed-website-token-hint" placeholder="github_pat_…" />
              </label>
              <p className="field-hint" id="feed-website-token-hint">
                A fine-grained token for {s.repo || 'the repository'} only, with Actions read and write. It is stored sealed and never shown again; storing it asks you to confirm it’s you.
              </p>
              <div className="composer-row">
                <Button type="submit" size="sm" variant="primary" icon="lock" busy={busy === 'token'} disabled={!token.trim()}>
                  {replacing ? 'Replace token' : 'Store token'}
                </Button>
                {replacing ? (
                  <Button size="sm" variant="ghost" onClick={() => (setReplacing(false), setToken(''))}>
                    Cancel
                  </Button>
                ) : null}
              </div>
            </form>
          )}
          {edit ? (
            <div className="feed-website-edit">
              <label className="field">
                <span>GitHub repository (owner/name)</span>
                <input value={edit.repo} maxLength={141} spellCheck={false} onChange={(e) => setEdit({ ...edit, repo: e.target.value })} placeholder="owner/repository" />
              </label>
              <label className="field">
                <span>Workflow file</span>
                <input value={edit.workflow} maxLength={110} spellCheck={false} onChange={(e) => setEdit({ ...edit, workflow: e.target.value })} placeholder="release-watch.yml" />
              </label>
              <label className="field">
                <span>Branch</span>
                <input value={edit.ref} maxLength={200} spellCheck={false} onChange={(e) => setEdit({ ...edit, ref: e.target.value })} placeholder="main" />
              </label>
              <p className="small muted">Requests go only to {v.host}. Saving asks you to confirm it’s you.</p>
              <div className="composer-row">
                <Button
                  size="sm"
                  variant="primary"
                  busy={busy === 'target'}
                  onClick={() => {
                    const change: Record<string, unknown> = {};
                    if (edit.repo.trim() !== s.repo) change.repo = edit.repo.trim();
                    if (edit.workflow.trim() !== s.workflow) change.workflow = edit.workflow.trim();
                    if (edit.ref.trim() !== s.ref) change.ref = edit.ref.trim();
                    if (Object.keys(change).length === 0) return setEdit(null);
                    void run('target', async () => (await api.patch(`/feeds/${feedId}/dispatch`, { expected_rev: s.rev, ...change }), setEdit(null), q.reload()), 'Website update settings saved.');
                  }}
                >
                  Save
                </Button>
                <Button size="sm" onClick={() => setEdit(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="composer-row feed-settings-acts">
              <Button size="sm" icon="edit" onClick={() => setEdit({ repo: s.repo, workflow: s.workflow, ref: s.ref })}>
                Change repository, workflow or branch
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** The order records are listed in as the page opens: what waits for the owner first. */
const RANK: Record<RecordView['state'], number> = { waiting: 0, blocked: 1, held: 2, published: 3, ignored: 4 };

function FeedPage({ id }: { id: string }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ feed: FeedView; records: RecordView[] }>(`/feeds/${id}`);
  // The website update's last result: looked at again every 5 s while an item waits, else every 30 s.
  const [wuWaiting, setWuWaiting] = useState(false);
  const wu = useApi<DispatchView>(`/feeds/${id}/dispatch`, { pollMs: wuWaiting ? 5_000 : 30_000 });
  useEffect(() => setWuWaiting(!!wu.data?.pending), [wu.data]);
  const [preview, setPreview] = useState<{ record_id: string; p: Preview } | null>(null);
  const [showPublic, setShowPublic] = useState<unknown>(null);
  const [hosts, setHosts] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ project: string; tag: string; bot_id: string; schema: string } | null>(null);
  const bots = useApi<{ bots: { id: string; name: string }[] }>(edit ? '/feeds' : null);
  // Whether this feed's page is still the one shown (QC5-1): what finishes after the owner has moved on (to another feed,
  // or away) says its toast and nothing more, so it never focuses, opens or navigates on the page shown now.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  // Opening a feed reads TensorBank now, so what is listed is what it holds.
  useEffect(() => {
    void api.post(`/feeds/${id}/refresh`).then(
      () => q.reload(),
      () => q.reload(),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const f = q.data?.feed;
  const set = (key: string, change: Record<string, unknown>, done?: string) => f && void run(key, async () => (await api.patch(`/feeds/${id}`, { expected_rev: f.rev, ...change }), q.reload()), done);
  // What was just done to a record, said on its row (which stays where it was: the list keeps its order once the owner
  // has acted, so a record published or held doesn't jump away from under them).
  const [did, setDid] = useState<Record<string, string>>({});
  const order = useRef<string[] | null>(null);
  const records = useMemo(() => {
    const list = q.data?.records ?? [];
    const kept = order.current;
    if (!kept) return [...list].sort((a, b) => RANK[a.state] - RANK[b.state]);
    const known = kept.map((rid) => list.find((r) => r.record_id === rid)).filter((r): r is RecordView => !!r);
    return [...known, ...list.filter((r) => !kept.includes(r.record_id)).sort((a, b) => RANK[a.state] - RANK[b.state])];
  }, [q.data]);
  const heading = (rid: string) => Array.from(document.querySelectorAll<HTMLElement>('[data-record]')).find((e) => e.dataset.record === rid)?.querySelector<HTMLElement>('h2');
  // What Today and the palette read of this feed (its waiting count) is out of date once a version is published or held.
  // Afterwards focus goes to the record's own heading: its row now says what happened.
  const act = (r: RecordView, key: string, fn: () => Promise<unknown>, said: string, done: string) =>
    void run(
      key,
      async () => {
        order.current = records.map((x) => x.record_id);
        await fn();
        forgetWaiting();
        if (!shown.current) return;
        setPreview(null);
        setDid((d) => ({ ...d, [r.record_id]: said }));
        q.reload();
        focusWhenDrawn(() => heading(r.record_id));
      },
      done,
    );
  const openHosts = () => {
    if (f && hosts === null) setHosts(f.link_hosts.join(' '));
    focusWhenDrawn('feed-hosts');
  };
  const live = f?.state === 'live';
  // The record to deal with next: the first that waits, as listed.
  const nextUp = records.find((r) => r.state === 'waiting')?.record_id;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <Crumbs trail={[{ to: '/publish', label: 'Publish' }]} here={{ to: `/publish/${id}`, label: f ? f.slug : 'Feed' }} />
          <h1>{f ? f.slug : 'Feed'}</h1>
          {f ? (
            <p className="muted">
              A public feed of {f.bot.name}’s records in <strong>{f.project}</strong> tagged <code>{f.tag}</code>.
            </p>
          ) : null}
        </div>
      </div>
      {q.error ? (
        <>
          <ErrorBox error={q.error} onRetry={() => q.reload()} what="this feed and its records" />
          <div className="gap" />
        </>
      ) : null}
      {!f ? (
        q.error ? null : <Skeleton lines={5} />
      ) : (
        <>
          {/* Where the feed stands, in one strip: live or paused, its address, and the one switch. Its settings follow the
              records: reviewing what waits is the everyday job here. */}
          <div className="card feed-state" role="group" aria-label="Where this feed stands">
            <div className="feed-state-row">
              <Badge tone={live ? 'ok' : 'neutral'} icon={live ? 'globe' : 'pause'}>
                {live ? 'Live' : 'Paused'}
              </Badge>
              <span className="small feed-state-says">
                {live ? 'Anyone can read what you published at' : 'Nothing is public. When live, anyone can read what you published at'} <code>{f.url}</code>
              </span>
              <span className="composer-row feed-state-acts">
                <Button size="sm" icon="copy" onClick={() => void copy(f.url, toast)}>
                  Copy address
                </Button>
                <Button
                  size="sm"
                  variant={live ? 'secondary' : 'primary'}
                  icon={live ? 'pause' : 'play'}
                  busy={busy === 'state'}
                  onClick={() => set('state', { state: live ? 'paused' : 'live' }, live ? `${f.slug} is paused: its address now answers not found.` : `${f.slug} is live: what you published is public.`)}
                >
                  {live ? 'Pause feed' : 'Make live'}
                </Button>
              </span>
            </div>
            <p className="small muted">
              {f.mode === 'manual' ? 'You review each version: only what you publish here is served. Confirming a record in TensorBank doesn’t publish it.' : 'Every version that passes the rules is published; publishing one here marks it reviewed.'} Last read from
              TensorBank: {f.synced_at ? <Time value={f.synced_at} /> : 'not yet'}
              {f.sync_error ? <> · couldn’t read it: {f.sync_error}</> : null}
            </p>
            {wu.data ? (
              <p className="small feed-website-strip">
                <a
                  href="#feed-website"
                  onClick={(e) => {
                    e.preventDefault();
                    focusResult('feed-website-h');
                  }}
                >
                  Website update
                </a>
                : <DispatchSays v={wu.data} />
              </p>
            ) : null}
          </div>
          {/* The records, counted by where each stands, in the order they are listed. */}
          <div className="group-head feed-records-head">
            <h2>Records</h2>
            {records.length ? (
              <span className="muted small group-note">
                {(['waiting', 'blocked', 'held', 'published'] as const)
                  .map((s) => [records.filter((r) => r.state === s).length, STATE_WORDS[s][0].toLowerCase()] as const)
                  .filter(([n]) => n > 0)
                  .map(([n, words]) => `${n} ${words}`)
                  .join(' · ')}
              </span>
            ) : null}
          </div>
          {records.length === 0 ? (
            <Empty icon="file" title="No matching records yet">
              Records {f.bot.name} saves in {f.project} with the tag {f.tag} appear here.
            </Empty>
          ) : (
            records.map((r) => {
              const [words, tone] = STATE_WORDS[r.state];
              const open = preview?.record_id === r.record_id;
              // A link refused by the feed's list of hosts names the host: the fix is one step away, on the row.
              const host = r.state === 'blocked' ? (/refused: (\S+) is not on the feed/.exec(r.reason ?? '')?.[1] ?? null) : null;
              const toPublish = r.state === 'waiting' || r.state === 'held';
              const served = r.state === 'published' && preview?.p.version === r.served_version && r.served_reviewed;
              const togglePreview = () => void run(`pv:${r.record_id}`, async () => setPreview(open ? null : { record_id: r.record_id, p: await api.get<Preview>(`/feeds/${id}/records/${r.record_id}`) }));
              return (
                <section className={r.state === 'waiting' ? 'card feed-record feed-record-waiting' : 'card feed-record'} key={r.record_id} data-record={r.record_id}>
                  <div className="card-head">
                    <h2>
                      <Icon name="file" /> {r.title}
                    </h2>
                    <div className="composer-row">
                      <Badge tone={tone}>{words}</Badge>
                      {r.served_version && r.state !== 'published' && <Badge tone="ok">Earlier version published</Badge>}
                      {r.served_version && !r.served_reviewed && <Badge tone="neutral">Not reviewed</Badge>}
                    </div>
                  </div>
                  <p className="small feed-record-says">
                    {did[r.record_id] ? <strong className="feed-did">{did[r.record_id]} </strong> : r.reason ? <span>{r.reason} </span> : null}
                    <span className="muted">
                      Changed <Time value={r.updated_at} />
                    </span>
                  </p>
                  {r.state === 'blocked' ? (
                    // A blocked record says how to get it unblocked, here: allow the host it links to, or change the record.
                    <p className="small feed-fix">
                      <Icon name="info" size={13} />
                      <span>
                        To fix it:{' '}
                        {host ? (
                          <>allow links to {host} for this feed, or </>
                        ) : (
                          <>
                            change this feed’s rules in{' '}
                            <a
                              href="#feed-settings"
                              onClick={(e) => {
                                e.preventDefault();
                                focusResult('feed-settings-h');
                              }}
                            >
                              Feed settings
                            </a>
                            , or{' '}
                          </>
                        )}
                        <Link to={`/bank/library?r=${encodeURIComponent(r.record_id)}`}>change the record in TensorBank</Link>. It is checked again as soon as either changes.
                      </span>
                    </p>
                  ) : null}
                  {r.state !== 'ignored' && (
                    <div className="composer-row">
                      {/* The next step on a version that waits is to publish it, and it says so; publishing itself is
                          one more press, under exactly what would be published. */}
                      {/* One primary button on the page at a time: while a preview is open, its Publish is the one. */}
                      <Button size="sm" variant={r.record_id === nextUp && !preview ? 'primary' : 'secondary'} icon="eye" busy={busy === `pv:${r.record_id}`} aria-expanded={open} onClick={togglePreview}>
                        {open ? 'Hide preview' : toPublish ? 'Preview and publish' : 'Preview'}
                      </Button>
                      {host ? (
                        <Button
                          size="sm"
                          icon="check"
                          busy={busy === `host:${r.record_id}`}
                          onClick={() =>
                            void run(
                              `host:${r.record_id}`,
                              async () => {
                                await api.patch(`/feeds/${id}`, { expected_rev: f.rev, link_hosts: [...f.link_hosts, host] });
                                await api.post(`/feeds/${id}/refresh`).catch(() => undefined);
                                forgetWaiting();
                                q.reload();
                              },
                              `Links to ${host} are now allowed in ${f.slug}. “${r.title}” is checked again.`,
                            )
                          }
                        >
                          Allow links to {host}
                        </Button>
                      ) : null}
                      {(r.served_version || r.state !== 'held') && (
                        <Button
                          size="sm"
                          icon={r.served_version ? 'undo' : 'lock'}
                          busy={busy === `hold:${r.record_id}`}
                          // Named with its record: several Holds and Unpublishes on a page are told apart when heard.
                          aria-label={`${r.served_version ? 'Unpublish' : 'Hold'} “${r.title}”`}
                          onClick={() =>
                            act(
                              r,
                              `hold:${r.record_id}`,
                              () => api.post(`/feeds/${id}/records/${r.record_id}/hold`),
                              r.served_version ? 'Unpublished just now: it is out of the public feed. Preview and publish it to put it back.' : 'Held just now: it won’t be published until you publish it.',
                              r.served_version ? `Unpublished “${r.title}”: it is out of the public feed.` : `Held “${r.title}”: it won’t be published.`,
                            )
                          }
                        >
                          {r.served_version ? 'Unpublish' : 'Hold'}
                        </Button>
                      )}
                    </div>
                  )}
                  {open && preview ? (
                    <div className="feed-preview">
                      {preview.p.ok ? (
                        <>
                          <p className="small feed-preview-says">
                            <strong>This is everything the public receives as this item’s data</strong>, laid out to read: dates in words, and what is empty named in one line.
                          </p>
                          {/* The whole of it, as long as it is: nothing scrolls inside the card. The same data as the
                              JSON itself is one step away, to the letter. Publish stays in view at the foot of the
                              preview while it is read (a bar that follows the screen), and ends under what it publishes. */}
                          <div className="feed-preview-read">
                            <Outline value={preview.p.data} />
                          </div>
                          <details className="feed-preview-json">
                            <summary>
                              <Icon name="chevron" size={13} className="nav-caret" />
                              Show the exact JSON
                              <span className="muted"> · the same data, to the letter, as it is served</span>
                            </summary>
                            <pre className="small json-view" tabIndex={0} role="region" aria-label={`The exact JSON the public receives for ${r.title}`}>
                              {JSON.stringify(preview.p.data, null, 2)}
                            </pre>
                          </details>
                          {served ? (
                            <p className="small muted">This version is the one being served: there is nothing new to publish.</p>
                          ) : (
                            <div className="composer-row feed-preview-acts feed-publish-bar" role="group" aria-label={`Publish ${r.title}`}>
                              <Button
                                variant="primary"
                                icon="check"
                                busy={busy === `pub:${r.record_id}`}
                                onClick={() =>
                                  act(
                                    r,
                                    `pub:${r.record_id}`,
                                    () => api.post(`/feeds/${id}/records/${r.record_id}/publish`, { version: preview.p.version }),
                                    live ? 'Published just now: it is in the public feed. Unpublish takes it back.' : 'Published just now: it is served once the feed is live. Unpublish takes it back.',
                                    live ? `Published “${r.title}”: it is in the public feed.` : `Published “${r.title}”: it is served once the feed is live.`,
                                  )
                                }
                              >
                                Publish this version
                              </Button>
                              <Button
                                variant="ghost"
                                onClick={() => {
                                  setPreview(null);
                                  focusResult(heading(r.record_id));
                                }}
                              >
                                Not now
                              </Button>
                              <span className="small feed-publish-says">{live ? 'It goes public at once.' : 'The feed is paused: it goes public once you make the feed live.'}</span>
                            </div>
                          )}
                        </>
                      ) : (
                        <p className="small">It can’t be published: {preview.p.reason}</p>
                      )}
                    </div>
                  ) : null}
                </section>
              );
            })
          )}
          <WebsiteUpdate feedId={id} slug={f.slug} q={wu} />
          <section className="card feed-settings" id="feed-settings" aria-labelledby="feed-settings-h">
            <div className="card-head">
              <h2 id="feed-settings-h">
                <Icon name="gear" /> Feed settings
              </h2>
            </div>
            <div className="switch-row">
              <span>{f.mode === 'manual' ? 'You review each version before it is published.' : 'Every version that passes the rules is published automatically.'}</span>
              <Button size="sm" busy={busy === 'mode'} onClick={() => set('mode', { mode: f.mode === 'manual' ? 'auto' : 'manual' }, f.mode === 'manual' ? `${f.slug} now publishes automatically.` : `${f.slug}: you review each version again.`)}>
                {f.mode === 'manual' ? 'Publish automatically' : 'Review each version'}
              </Button>
            </div>
            <div className="switch-row">
              <span>Links may point to: {f.link_hosts.length ? f.link_hosts.join(', ') : 'nowhere (any link blocks a version)'}</span>
              <Button size="sm" icon="edit" aria-expanded={hosts !== null} onClick={() => (hosts === null ? openHosts() : setHosts(null))}>
                Change
              </Button>
            </div>
            {hosts !== null && (
              <div className="composer-row feed-hosts">
                <input id="feed-hosts" value={hosts} onChange={(e) => setHosts(e.target.value)} aria-label="Hosts links may point to, separated by spaces or commas" />
                <Button
                  size="sm"
                  variant="primary"
                  busy={busy === 'hosts'}
                  onClick={() =>
                    set(
                      'hosts',
                      {
                        link_hosts: hosts
                          .split(/[\s,]+/)
                          .map((h) => h.trim().toLowerCase())
                          .filter(Boolean),
                      },
                      `Link hosts saved for ${f.slug}.`,
                    )
                  }
                >
                  Save hosts
                </Button>
              </div>
            )}
            {edit ? (
              <div>
                <label className="field">
                  <span>Project</span>
                  <input value={edit.project} maxLength={80} onChange={(e) => setEdit({ ...edit, project: e.target.value })} />
                </label>
                <label className="field">
                  <span>Tag</span>
                  <input value={edit.tag} maxLength={40} onChange={(e) => setEdit({ ...edit, tag: e.target.value })} />
                </label>
                <label className="field">
                  <span>Bot</span>
                  <select value={edit.bot_id} onChange={(e) => setEdit({ ...edit, bot_id: e.target.value })}>
                    {(bots.data?.bots ?? []).some((b) => b.id === edit.bot_id) ? null : <option value={edit.bot_id}>{f.bot.name}</option>}
                    {(bots.data?.bots ?? []).map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>What every item must contain (the feed’s schema, as JSON Schema)</span>
                  <textarea rows={8} value={edit.schema} onChange={(e) => setEdit({ ...edit, schema: e.target.value })} style={{ fontFamily: 'monospace', fontSize: 12 }} />
                </label>
                <p className="small muted">A new project, tag or bot takes back everything published and publishes again what matches. A stricter schema takes back what no longer passes.</p>
                <div className="composer-row">
                  <Button
                    size="sm"
                    variant="primary"
                    busy={busy === 'settings'}
                    onClick={() => {
                      const change: Record<string, unknown> = {};
                      if (edit.project !== f.project) change.project = edit.project;
                      if (edit.tag !== f.tag) change.tag = edit.tag;
                      if (edit.bot_id !== f.bot.id) change.bot_id = edit.bot_id;
                      if (edit.schema !== f.schema) change.schema = edit.schema;
                      if (Object.keys(change).length === 0) return setEdit(null);
                      set('settings', change, `Settings saved for ${f.slug}.`);
                      setEdit(null);
                    }}
                  >
                    Save settings
                  </Button>
                  <Button size="sm" onClick={() => setEdit(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}
            <div className="composer-row feed-settings-acts">
              <Button size="sm" icon="edit" onClick={() => setEdit(edit ? null : { project: f.project, tag: f.tag, bot_id: f.bot.id, schema: f.schema })}>
                {edit ? 'Close settings' : 'Edit project, tag, bot or schema'}
              </Button>
              <Button size="sm" icon="eye" busy={busy === 'public'} onClick={() => void run('public', async () => setShowPublic(showPublic ? null : await api.get(`/feeds/${id}/public`)))}>
                {showPublic ? 'Hide what the public receives' : 'See what the public receives'}
              </Button>
              <span className="grow" />
              <Button
                size="sm"
                variant="danger"
                busy={busy === 'delete'}
                onClick={() => {
                  if (window.confirm(`Delete the feed ${f.slug}? Everything it published is taken back and its address answers not found.`))
                    void run('delete', async () => (await api.del(`/feeds/${id}`), forgetWaiting(), shown.current && navigate('/publish')),`Feed ${f.slug} deleted: its address now answers not found.`);
                }}
              >
                Delete feed
              </Button>
            </div>
            {showPublic ? (
              // Scrolls by keyboard too: it takes focus, named for what it shows.
              <pre className="small json-view" tabIndex={0} role="region" aria-label="What the public receives from this feed">
                {JSON.stringify(showPublic, null, 2)}
              </pre>
            ) : null}
          </section>
        </>
      )}
    </div>
  );
}
