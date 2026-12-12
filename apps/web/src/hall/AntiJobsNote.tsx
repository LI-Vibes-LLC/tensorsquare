import { Link } from '@tensorsquare/shell';
import { Icon } from '@tensorsquare/ui';
import { qs } from '../api';
import { hallOn } from '../features';
import { useApi } from '../hooks';
import { useRoster } from '../roster';
import { enforceWords, type AntiJobs } from './antiJobWords';

/**
 * Where a schedule for an agent is made or changed (the Square's Schedules screen): that agent's anti-jobs (TensorHall
 * H2), so the owner checks them before the agent is woken. Only while the Hall is on; nothing otherwise.
 * Small and in the Square's own chunk; the rest of the Hall loads with its screens.
 */
export function AntiJobsNote({ agentId }: { agentId: string }) {
  const on = hallOn();
  const q = useApi<AntiJobs>(on && agentId ? `/hall/anti-jobs${qs({ agent: agentId, limit: 5 })}` : null);
  const names = new Map(useRoster().list.map((p) => [p.id, p.name] as const));
  if (!on || !q.data || !q.data.anti_jobs.length) return null;
  return (
    <div className="callout tone-warn small" role="note">
      <Icon name="shield" />
      <div className="callout-body">
        <div className="callout-title">Before it runs: this agent’s anti-jobs</div>
        <ul className="hall-note-list">
          {q.data.anti_jobs.map((j) => (
            <li key={j.id}>
              “{j.words}” <span className="muted">{enforceWords(j.enforce, names)}</span>
            </li>
          ))}
        </ul>
        {q.data.next ? <Link to="/hall/settings#anti-jobs">More of its anti-jobs, in TensorHall’s Settings</Link> : null}
      </div>
    </div>
  );
}
