import { useCallback, useEffect, useState } from 'react';
import { Button, Empty, ErrorBox, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { ApiError, bankApi } from '../api';
import { googleOn } from '../features';
import type { PrincipalView } from '../types';

// An assistant's Memory access tab (assistants and bots, W4): one of the owner's own AI apps reads their TensorBank as
// the owner's apps do, capped by the deny rules set here (the Bank's limits for that connection, saved through the
// Square's authority path, bank/proxy.ts changeReadLimits). A bot's tab is MemoryAccess.tsx.

type Rule = { field: string; value: string };
interface BankConnection {
  id: string;
  /** The deny rules as the Bank stores them (JSON), or null for none: a save names the text it was edited from. */
  read_limits: string | null;
  memories_saved: number;
  submissions: { accepted: number; rejected: number } | null;
  last_used_at: string | null;
}

/**
 * One field's deny rules as a list, each value kept exactly as stored (QC1-3: a project's name may hold a comma, so the
 * values are never joined into one text and split again): remove one, or add one.
 */
function RuleList({ label, values, onChange, placeholder }: { label: string; values: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const v = draft.trim();
    if (v && !values.includes(v)) onChange([...values, v]);
    setDraft('');
  };
  return (
    <div className="field" style={{ marginTop: 12 }}>
      <span>{label}</span>
      {values.length ? (
        <ul className="plain-list">
          {values.map((v) => (
            <li key={v} className="row" style={{ gap: 8 }}>
              <span>{v}</span>
              <Button size="sm" variant="ghost" icon="x" aria-label={`Remove ${v}`} onClick={() => onChange(values.filter((x) => x !== v))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">None.</p>
      )}
      <div className="row" style={{ gap: 8 }}>
        <input
          value={draft}
          maxLength={100}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button size="sm" disabled={!draft.trim()} onClick={add}>
          Add
        </Button>
      </div>
    </div>
  );
}

function rulesOf(c: BankConnection): Rule[] {
  try {
    const r = c.read_limits ? (JSON.parse(c.read_limits) as unknown) : [];
    return Array.isArray(r) ? (r as Rule[]) : [];
  } catch {
    return [];
  }
}

/** Keyed by the assistant: nothing of one assistant's limits is ever shown, or saved, for another. */
export function AssistantMemoryAccess({ p }: { p: PrincipalView }) {
  return <AssistantMemoryAccessFor key={p.id} p={p} />;
}

function AssistantMemoryAccessFor({ p }: { p: PrincipalView }) {
  const toast = useToast();
  const [conn, setConn] = useState<BankConnection | null>();
  const [error, setError] = useState<ApiError>();
  const [tags, setTags] = useState<string[]>([]);
  const [projects, setProjects] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const show = useCallback((c: BankConnection | null) => {
    setConn(c);
    if (!c) return;
    const rules = rulesOf(c);
    setTags(rules.filter((r) => r.field === 'tag').map((r) => r.value));
    setProjects(rules.filter((r) => r.field === 'project').map((r) => r.value));
  }, []);

  const load = useCallback(() => {
    setError(undefined);
    bankApi
      .get<{ connections: BankConnection[] }>('/connections')
      .then((v) => show(v.connections.find((c) => c.id === p.id) ?? null))
      .catch((e: unknown) => setError(e instanceof ApiError ? e : new ApiError(0, 'error', String(e))));
  }, [p.id, show]);
  useEffect(load, [load]);

  if (error) return <ErrorBox error={error} onRetry={load} />;
  if (conn === undefined) return <Skeleton lines={6} />;
  if (conn === null) {
    return (
      <Empty icon="database" title="Not in TensorBank yet">
        Your Square tells TensorBank about a new assistant within a minute. Come back shortly.
      </Empty>
    );
  }

  const others = rulesOf(conn).filter((r) => r.field !== 'tag' && r.field !== 'project');
  const save = async () => {
    if (conn.id !== p.id) return;
    setBusy(true);
    try {
      const deny = [...others, ...tags.map((value) => ({ field: 'tag', value })), ...projects.map((value) => ({ field: 'project', value }))];
      // Named by the limits it was edited from: ones changed since (another tab, Stop sharing) are never overwritten.
      await bankApi.put(`/connections/${encodeURIComponent(p.id)}/limits`, { deny, expected: conn.read_limits ?? null });
      toast('ok', 'Memory access saved.');
      load();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'conflict') {
        toast('err', `${p.name}’s limits changed meanwhile, so nothing was saved. Here they are as they are now: review them and make your change again.`);
        setConn(undefined);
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
        </div>
        <p className="muted">
          Everything your own apps may read in TensorBank, less what you exclude here: your notes, documents and sources, your bots’ and other assistants’ saves, and your Square’s history summaries.
          {googleOn() ? ' Gmail only from the labels you share.' : ''}
        </p>
        <RuleList label="Never these tags" values={tags} onChange={setTags} placeholder="sensitive" />
        <RuleList label="Never these projects" values={projects} onChange={setProjects} />
        {others.length ? <p className="muted small">Also {others.length} other deny rules, kept as they are.</p> : null}
        <p className="muted small">A limited assistant is not given AI work that carries your own notes.</p>
        <div style={{ display: 'flex', marginTop: 12, gap: 8 }}>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>How it has used your memory</h2>
        </div>
        <div className="switch-row">
          <span>Memories saved</span>
          <span className="muted">{conn.memories_saved}</span>
        </div>
        <div className="switch-row">
          <span>AI work accepted · rejected</span>
          <span className="muted">
            {conn.submissions?.accepted ?? 0} · {conn.submissions?.rejected ?? 0}
          </span>
        </div>
        <div className="switch-row">
          <span>Last used</span>
          <span className="muted">{conn.last_used_at ? <Time value={conn.last_used_at} /> : 'never'}</span>
        </div>
      </section>
    </div>
  );
}
