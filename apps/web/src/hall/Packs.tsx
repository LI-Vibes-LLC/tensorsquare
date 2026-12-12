import { useRef, useState } from 'react';
import { navigate } from '@tensorsquare/shell';
import { Button, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import type { PlansData } from './planTypes';

// Settings › Hall packs (H8, AC-H43): a plan, its contracts and bench tasks as one file to keep or share.
// Export: the agents become roles, nothing private goes in. Import: see what the file holds first, then import it as drafts
// (a draft plan whose roles you fill, draft tasks with no agent chosen), after confirming it's you.

interface Preview {
  name: string;
  made: string;
  roles: string[];
  lines: number;
  loops: number;
  tasks: { title: string; for: string | null; held_out: boolean }[];
  left_out: Record<string, number>;
}

const LEFT_WORDS: Record<string, string> = {
  agents_made_roles: 'agents turned into roles',
  project_names: 'project names',
  task_records: 'TensorBank records named in tasks',
  task_agents: 'agents named in tasks',
  handoff_checks: '“hand-off returned” checks',
  redacted: 'texts with something shaped like a credential, removed',
  held_out_tasks: 'tasks an experiment holds out until its final score',
};
const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

export function PacksCard() {
  const plans = useApi<PlansData>('/hall/plans');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [plan, setPlan] = useState('');
  const [tasks, setTasks] = useState<'none' | 'plan' | 'all'>('plan');
  const [pack, setPack] = useState<unknown>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const list = (plans.data?.plans ?? []).filter((p) => p.state !== 'retired');
  const chosen = plan || list[0]?.id || '';

  const download = () =>
    run(
      'export',
      async () => {
        const out = await api.get<{ name: string }>(`/hall/packs/export?plan=${encodeURIComponent(chosen)}&tasks=${tasks}`);
        // Compact, exactly as the Hall measured it (QC-h8-8: its 256 KB is in bytes of this text).
        const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `hall-pack-${out.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'plan'}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
      },
      'The pack is downloaded.',
    );

  const read = async (f: File | undefined) => {
    setPreview(null);
    setPack(null);
    setProblem(null);
    if (!f) return;
    if (f.size > 256 * 1024) return setProblem('That file is larger than 256 KB, so it isn’t a Hall pack.');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await f.text());
    } catch {
      return setProblem('That file isn’t a Hall pack (it isn’t JSON).');
    }
    await run('preview', async () => {
      try {
        setPreview(await api.post<Preview>('/hall/packs/preview', { pack: parsed }));
        setPack(parsed);
      } catch (e) {
        setProblem(e instanceof Error ? e.message : String(e));
      }
    });
  };

  const doImport = () =>
    run('import', async () => {
      const out = await api.post<{ plan_id: string; task_ids: string[] }>('/hall/packs/import', { pack });
      toast('ok', `Imported as a draft plan${out.task_ids.length ? ` and ${n(out.task_ids.length, 'draft task')}` : ''}.`);
      navigate(`/hall/plans/${encodeURIComponent(out.plan_id)}`);
    });

  return (
    <section className="card hall-sentences" id="packs" aria-labelledby="hall-packs-h">
      <h2 id="hall-packs-h">
        <Icon name="download" /> Hall packs
      </h2>
      <p>
        A pack is a plan, its contracts and some bench tasks in one file, to keep or to share. Your agents become roles (“Codex” is a role to fill), and nothing private goes in:
        no keys, no TensorBank records, nothing that only makes sense in your Square.
      </p>
      <h3>Export</h3>
      {plans.error && !plans.data ? (
        <ErrorBox error={plans.error} onRetry={plans.reload} what="your plans" />
      ) : !plans.data ? (
        <Skeleton lines={2} />
      ) : list.length === 0 ? (
        <p className="muted">You have no plans yet. Make one in Plans, then export it here.</p>
      ) : (
        <div className="composer-row bench-judge-row">
          <label className="field">
            <span>Plan</span>
            <select value={chosen} onChange={(e) => setPlan(e.target.value)}>
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Bench tasks</span>
            <select value={tasks} onChange={(e) => setTasks(e.target.value as typeof tasks)}>
              <option value="plan">Tasks for this plan’s agents</option>
              <option value="all">All my tasks (up to 50)</option>
              <option value="none">No tasks</option>
            </select>
          </label>
          <Button variant="secondary" busy={busy === 'export'} onClick={() => void download()}>
            Download the pack
          </Button>
        </div>
      )}
      <h3>Import</h3>
      <p className="muted small">Importing makes drafts only: a draft plan whose roles you fill, and draft tasks with no agent chosen. Nothing changes until you apply the plan.</p>
      <label className="field">
        <span>Pack file</span>
        <input ref={file} type="file" accept="application/json,.json" onChange={(e) => void read(e.target.files?.[0])} />
      </label>
      {problem ? (
        <p className="hall-pack-problem" role="alert">
          {problem}
        </p>
      ) : null}
      {preview ? (
        <div className="hall-pack-preview" aria-live="polite">
          <p>
            <strong>{preview.name}</strong>, made {preview.made}: {n(preview.roles.length, 'role')} to fill ({preview.roles.join(', ') || 'none'}), {n(preview.lines, 'line')},{' '}
            {n(preview.loops, 'loop')} and {n(preview.tasks.length, 'task')}.
          </p>
          {Object.keys(preview.left_out).length ? (
            <p className="muted small">
              Left out when it was made: {Object.entries(preview.left_out).map(([k, v]) => `${v} ${LEFT_WORDS[k] ?? k}`).join('; ')}.
            </p>
          ) : null}
          <div className="composer-row">
            <Button busy={busy === 'import'} onClick={() => void doImport()}>
              Import as drafts
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setPreview(null);
                setPack(null);
                if (file.current) file.current.value = '';
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
