import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { ApiError, bankApi } from '../api';
import type { PrincipalView } from '../types';

// An agent's Memory access tab: what it may read in the owner's TensorBank and where it saves, with a
// live count of what it can see. Kept in the Bank (its policy for this agent, applied to every Bank tool call); the
// Square shows the common choices and links to the Bank for the rest.

type Rule = { field: string; value: string };
interface BankPolicy {
  read: { everything?: boolean; team: boolean; allow: Rule[]; deny: Rule[] };
  write: { project: string; perHour: number; projects?: string[] };
}
interface BankAgentView {
  id: string;
  policy: BankPolicy;
  custom_policy: boolean;
  /** The policy as the Bank holds it, by hash: a save names the one it was edited from (QC78-1). */
  policy_rev: string;
  writes: number;
  searches_7d: number;
  reads_7d: number;
  last_used_at: string | null;
  preview: { readable: number; total: number; sample: { id: string; title: string }[] };
}

type Reach = 'everything' | 'team' | 'allowed';
const REACH: { id: Reach; title: string; detail: string }[] = [
  { id: 'everything', title: 'Everything agents may reach', detail: 'Your notes, documents and sources: for an agent you trust with your memory, such as your own assistant. Tags you deny below still apply. Never another agent’s saves.' },
  { id: 'team', title: 'Only what it saved', detail: 'The default: it starts with nothing of yours and builds its own memory.' },
  { id: 'allowed', title: 'Only what you allow', detail: 'Nothing but the projects, types and tags you allow in TensorBank.' },
];

function reachOf(p: BankPolicy): Reach {
  if (p.read.everything) return 'everything';
  return p.read.team ? 'team' : 'allowed';
}

const tagList = (s: string) =>
  s
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

/** Keyed by the agent: nothing of one agent's policy is ever shown, or saved, for another. */
export function MemoryAccess({ p }: { p: PrincipalView }) {
  return <MemoryAccessFor key={p.id} p={p} />;
}

