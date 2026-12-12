import { useEffect, useState } from 'react';
import { Button, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { useRoster } from '../roster';
import { ACTION_CHOICES, enforceWords, KIND_CHOICES, TAG_CHOICES, type AntiJobs, type Enforce } from './antiJobWords';

// TensorHall's Settings, H2: anti-jobs (an agent's "never", in your words, enforced as a deny rule
// where it can be) and the checks' limits. Also the anti-jobs line shown where a schedule is made or changed.

export function AntiJobsCard() {
  const q = useApi<AntiJobs>('/hall/anti-jobs');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const roster = useRoster();
  const agents = roster.list.filter((p) => p.kind === 'agent' && p.status !== 'removed');
  const names = new Map(roster.list.map((p) => [p.id, p.name] as const));
  const [agent, setAgent] = useState('');
  const [words, setWords] = useState('');
  const [form, setForm] = useState('none');
  const [value, setValue] = useState('');
  useEffect(() => setValue(''), [form]);
  const enforce: Enforce | null = form === 'action' && value ? { kind: 'action', action: value } : form === 'tag' && value ? { kind: 'tag', tag: value } : form === 'recipient' && value ? { kind: 'recipient', target: value } : null;
  const add = () =>
    void run(
      'add',
      async () => {
        await api.post('/hall/anti-jobs', { agent: agent || null, words, enforce });
        setWords('');
        setForm('none');
        q.reload();
      },
      enforce ? 'Added, and enforced as a rule the agent can’t break.' : 'Added, as advice.',
    );
  return (
    <section className="card hall-sentences" id="anti-jobs" aria-labelledby="hall-antijobs-h">
      <h2 id="hall-antijobs-h">
        <Icon name="shield" /> Anti-jobs
      </h2>
      <p>What an agent must never do, in your words. Where it can be enforced, the Hall adds a rule to the agent’s permissions that nothing can override; otherwise it is advice, shown wherever a schedule for that agent is made or changed.</p>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the anti-jobs" />
      ) : !q.data ? (
        <Skeleton lines={3} />
      ) : q.data.anti_jobs.length ? (
        <>
          <AntiJobList jobs={q.data.anti_jobs} names={names} onChanged={q.reload} />
          {q.data.next ? <MoreAntiJobs before={q.data.next} names={names} onChanged={q.reload} /> : null}
        </>
      ) : (
        <p className="muted">No anti-jobs yet.</p>
      )}
      <form
        className="health-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (words.trim()) add();
        }}
      >
        <label className="field">
          <span>For</span>
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Never…</span>
          <textarea rows={2} maxLength={q.data?.limits.words ?? 280} value={words} onChange={(e) => setWords(e.target.value)} placeholder="Never emails anyone outside the company" />
        </label>
        <label className="field">
          <span>Enforce it as</span>
          <select value={form} onChange={(e) => setForm(e.target.value)}>
            <option value="none">Advice only</option>
            <option value="action">One thing it may not do</option>
            <option value="tag">A kind of thing it may not do</option>
            <option value="recipient">Someone it may not reach</option>
          </select>
        </label>
        {form !== 'none' ? (
          <label className="field">
            <span>{form === 'action' ? 'It may not' : form === 'tag' ? 'It may not do' : 'It may not reach'}</span>
            <select value={value} onChange={(e) => setValue(e.target.value)}>
              <option value="">Choose…</option>
              {(form === 'action' ? ACTION_CHOICES : form === 'tag' ? TAG_CHOICES : [...KIND_CHOICES, ...roster.list.filter((p) => p.kind !== 'owner' && p.status !== 'removed' && p.id !== agent).map((p) => [p.id, p.name] as [string, string])]).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <div className="hall-actions">
          <Button type="submit" variant="primary" icon="plus" busy={busy === 'add'} disabled={!words.trim() || (form !== 'none' && !value)}>
            Add anti-job
          </Button>
        </div>
      </form>
    </section>
  );
}

interface ThresholdsData {
  values: Record<string, number>;
  defs: Record<string, { value: number; min: number; max: number; label: string; unit: string }>;
}

const UNIT: Record<string, string> = { count: '', minutes: 'min', hours: 'h', days: 'days', percent: '%' };

export function ThresholdsCard() {
  const q = useApi<ThresholdsData>('/hall/thresholds');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [edit, setEdit] = useState<Record<string, string>>({});
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} what="the checks’ limits" />;
  const d = q.data;
  const changed = d ? Object.entries(edit).filter(([k, v]) => v !== '' && Number(v) !== d.values[k]) : [];
  return (
    <section className="card hall-sentences" id="thresholds" aria-labelledby="hall-thresholds-h">
      <h2 id="hall-thresholds-h">
        <Icon name="filter" /> The checks and their limits
      </h2>
      <p>The Hall checks how your agents work every 15 minutes, against these limits. Changing one changes only what the Hall points out: nothing an agent may do.</p>
      {!d ? (
        <Skeleton lines={6} />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run('save', async () => (await api.put('/hall/thresholds', { values: Object.fromEntries(changed.map(([k, v]) => [k, Number(v)])) }), setEdit({}), q.reload()), 'Saved.');
          }}
        >
          <div className="see-table-wrap">
            <table className="see-table health-thresholds">
              <caption className="muted small">Each limit, its starting value, and what it may be set to.</caption>
              <thead>
                <tr>
                  <th scope="col">Check</th>
                  <th scope="col">Limit</th>
                  <th scope="col">Starts at</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(d.defs).map(([k, def]) => (
                  <tr key={k}>
                    <th scope="row">
                      <label htmlFor={`thr-${k}`}>{def.label}</label>
                    </th>
                    <td data-label="Limit">
                      <input id={`thr-${k}`} type="number" inputMode="numeric" min={def.min} max={def.max} step={1} value={edit[k] ?? String(d.values[k])} onChange={(e) => setEdit((x) => ({ ...x, [k]: e.target.value }))} aria-describedby={`thr-${k}-r`} />{' '}
                      <span className="muted small">{UNIT[def.unit]}</span>
                      <span id={`thr-${k}-r`} className="sr-only">{`From ${def.min} to ${def.max}`}</span>
                    </td>
                    <td data-label="Starts at">{`${def.value}${UNIT[def.unit] ? ` ${UNIT[def.unit]}` : ''}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="hall-actions">
            <Button type="submit" variant="primary" busy={busy === 'save'} disabled={!changed.length}>
              Save limits
            </Button>
            <Button type="button" busy={busy === 'reset'} onClick={() => void run('reset', async () => (await api.put('/hall/thresholds', { reset: true }), setEdit({}), q.reload()), 'Back to the starting limits.')}>
              Use the starting limits
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}


/** An agent's anti-jobs, in its sheet on the map. */
export function AgentAntiJobs({ id }: { id: string }) {
  const q = useApi<AntiJobs>(`/hall/anti-jobs?agent=${encodeURIComponent(id)}`);
  const names = new Map(useRoster().list.map((p) => [p.id, p.name] as const));
  if (!q.data || !q.data.anti_jobs.length) return null;
  return (
    <>
      <h3 className="see-sub">Its anti-jobs</h3>
      <ul className="see-facts">
        {q.data.anti_jobs.map((j) => (
          <li key={j.id}>
            “{j.words}” <span className="muted">{enforceWords(j.enforce, names)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function AntiJobList({ jobs, names, onChanged }: { jobs: AntiJobs['anti_jobs']; names: Map<string, string>; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  return (
    <ul className="health-list">
      {jobs.map((j) => (
        <li key={j.id} className="health-item">
          <p>
            <strong>{j.agent_name ?? 'All agents'}</strong>: “{j.words}”
          </p>
          <p className="muted small">
            {enforceWords(j.enforce, names)}
            {j.rules.some((r) => !r.present) ? ` Not in force now on ${j.rules.filter((r) => !r.present).map((r) => r.agent_name).join(', ')}: changed since.` : ''}
          </p>
          <div className="health-actions">
            <Button
              size="sm"
              variant="ghost"
              icon="x"
              busy={busy === j.id}
              onClick={() =>
                void run(
                  j.id,
                  async () => {
                    const out = await api.del<{ rules_taken_back: number; left_alone: number; still_needed: number }>(`/hall/anti-jobs/${j.id}`);
                    onChanged();
                    return out;
                  },
                  'Removed. A rule another anti-job needs, or one changed since, was left as it is.',
                )
              }
            >
              Remove
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** More anti-jobs, a page at a time (QC-h2-19). */
function MoreAntiJobs({ before, names, onChanged }: { before: string; names: Map<string, string>; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const q = useApi<AntiJobs>(open ? `/hall/anti-jobs?before=${encodeURIComponent(before)}` : null);
  if (!open)
    return (
      <p>
        <Button size="sm" onClick={() => setOpen(true)}>
          Show more
        </Button>
      </p>
    );
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} what="more anti-jobs" />;
  if (!q.data) return <Skeleton lines={2} />;
  return (
    <>
      <AntiJobList jobs={q.data.anti_jobs} names={names} onChanged={() => (q.reload(), onChanged())} />
      {q.data.next ? <MoreAntiJobs before={q.data.next} names={names} onChanged={onChanged} /> : null}
    </>
  );
}
