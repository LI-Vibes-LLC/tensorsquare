import { useState } from 'react';
import { api, ApiError } from '../api';
import { Badge, Button, Dialog, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';

type Rule = { type: 'interval'; minutes: number } | { type: 'daily'; at: string; days?: number[] } | { type: 'cron'; expr: string };
type RunState = 'running' | 'sent' | 'delivered' | 'waiting' | 'started' | 'finished' | 'failed' | 'no_show' | 'skipped' | 'stopped';

interface Run {
  id: string;
  schedule_id: string;
  due_at: string;
  at: string;
  state: RunState;
  detail: string | null;
  caught_up: boolean;
  connection: string | null;
  items_cap: number | null;
  items_handed: number;
  started_at: string | null;
  finished_at: string | null;
  blocking: boolean;
  deliveries: { attempt: number; at: string; status: string | null; outcome: string }[];
}

interface Schedule {
  id: string;
  kind: string;
  kind_label: string;
  name: string;
  system: boolean;
  rule: Rule;
  rule_text: string;
  time_zone: string;
  own_time_zone: string | null;
  missed: 'catchup' | 'skip';
  jitter_sec: number;
  quiet: boolean;
  runs_per_day: number | null;
  items_per_run: number | null;
  principal_id: string | null;
  connection: string | null;
  route: { kind: string; ref: string | null } | null;
  route_label: string | null;
  route_qualification: string | null;
  only_if_pending: boolean;
  no_show_minutes: number;
  enabled: boolean;
  next_due_at: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_state: string | null;
  runs_today: number;
  open_run: Run | null;
}

interface Delivery {
  id: string;
  wake_id: string;
  route: string;
  connection: string | null;
  reason: string;
  attempt: number;
  at: string;
  status: string | null;
  outcome: string;
  error: string | null;
  next_attempt_at: string | null;
}

interface RouteInfo {
  kind: string;
  label: string;
  qualification: string;
}

const STATE: Record<RunState, { label: string; tone: 'neutral' | 'ok' | 'warn' | 'err' | 'info' | 'accent' }> = {
  running: { label: 'running', tone: 'info' },
  sent: { label: 'wake sent', tone: 'info' },
  delivered: { label: 'delivered', tone: 'info' },
  waiting: { label: 'waiting for the worker', tone: 'info' },
  started: { label: 'started', tone: 'accent' },
  finished: { label: 'finished', tone: 'ok' },
  failed: { label: 'failed', tone: 'err' },
  no_show: { label: 'no-show', tone: 'warn' },
  skipped: { label: 'skipped', tone: 'neutral' },
  stopped: { label: 'stopped', tone: 'warn' },
};

const QUAL: Record<string, string> = { 'live-verified': 'live-verified', 'contract-tested': 'contract-tested', untested: 'untested' };
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function StateBadge({ state }: { state: string | null }) {
  if (!state) return null;
  const s = STATE[state as RunState] ?? { label: state, tone: 'neutral' as const };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** Edits a rule: every so many minutes, a time of day on some weekdays, or a cron rule. */
function RuleEditor({ rule, onChange }: { rule: Rule; onChange: (r: Rule) => void }) {
  return (
    <div className="form-grid">
      <label className="small">
        <span className="muted">Runs</span>
        <select
          value={rule.type}
          onChange={(e) => {
            const t = e.target.value as Rule['type'];
            onChange(t === 'interval' ? { type: 'interval', minutes: 60 } : t === 'daily' ? { type: 'daily', at: '06:00' } : { type: 'cron', expr: '0 6 * * 1-5' });
          }}
        >
          <option value="interval">Every so many minutes</option>
          <option value="daily">At a time of day</option>
          <option value="cron">By a cron rule</option>
        </select>
      </label>
      {rule.type === 'interval' ? (
        <label className="small">
          <span className="muted">Every (minutes, 5 to 10080)</span>
          <input type="number" min={5} max={10080} value={rule.minutes} onChange={(e) => onChange({ type: 'interval', minutes: Number(e.target.value) })} />
        </label>
      ) : null}
      {rule.type === 'daily' ? (
        <>
          <label className="small">
            <span className="muted">At</span>
            <input type="time" value={rule.at} onChange={(e) => onChange({ ...rule, at: e.target.value })} />
          </label>
          <fieldset className="small span-all row-gap" style={{ border: 0, padding: 0 }}>
            <span className="muted">On</span>
            {DAY_NAMES.map((n, i) => {
              const on = !rule.days || rule.days.includes(i);
              return (
                <label key={n} className="row-gap">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={(e) => {
                      const cur = rule.days ?? [0, 1, 2, 3, 4, 5, 6];
                      const next = e.target.checked ? [...cur, i] : cur.filter((d) => d !== i);
                      const days = [...new Set(next)].sort((a, b) => a - b);
                      onChange(days.length === 7 ? { type: 'daily', at: rule.at } : { type: 'daily', at: rule.at, days });
                    }}
                  />
                  {n}
                </label>
              );
            })}
          </fieldset>
        </>
      ) : null}
      {rule.type === 'cron' ? (
        <label className="small span-all">
          <span className="muted">Cron rule: minute hour day-of-month month day-of-week (e.g. 0 6 * * 1-5)</span>
          <input value={rule.expr} maxLength={120} onChange={(e) => onChange({ type: 'cron', expr: e.target.value })} />
        </label>
      ) : null}
    </div>
  );
}

interface Limits {
  runs_per_day: string;
  items_per_run: string;
  missed: 'catchup' | 'skip';
  jitter_sec: string;
  quiet: boolean;
  only_if_pending: boolean;
  no_show_minutes: string;
  time_zone: string;
}

const num = (s: string): number | null => (s.trim() ? Number(s) : null);

function LimitsEditor({ v, onChange, wake }: { v: Limits; onChange: (v: Limits) => void; wake: boolean }) {
  return (
    <div className="form-grid">
      <label className="small">
        <span className="muted">A run missed while TensorBank was down</span>
        <select value={v.missed} onChange={(e) => onChange({ ...v, missed: e.target.value as Limits['missed'] })}>
          <option value="catchup">is caught up once</option>
          <option value="skip">is skipped</option>
        </select>
      </label>
      <label className="small">
        <span className="muted">Runs a day at most (blank: no limit)</span>
        <input type="number" min={1} max={288} value={v.runs_per_day} onChange={(e) => onChange({ ...v, runs_per_day: e.target.value })} />
      </label>
      <label className="small">
        <span className="muted">Time zone (blank: the bank's)</span>
        <input value={v.time_zone} maxLength={64} placeholder="the bank's" onChange={(e) => onChange({ ...v, time_zone: e.target.value })} />
      </label>
      <label className="small">
        <span className="muted">Jitter (seconds added at random, up to)</span>
        <input type="number" min={0} max={3600} value={v.jitter_sec} onChange={(e) => onChange({ ...v, jitter_sec: e.target.value })} />
      </label>
      {wake ? (
        <>
          <label className="small">
            <span className="muted">Items the worker may take in one run (blank: no limit)</span>
            <input type="number" min={1} max={500} value={v.items_per_run} onChange={(e) => onChange({ ...v, items_per_run: e.target.value })} />
          </label>
          <label className="small">
            <span className="muted">No-show after (minutes without work taken)</span>
            <input type="number" min={5} max={1440} value={v.no_show_minutes} onChange={(e) => onChange({ ...v, no_show_minutes: e.target.value })} />
          </label>
          <label className="row-gap small">
            <input type="checkbox" checked={v.only_if_pending} onChange={(e) => onChange({ ...v, only_if_pending: e.target.checked })} />
            Only when work waits for it
          </label>
          <label className="row-gap small">
            <input type="checkbox" checked={v.quiet} onChange={(e) => onChange({ ...v, quiet: e.target.checked })} />
            Wait out quiet hours
          </label>
        </>
      ) : null}
    </div>
  );
}

function limitsOf(s: Schedule | null): Limits {
  return {
    runs_per_day: s?.runs_per_day ? String(s.runs_per_day) : '',
    items_per_run: s?.items_per_run ? String(s.items_per_run) : '',
    missed: s?.missed ?? 'catchup',
    jitter_sec: String(s?.jitter_sec ?? 300),
    quiet: s?.quiet ?? true,
    only_if_pending: s?.only_if_pending ?? true,
    no_show_minutes: String(s?.no_show_minutes ?? 60),
    time_zone: s?.own_time_zone ?? '',
  };
}

function limitsBody(v: Limits, wake: boolean): Record<string, unknown> {
  return {
    missed: v.missed,
    runs_per_day: num(v.runs_per_day),
    jitter_sec: Number(v.jitter_sec || 0),
    time_zone: v.time_zone.trim() || null,
    ...(wake ? { items_per_run: num(v.items_per_run), quiet: v.quiet, only_if_pending: v.only_if_pending, no_show_minutes: Number(v.no_show_minutes || 60) } : {}),
  };
}

/** Operations → Schedules: every time-based job and wake, when each runs next, what its runs came to, and the wake log. */
export function Schedules() {
  const q = useApi<{ schedules: Schedule[]; routes: RouteInfo[]; time_zone: string; quiet: { start: string; end: string } | null }>('/schedules');
  const deliveries = useApi<{ deliveries: Delivery[] }>('/wake-deliveries?limit=50');
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [adding, setAdding] = useState(false);
  const [history, setHistory] = useState<string | null>(null);

  const act = async (key: string, run: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await run();
      toast('ok', ok);
      q.reload();
      deliveries.reload();
      return true;
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
      return false;
    } finally {
      setBusy('');
    }
  };
  const d = q.data;
  return (
    <div className="grid-2">
      <section className="card span-2">
        <div className="card-head">
          <h2>Schedules</h2>
          <Button size="sm" icon="plus" onClick={() => setAdding(true)}>
            Wake a worker on a schedule
          </Button>
        </div>
        <p className="muted small">
          Everything TensorBank does on a timetable, in {d ? <strong>{d.time_zone}</strong> : 'the bank’s time zone'} (Settings){d?.quiet ? ` with quiet hours ${d.quiet.start}–${d.quiet.end} for wakes` : ''}. Pause stops
          future runs; Stop ends a run under way. A wake's run is reported as it really went: sent, delivered, started (the worker took work), then finished, failed or no-show.
        </p>
        {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
        {!d && q.loading ? <Skeleton lines={4} /> : null}
        {d ? (
          <table className="table small">
            <thead>
              <tr>
                <th>Schedule</th>
                <th>When</th>
                <th>Next</th>
                <th>Last</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.schedules.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.name}</strong>
                    <div className="muted">
                      {s.kind === 'wake' ? (
                        <>
                          wakes {s.connection ?? 'a removed connection'} · {s.route_label}
                          {s.route_qualification ? <> · <Badge tone={s.route_qualification === 'live-verified' ? 'ok' : 'neutral'}>{QUAL[s.route_qualification] ?? s.route_qualification}</Badge></> : null}
                        </>
                      ) : (
                        <>built in</>
                      )}
                    </div>
                  </td>
                  <td>
                    {s.rule_text}
                    <div className="muted">
                      {s.own_time_zone ?? ''}
                      {s.runs_per_day ? ` ${s.runs_today}/${s.runs_per_day} today` : ''}
                      {s.items_per_run ? ` · ${plural(s.items_per_run, 'item')} a run` : ''}
                    </div>
                  </td>
                  <td>{s.enabled ? s.next_run_at ? <Time value={s.next_run_at} abs /> : <span className="muted">never (no date matches)</span> : <Badge tone="warn">paused</Badge>}</td>
                  <td>
                    {s.last_run_at ? <Time value={s.last_run_at} /> : <span className="muted">not yet</span>} <StateBadge state={s.open_run?.state ?? s.last_state} />
                    {s.open_run && ['sent', 'delivered', 'waiting', 'started'].includes(s.open_run.state) ? (
                      <div>
                        <Button size="sm" variant="ghost" busy={busy === `stop:${s.open_run.id}`} onClick={() => void act(`stop:${s.open_run!.id}`, () => api.post(`/schedule-runs/${s.open_run!.id}/stop`, {}), 'Stopped')}>
                          Stop this run
                        </Button>
                      </div>
                    ) : null}
                  </td>
                  <td className="row-gap">
                    <Button size="sm" busy={busy === `run:${s.id}`} onClick={() => void act(`run:${s.id}`, () => api.post(`/schedules/${s.id}/run`, {}), 'Run started')}>
                      Run now
                    </Button>
                    <Button size="sm" variant="ghost" busy={busy === `en:${s.id}`} onClick={() => void act(`en:${s.id}`, () => api.put(`/schedules/${s.id}`, { enabled: !s.enabled }), s.enabled ? 'Paused' : 'Resumed')}>
                      {s.enabled ? 'Pause' : 'Resume'}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(s)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setHistory(history === s.id ? null : s.id)}>
                      {history === s.id ? 'Hide runs' : 'Runs'}
                    </Button>
                    {!s.system ? (
                      <Button size="sm" variant="ghost" icon="x" busy={busy === `rm:${s.id}`} onClick={() => void act(`rm:${s.id}`, () => api.del(`/schedules/${s.id}`), 'Removed')}>
                        Remove
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
      {history ? <RunHistory id={history} name={d?.schedules.find((s) => s.id === history)?.name ?? ''} busy={busy} act={act} /> : null}
      <section className="card span-2">
        <div className="card-head">
          <h2>Wake-up history</h2>
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => deliveries.reload()}>
            Refresh
          </Button>
        </div>
        <p className="muted small">Every attempt to wake a worker. A wake keeps one id over its attempts; a failed one is tried again after 1, 5 and 15 minutes, unless the receiver answered 410 or 413.</p>
        {deliveries.error ? <ErrorBox error={deliveries.error} onRetry={deliveries.reload} /> : null}
        {deliveries.data && !deliveries.data.deliveries.length ? <Empty icon="info" title="No wakes yet" /> : null}
        {deliveries.data?.deliveries.length ? (
          <table className="table small">
            <thead>
              <tr>
                <th>When</th>
                <th>Connection</th>
                <th>Why</th>
                <th>Route</th>
                <th>Attempt</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.data.deliveries.map((x) => (
                <tr key={x.id}>
                  <td>
                    <Time value={x.at} />
                  </td>
                  <td>{x.connection ?? '—'}</td>
                  <td>{x.reason}</td>
                  <td>{x.route}</td>
                  <td>{x.attempt}</td>
                  <td>
                    <Badge tone={x.outcome === 'delivered' ? 'ok' : x.outcome === 'retrying' ? 'info' : x.outcome === 'not_sent' ? 'neutral' : 'err'}>{x.outcome.replace('_', ' ')}</Badge> {x.status}
                    {x.error ? <div className="warn-text">{x.error}</div> : null}
                    {x.next_attempt_at ? (
                      <div className="muted">
                        next try <Time value={x.next_attempt_at} />
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
      <EventSubscriptions />
      {adding && d ? <NewWake routes={d.routes} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), q.reload())} /> : null}
      {editing ? <EditSchedule s={editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), q.reload())} /> : null}
    </div>
  );
}

interface Subscription {
  id: string;
  name: string;
  args: Record<string, unknown>;
  connection: string | null;
  via: string | null;
  active: boolean;
  refresh_before: string;
  verified_at: string | null;
  last_sent_at: string | null;
  last_status: string | null;
  created_at: string;
}

/** MCP event subscriptions apps and bots made (a ChatGPT Work chat, a dot): what each listens for, and its last send. */
function EventSubscriptions() {
  const q = useApi<{ subscriptions: Subscription[] }>('/event-subscriptions');
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const remove = async (id: string) => {
    setBusy(id);
    try {
      await api.del(`/event-subscriptions/${id}`);
      toast('ok', 'Removed');
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Event subscriptions</h2>
        <Button size="sm" variant="ghost" icon="refresh" onClick={() => q.reload()}>
          Refresh
        </Button>
      </div>
      <p className="muted small">
        Apps that asked TensorBank to wake them when something happens (MCP Events). Each one renews itself; one not renewed in time lapses. An event carries ids and counts only, signed
        with the secret the app gave; the app then reads through its own access.
      </p>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {q.data && !q.data.subscriptions.length ? <p className="muted small">None yet. In a ChatGPT Work chat with TensorBank on, ask it to subscribe to a TensorBank event (work.pending, for one).</p> : null}
      {q.data?.subscriptions.length ? (
        <table className="table small">
          <thead>
            <tr>
              <th>Connection</th>
              <th>Event</th>
              <th>Renew by</th>
              <th>Last sent</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data.subscriptions.map((s) => (
              <tr key={s.id}>
                <td>
                  {s.connection ?? 'a removed connection'}
                  {s.via ? <div className="muted">through {s.via}</div> : null}
                </td>
                <td>
                  <code>{s.name}</code>
                  {Object.keys(s.args).length ? <div className="muted">{Object.entries(s.args).map(([k, v]) => `${k}: ${String(v)}`).join(', ')}</div> : null}
                </td>
                <td>
                  {s.active ? <Time value={s.refresh_before} /> : <Badge tone="warn">lapsed</Badge>}
                </td>
                <td>{s.last_sent_at ? <><Time value={s.last_sent_at} /> {s.last_status}</> : <span className="muted">not yet</span>}</td>
                <td>
                  <Button size="sm" variant="ghost" icon="x" busy={busy === s.id} onClick={() => void remove(s.id)}>
                    Remove
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

function RunHistory({ id, name, busy, act }: { id: string; name: string; busy: string; act: (key: string, run: () => Promise<unknown>, ok: string) => Promise<boolean> }) {
  const q = useApi<{ runs: Run[] }>(`/schedules/${id}/runs`);
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Runs of {name}</h2>
        <Button size="sm" variant="ghost" icon="refresh" onClick={() => q.reload()}>
          Refresh
        </Button>
      </div>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={3} /> : null}
      {q.data && !q.data.runs.length ? <p className="muted small">No runs yet.</p> : null}
      {q.data?.runs.length ? (
        <ul className="plain-list">
          {q.data.runs.map((r) => (
            <li key={r.id} className="row-gap small">
              <Time value={r.at} abs />
              <StateBadge state={r.state} />
              {r.caught_up ? <Badge tone="neutral">caught up</Badge> : null}
              <span className="grow muted">
                {r.detail}
                {r.items_handed ? ` · ${plural(r.items_handed, 'item')} handed out${r.items_cap ? ` of ${r.items_cap}` : ''}` : ''}
                {r.deliveries.length > 1 ? ` · ${r.deliveries.length} attempts` : ''}
              </span>
              {r.blocking ? (
                <Button size="sm" variant="ghost" busy={busy === `rel:${r.id}`} onClick={() => void act(`rel:${r.id}`, () => api.post(`/schedule-runs/${r.id}/release`, {}), 'Work may go to it again').then(() => q.reload())}>
                  Allow work again
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function NewWake({ routes, onClose, onSaved }: { routes: RouteInfo[]; onClose: () => void; onSaved: () => void }) {
  const workers = useApi<{ workers: { id: string; name: string }[] }>('/workers');
  const triggers = useApi<{ triggers: { id: string; name: string; principal_id: string }[] }>('/triggers');
  const toast = useToast();
  const [name, setName] = useState('Morning work');
  const [who, setWho] = useState('');
  const [route, setRoute] = useState('pull');
  const [ref, setRef] = useState('');
  const [rule, setRule] = useState<Rule>({ type: 'daily', at: '07:30' });
  const [limits, setLimits] = useState<Limits>(limitsOf(null));
  const [busy, setBusy] = useState(false);
  const hooks = (triggers.data?.triggers ?? []).filter((t) => t.principal_id === who);
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/schedules', { name: name.trim(), principal_id: who, route: { kind: route, ref: route === 'webhook' ? ref : null }, rule, ...limitsBody(limits, true) });
      toast('ok', 'Schedule added');
      onSaved();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title="Wake a worker on a schedule"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!name.trim() || !who || (route === 'webhook' && !ref)} onClick={() => void save()}>
            Add
          </Button>
        </>
      }
    >
      <div className="form-grid">
        <label className="small">
          <span className="muted">Name</span>
          <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="small">
          <span className="muted">Wake</span>
          <select value={who} onChange={(e) => (setWho(e.target.value), setRef(''))}>
            <option value="">Choose a connection…</option>
            {(workers.data?.workers ?? []).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <label className="small">
          <span className="muted">How</span>
          <select value={route} onChange={(e) => setRoute(e.target.value)}>
            {routes.map((r) => (
              <option key={r.kind} value={r.kind}>
                {r.label} ({QUAL[r.qualification] ?? r.qualification})
              </option>
            ))}
          </select>
        </label>
        {route === 'webhook' ? (
          <label className="small">
            <span className="muted">Webhook (Operations › Workers › Wake a worker)</span>
            <select value={ref} onChange={(e) => setRef(e.target.value)}>
              <option value="">{who ? (hooks.length ? 'Choose…' : 'None for this connection yet') : 'Choose a connection first'}</option>
              {hooks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <RuleEditor rule={rule} onChange={setRule} />
      <LimitsEditor v={limits} onChange={setLimits} wake />
    </Dialog>
  );
}

function EditSchedule({ s, onClose, onSaved }: { s: Schedule; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [rule, setRule] = useState<Rule>(s.rule);
  const [limits, setLimits] = useState<Limits>(limitsOf(s));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/schedules/${s.id}`, { rule, ...limitsBody(limits, s.kind === 'wake') });
      toast('ok', 'Saved');
      onSaved();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Edit ${s.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <RuleEditor rule={rule} onChange={setRule} />
      <LimitsEditor v={limits} onChange={setLimits} wake={s.kind === 'wake'} />
    </Dialog>
  );
}