function MemoryAccessFor({ p }: { p: PrincipalView }) {
  const toast = useToast();
  const [view, setView] = useState<BankAgentView>();
  const [error, setError] = useState<ApiError>();
  const [reach, setReach] = useState<Reach>('team');
  const [deny, setDeny] = useState('');
  const [saves, setSaves] = useState(true);
  const [inbox, setInbox] = useState('');
  const [busy, setBusy] = useState(false);

  const show = useCallback((v: BankAgentView) => {
    setView(v);
    setReach(reachOf(v.policy));
    setDeny(
      v.policy.read.deny
        .filter((r) => r.field === 'tag')
        .map((r) => r.value)
        .join(', '),
    );
    setSaves(v.policy.write.perHour > 0);
    setInbox(v.policy.write.project);
  }, []);

  const load = useCallback(() => {
    setError(undefined);
    bankApi
      .get<BankAgentView>(`/agents/${encodeURIComponent(p.id)}`)
      .then((v) => (v.id === p.id ? show(v) : setError(new ApiError(0, 'error', 'TensorBank answered about another agent.'))))
      .catch((e: unknown) => setError(e instanceof ApiError ? e : new ApiError(0, 'error', String(e))));
  }, [p.id, show]);
  useEffect(load, [load]);

  if (error?.code === 'not_found') {
    return (
      <Empty icon="database" title="Not in TensorBank yet">
        Your Square tells TensorBank about a new agent within a minute. Come back shortly.
      </Empty>
    );
  }
  if (error) return <ErrorBox error={error} onRetry={load} />;
  if (!view) return <Skeleton lines={6} />;

  const others = view.policy.read.deny.filter((r) => r.field !== 'tag');
  const save = async () => {
    if (view.id !== p.id) return;
    setBusy(true);
    try {
      const policy: BankPolicy = {
        read: { ...view.policy.read, everything: reach === 'everything', team: reach === 'team', deny: [...others, ...tagList(deny).map((value) => ({ field: 'tag', value }))] },
        // An existing limit stays as it is; turning saving on from off starts at 60 an hour.
        write: { ...view.policy.write, project: inbox.trim() || view.policy.write.project, perHour: saves ? (view.policy.write.perHour > 0 ? view.policy.write.perHour : 60) : 0 },
      };
      // Named by the policy it was edited from: one changed since (another tab, Stop sharing) is never overwritten (QC78-1).
      const saved = await bankApi.put<BankAgentView>(`/agents/${encodeURIComponent(p.id)}/policy`, { policy, expected_rev: view.policy_rev });
      if (saved.id === p.id) show(saved);
      toast('ok', 'Memory access saved.');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'conflict') {
        // Nothing was saved: the access as it is now, to review before changing it again.
        toast('err', `${p.name}’s memory access changed meanwhile, so nothing was saved. Here it is as it is now: review it and make your change again.`);
        setView(undefined);
        load();
        return;
      }
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid-2">
      <section className="card">
        <div className="card-head">
          <h2>What {p.name} may read</h2>
          {view.custom_policy ? null : <Badge>default</Badge>}
        </div>
        <div className="choice-grid" style={{ gridTemplateColumns: '1fr' }}>
          {REACH.map((r) => (
            <button key={r.id} type="button" className={reach === r.id ? 'choice selected' : 'choice'} aria-pressed={reach === r.id} onClick={() => setReach(r.id)}>
              <span className="choice-title">{r.title}</span>
              <span className="choice-detail muted small">{r.detail}</span>
            </button>
          ))}
        </div>
        <label className="field" style={{ marginTop: 12 }}>
          <span>Never these tags (comma-separated)</span>
          <input value={deny} maxLength={800} onChange={(e) => setDeny(e.target.value)} placeholder="sensitive, health, finance" />
        </label>
        {others.length || view.policy.read.allow.length ? (
          <p className="muted small">
            Also {view.policy.read.allow.length} allow and {others.length} other deny rules, kept as they are. <a href={`/bank/agents?id=${encodeURIComponent(p.id)}`}>Edit them in TensorBank</a>
          </p>
        ) : null}
        <div className="checks" style={{ marginTop: 8 }}>
          <label>
            <input type="checkbox" checked={saves} onChange={(e) => setSaves(e.target.checked)} /> It may save memories (unreviewed until you confirm them)
          </label>
        </div>
        {saves ? (
          <label className="field">
            <span>Its saves go to the project</span>
            <input value={inbox} maxLength={80} onChange={(e) => setInbox(e.target.value)} />
          </label>
        ) : null}
        <div style={{ display: 'flex', marginTop: 12, gap: 8 }}>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
          <a className="btn btn-ghost btn-md" href={`/bank/agents?id=${encodeURIComponent(p.id)}`}>
            All rules in TensorBank
          </a>
        </div>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>What it can see now</h2>
        </div>
        <p>
          <strong>{view.preview.readable.toLocaleString()}</strong> <span className="muted">of {view.preview.total.toLocaleString()} memories</span>
        </p>
        {view.preview.sample.length ? (
          <ul className="plain-list">
            {view.preview.sample.map((r) => (
              <li key={r.id}>
                <a href={`/bank/library?r=${encodeURIComponent(r.id)}`}>{r.title}</a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">Nothing yet.</p>
        )}
        <div className="switch-row">
          <span>Saved</span>
          <span className="muted">{view.writes}</span>
        </div>
        <div className="switch-row">
          <span>Searches and reads, last 7 days</span>
          <span className="muted">
            {view.searches_7d} · {view.reads_7d}
          </span>
        </div>
        <div className="switch-row">
          <span>Last used its memory</span>
          <span className="muted">{view.last_used_at ? <Time value={view.last_used_at} /> : 'never'}</span>
        </div>
      </section>
    </div>
  );
}
