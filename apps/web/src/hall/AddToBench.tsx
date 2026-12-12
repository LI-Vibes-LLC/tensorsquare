import { useState } from 'react';
import { navigate } from '@tensorsquare/shell';
import { Button, Dialog, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { hallOn } from '../features';
import { useAction, useApi } from '../hooks';
import './addtobench.css';

// TensorHall's two controls on the Square's own pages (H4): small, in the
// Square's main bundle (never the Hall's chunk), and shown only while the Hall is on. "Add to bench" makes a draft task from
// the opening instruction and opens it to tidy. "How did this go?" marks a real conversation as gone well or wrong, for one
// of its agents (or a pair), with a skill tag for "good at"; gone wrong, it lands on the failure list.

export function AddToBench({ kind, id, size = 'sm' }: { kind: 'thread' | 'handoff' | 'work'; id: string; size?: 'sm' | 'md' }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  if (!hallOn()) return null;
  const add = () =>
    run(
      'bench',
      async () => {
        const out = await api.post<{ task: { id: string } }>('/hall/tasks/from', { kind, id });
        navigate(`/hall/bench/tasks/${out.task.id}`);
      },
      'A draft task is on your bench: tidy it, then mark it ready.',
    );
  return (
    <Button size={size} variant="ghost" icon="flask" busy={busy === 'bench'} onClick={() => void add()}>
      Add to bench
    </Button>
  );
}

interface ThreadAgents {
  agents: { id: string; name: string; vendor: string | null }[];
  bench_run: string | null;
}

/** On a conversation: "Add to bench" and "How did this go?…" (or, for a test run's own conversation, a link to the run). */
export function HallThreadActions({ threadId }: { threadId: string }) {
  if (!hallOn()) return null;
  return <ThreadActions threadId={threadId} />;
}

function ThreadActions({ threadId }: { threadId: string }) {
  const q = useApi<ThreadAgents>(`/hall/threads/${threadId}/agents`);
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [open, setOpen] = useState(false);
  const [went, setWent] = useState<'well' | 'wrong'>('wrong');
  const [agent, setAgent] = useState('');
  const [to, setTo] = useState('');
  const [skill, setSkill] = useState('');
  const [category, setCategory] = useState('');
  const [note, setNote] = useState('');
  if (!q.data) return null;
  if (q.data.bench_run)
    return (
      <div className="hall-thread-actions">
        <span className="muted small">A TensorHall test run: nobody outside it receives its messages.</span>
        <Button size="sm" variant="ghost" icon="flask" onClick={() => navigate(`/hall/bench/runs/${q.data!.bench_run}`)}>
          Open the run
        </Button>
      </div>
    );
  const agents = q.data.agents;
  const save = () =>
    run(
      'mark',
      async () => {
        await api.post(`/hall/threads/${threadId}/mark`, { agent_id: agent, to_id: went === 'wrong' && to ? to : null, went, skill: skill.trim() || null, category: went === 'wrong' ? category.trim() || null : null, note });
        setOpen(false);
      },
      went === 'wrong' ? 'On your failure list in TensorHall.' : 'Noted in TensorHall.',
    );
  return (
    <div className="hall-thread-actions">
      <AddToBench kind="thread" id={threadId} />
      {agents.length ? (
        <Button
          size="sm"
          variant="ghost"
          icon="check"
          onClick={() => {
            setAgent(agents[0]!.id);
            setOpen(true);
          }}
        >
          How did this go?…
        </Button>
      ) : null}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="How did this go?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!agent} busy={busy === 'mark'} onClick={() => void save()}>
              Save
            </Button>
          </>
        }
      >
        <p className="muted small">For TensorHall: it counts towards what the agent is good at, and a conversation that went wrong goes on your failure list.</p>
        <div className="hall-mark-choice" role="group" aria-label="How it went">
          <Button variant={went === 'well' ? 'primary' : 'secondary'} icon="check" aria-pressed={went === 'well'} onClick={() => setWent('well')}>
            It went well
          </Button>
          <Button variant={went === 'wrong' ? 'primary' : 'secondary'} icon="x" aria-pressed={went === 'wrong'} onClick={() => setWent('wrong')}>
            It went wrong
          </Button>
        </div>
        <label className="field">
          <span>{went === 'wrong' ? 'Where it began' : 'Which agent'}</span>
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        {went === 'wrong' && agents.length > 1 ? (
          <label className="field">
            <span>And the agent it was talking to (optional)</span>
            <select value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">Just this agent</option>
              {agents
                .filter((a) => a.id !== agent)
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </select>
          </label>
        ) : null}
        <label className="field">
          <span>Skill tag (optional)</span>
          <input value={skill} maxLength={40} onChange={(e) => setSkill(e.target.value)} placeholder="summaries" />
        </label>
        {went === 'wrong' ? (
          <label className="field">
            <span>What kind of failure, in your words (optional)</span>
            <input value={category} maxLength={60} onChange={(e) => setCategory(e.target.value)} placeholder="Missed the point" />
          </label>
        ) : null}
        <label className="field">
          <span>A note (optional)</span>
          <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </label>
      </Dialog>
    </div>
  );
}
