import { useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { reveal } from '../destinations';
import { useAction, useApi } from '../hooks';
import { AntiJobsNote } from '../hall/AntiJobsNote';

// Schedules (B21, server: schedule/schedules.ts): when the owner's agents are woken. Each run gives the agent a notice
// with the owner's words for it; the notice wakes it by whatever route it has (its wake address, MCP Events), or it sees
// it next time it looks.

type Rule = { type: 'interval'; minutes: number } | { type: 'daily'; at: string; days?: number[] } | { type: 'cron'; expr: string };

interface ScheduleView {
  id: string;
  agent_id: string;
  agent: string;
  name: string;
  prompt: string;
  rule: Rule;
  says: string;
  time_zone: string;
  missed: 'once' | 'skip';
  runs_per_day: number | null;
  quiet: boolean;
  enabled: boolean;
  next_at: string | null;
  last_at: string | null;
  rev: number;
  estimate_per_day: number;
  many: boolean;
  idle: boolean;
  runs: { at: string; state: string; detail: string | null }[];
}

interface Listing {
  schedules: ScheduleView[];
  time_zone: string;
  quiet: { start: string; end: string } | null;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function Schedules() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<Listing>('/schedules', { pollMs: 30_000 });
  const agents = useApi<{ principals: { id: string; name: string; kind: string; status: string; reachability?: string[] }[] }>('/agents');
  const mine = (agents.data?.principals ?? []).filter((a) => a.kind === 'agent' && a.status === 'active');
  const [agentId, setAgentId] = useState('');
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState<'daily' | 'interval' | 'cron'>('daily');
  const [at, setAt] = useState('08:00');
  const [days, setDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [minutes, setMinutes] = useState(60);
  const [expr, setExpr] = useState('0 9 * * 1-5');
  const [tz, setTz] = useState('');
  const rule: Rule = kind === 'daily' ? { type: 'daily', at, days } : kind === 'interval' ? { type: 'interval', minutes } : { type: 'cron', expr };
  const reload = () => q.reload();
  const listing = q.data;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Schedules</h1>
          <p className="muted">
            When your agents are woken. At each run the agent gets a notice with your words for it, and is woken by whatever route it has (its wake address, MCP Events in a ChatGPT Work chat), or
            sees it the next time it looks. Runs wait out your quiet hours.
          </p>
        </div>
      </div>

      {/* A listing that failed is said, with Retry, never shown as no schedules or no quiet hours (QC77-8). One that failed
          after it had loaded is said too, above what it showed. */}
      {q.error ? (
        <>
          <ErrorBox error={q.error} onRetry={reload} />
          <div className="gap" />
        </>
      ) : null}
      {/* Stable ids for ?show= (destinations.ts). */}
      <section className="card" id="time-zone">
        <div className="card-head">
          <h2>
            <Icon name="clock" /> Time zone and quiet hours
          </h2>
        </div>
        {/* What is set is said only once the listing has loaded (QC77-8). */}
        {listing ? (
          <p className="small">
            Your time zone: <strong>{listing.time_zone}</strong>
            {listing.quiet ? ` · quiet ${listing.quiet.start}–${listing.quiet.end}` : ' · no quiet hours'}. TensorBank keeps the same time zone (its briefings run in it).
          </p>
        ) : q.error ? (
          <p className="small muted">Your time zone and quiet hours couldn’t be loaded (above).</p>
        ) : (
          <Skeleton lines={1} />
        )}
        <div className="composer-row">
          <input value={tz} onChange={(e) => setTz(e.target.value)} placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} aria-label="Time zone" maxLength={64} />
          <Button
            busy={busy === 'tz'}
            onClick={() => void run('tz', async () => (await api.put('/schedule-settings', { time_zone: tz || Intl.DateTimeFormat().resolvedOptions().timeZone }), reload()), 'Time zone saved.')}
          >
            Use this time zone
          </Button>
          {/* Turned on or off from what the listing says is set now: not until it has loaded. */}
          <Button busy={busy === 'quiet'} disabled={!listing} onClick={() => listing && void run('quiet', async () => (await api.put('/schedule-settings', { quiet: listing.quiet ? null : { start: '22:00', end: '07:00' } }), reload()))}>
            {!listing ? 'Quiet hours' : listing.quiet ? 'Turn quiet hours off' : 'Quiet 22:00–07:00'}
          </Button>
        </div>
      </section>
      <div className="gap" />

      <section className="card" id="new-schedule">
        <div className="card-head">
          <h2>
            <Icon name="plus" /> Wake an agent on a schedule
          </h2>
        </div>
        {/* The clock its times are in, beside the form, so a schedule opened straight here ("every morning") says which
            morning; changed in the card above. */}
        {listing ? (
          <p className="small muted sched-clock">
            <Icon name="clock" size={13} />
            <span>
              Times are in <strong>{listing.time_zone}</strong>
              {listing.quiet ? (
                <>
                  ; runs wait out quiet hours, <span className="nowrap">{`${listing.quiet.start}–${listing.quiet.end}`}</span>
                </>
              ) : (
                '; no quiet hours'
              )}
              .{' '}
              <a
                href="#time-zone"
                onClick={(e) => {
                  e.preventDefault();
                  reveal('time-zone');
                }}
              >
                Change time zone or quiet hours
              </a>
            </span>
          </p>
        ) : null}
        <label className="field">
          <span>Agent</span>
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">Choose…</option>
            {mine.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <AntiJobsNote agentId={agentId} /> {/* TensorHall H2: the agent's anti-jobs, while the Hall is on */}
        {/* Broad QC2-4: A2A carries an agent's messages, not a schedule's run; said before it is set up. */}
        {(() => {
          const reach = mine.find((a) => a.id === agentId)?.reachability ?? [];
          return reach.length > 0 && reach.every((r) => r === 'a2a_push') ? (
            <p className="small muted">This agent is reached over A2A, which doesn’t carry scheduled runs: it sees a run only when it reads square_notices itself.</p>
          ) : null;
        })()}
        <label className="field">
          <span>Name</span>
          <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Morning triage" />
        </label>
        <label className="field">
          <span>What to do (the agent is shown this)</span>
          <input value={prompt} maxLength={1000} onChange={(e) => setPrompt(e.target.value)} placeholder="Read your inbox and answer what's waiting." />
        </label>
        <div className="composer-row">
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="When">
            <option value="daily">At a time of day</option>
            <option value="interval">Every so many minutes</option>
            <option value="cron">A cron rule</option>
          </select>
          {kind === 'daily' && <input type="time" value={at} onChange={(e) => setAt(e.target.value)} aria-label="Time" />}
          {kind === 'interval' && <input type="number" min={5} max={10080} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} aria-label="Minutes" />}
          {kind === 'cron' && <input value={expr} onChange={(e) => setExpr(e.target.value)} aria-label="Cron rule" maxLength={120} />}
        </div>
        {kind === 'daily' && (
          <div className="checks">
            {DAYS.map((d, i) => (
              <label key={d}>
                <input type="checkbox" checked={days.includes(i)} onChange={(e) => setDays((x) => (e.target.checked ? [...x, i] : x.filter((y) => y !== i)))} /> {d}
              </label>
            ))}
          </div>
        )}
        {kind === 'interval' && minutes < 60 && <p className="small muted">That is about {Math.round(1440 / Math.max(minutes, 5))} runs a day: each one wakes the agent.</p>}
        <Button
          variant="primary"
          icon="plus"
          busy={busy === 'add'}
          disabled={!agentId || !name.trim()}
          onClick={() =>
            void run(
              'add',
              async () => {
                await api.post('/schedules', { agent_id: agentId, name, prompt, rule });
                setName('');
                setPrompt('');
                reload();
              },
              'Schedule added.',
            )
          }
        >
          Add schedule
        </Button>
      </section>
      <div className="gap" />

      {/* Loading, or failed (said above, with Retry), before the schedules are listed (QC77-8). */}
      {!listing ? (
        q.error ? null : <Skeleton lines={4} />
      ) : listing.schedules.length === 0 ? (
        <Empty icon="clock" title="No schedules yet">
          Add one above to wake an agent at set times.
        </Empty>
      ) : (
        listing.schedules.map((s) => (
          <section className="card" key={s.id}>
            <div className="card-head">
              <h2>
                <Icon name="clock" /> {s.name} <span className="muted">· {s.agent}</span>
              </h2>
              <div className="composer-row">
                {!s.enabled && <Badge tone="warn">paused</Badge>}
                {s.many && <Badge tone="warn" title="Each run wakes the agent and uses its plan">about {s.estimate_per_day} runs a day</Badge>}
                {s.idle && <Badge tone="warn" title="The agent hasn't looked at its last runs">idle</Badge>}
              </div>
            </div>
            <p className="small">
              {s.says} ({s.time_zone}){s.prompt ? <> · “{s.prompt}”</> : null}
            </p>
            <p className="small muted">
              Next: {s.next_at ? <Time value={s.next_at} /> : '—'} · last: {s.last_at ? <Time value={s.last_at} /> : 'never'}
            </p>
            <div className="composer-row">
              <Button size="sm" busy={busy === `run:${s.id}`} onClick={() => void run(`run:${s.id}`, async () => (await api.post(`/schedules/${s.id}/run`), reload()), 'Run.')}>
                Run now
              </Button>
              <Button size="sm" busy={busy === `pause:${s.id}`} onClick={() => void run(`pause:${s.id}`, async () => (await api.patch(`/schedules/${s.id}`, { expected_rev: s.rev, enabled: !s.enabled }), reload()))}>
                {s.enabled ? 'Pause' : 'Resume'}
              </Button>
              <Button size="sm" variant="danger" busy={busy === `del:${s.id}`} onClick={() => void run(`del:${s.id}`, async () => (await api.del(`/schedules/${s.id}`), reload()), `The schedule ${s.name} is removed.`)}>
                Remove
              </Button>
            </div>
            {s.runs.length > 0 && (
              <ul className="plain-list small" style={{ marginTop: 8 }}>
                {s.runs.slice(0, 5).map((r, i) => (
                  <li key={i}>
                    <Time value={r.at} /> · {r.state}
                    {r.detail ? ` · ${r.detail}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))
      )}
    </div>
  );
}
