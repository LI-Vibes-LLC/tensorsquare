import { useState } from 'react';
import { api, ApiError } from '../api';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { Badge, Button, Empty, ErrorBox, Skeleton, useToast } from './ui';

type Kind = 'fact' | 'preference' | 'instruction';
type Scope = 'everywhere' | 'project' | 'agent';

interface Proposal {
  id: string;
  kind: Kind;
  text: string;
  scope_kind: Scope;
  scope_value: string | null;
  scope_label: string;
  evidence: { id: string; title: string }[];
  evidence_total: number;
  times: number;
  authors: { id: string; name: string }[];
}

interface LessonsData {
  proposals: Proposal[];
  waiting: number;
  per_day: number;
  mutes: { id: string; name: string }[];
  bots: { id: string; name: string }[];
}

const TONE = { fact: 'info', preference: 'violet', instruction: 'accent' } as const;

/**
 * Review → Lessons (D, docs/lessons.md): what ChatGPT proposes to learn from your corrections of AI and bots. Nothing is
 * adopted until you adopt it (as you edit it); declining one means it isn't proposed again.
 */
export function LessonsLane() {
  const q = useApi<LessonsData>('/lessons');
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const run = async (key: string, f: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try {
      await f();
      toast('ok', done);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const d = q.data;
  return (
    <div className="lessons">
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d && q.loading ? <Skeleton lines={5} height={40} /> : null}
      {d ? (
        <>
          <div className="row-gap small lessons-bar">
            <span className="muted">
              When you correct what AI or a bot wrote, ChatGPT proposes what it teaches, once a day. Shown a day:
            </span>
            <input
              type="number"
              min={0}
              max={50}
              defaultValue={d.per_day}
              aria-label="Lessons shown a day"
              className="lessons-per-day"
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (n !== d.per_day && Number.isInteger(n)) void run('per-day', () => api.put('/lessons/settings', { per_day: n }), n ? `${plural(n, 'lesson')} a day` : 'Learning from corrections is off');
              }}
            />
            {d.waiting ? <span className="muted">· {d.waiting} more waiting for another day</span> : null}
          </div>
          {d.mutes.length ? (
            <p className="small muted">
              Not learning from corrections of:{' '}
              {d.mutes.map((m, i) => (
                <span key={m.id}>
                  {i ? ', ' : ''}
                  {m.name}{' '}
                  <button type="button" className="link-btn" onClick={() => void run(`unmute:${m.id}`, () => api.post('/lessons/mute', { principal_id: m.id, mute: false }), `Learning from ${m.name}'s corrections again`)}>
                    unmute
                  </button>
                </span>
              ))}
            </p>
          ) : null}
          {!d.proposals.length ? (
            <Empty icon="check" title="No lessons to review">
              Edit what an AI or a bot wrote, and what your corrections teach is proposed here.
            </Empty>
          ) : (
            <ul className="upkeep-list">
              {d.proposals.map((p) => (
                <LessonItem key={p.id} p={p} bots={d.bots} busy={busy} run={run} />
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}

function LessonItem({ p, bots, busy, run }: { p: Proposal; bots: LessonsData['bots']; busy: string; run: (key: string, f: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<Kind>(p.kind);
  const [text, setText] = useState(p.text);
  const [scope, setScope] = useState<Scope>(p.scope_kind);
  // A project's name and a bot are kept apart (QC394-12): switching the scope never carries one into the other.
  const [project, setProject] = useState(p.scope_kind === 'project' ? (p.scope_value ?? '') : '');
  const [bot, setBot] = useState(p.scope_kind === 'agent' && p.scope_value && bots.some((b) => b.id === p.scope_value) ? p.scope_value : (bots[0]?.id ?? ''));
  const value = scope === 'project' ? project.trim() : scope === 'agent' ? bot : '';
  const ready = scope === 'everywhere' || !!value;
  const adopt = () =>
    run(
      `adopt:${p.id}`,
      () => api.post(`/lessons/${p.id}/adopt`, editing ? { kind, text: text.trim(), scope_kind: scope, scope_value: scope === 'everywhere' ? null : value } : {}),
      'Adopted: saved as your memory',
    );
  return (
    <li className="upkeep-item">
      <div className="row-gap">
        <Badge tone={TONE[p.kind]}>{p.kind}</Badge>
        <strong>{p.text}</strong>
        <span className="grow" />
        <span className="muted small">{p.scope_label}</span>
        {p.times > 1 ? <span className="muted small">· proposed {p.times} times</span> : null}
      </div>
      <div className="muted small row-gap">
        {p.evidence.length ? (
          <span>
            From your corrections of{' '}
            {p.evidence.slice(0, 3).map((e, i) => (
              <span key={e.id}>
                {i ? ', ' : ''}
                <Link to={`/library?r=${encodeURIComponent(e.id)}`}>{e.title}</Link>
              </span>
            ))}
            {p.evidence_total > 3 ? ` and ${p.evidence_total - 3} more` : ''}
          </span>
        ) : null}
        {p.authors.length ? <span>· written by {p.authors.map((a) => a.name).join(', ')}</span> : null}
      </div>
      {editing ? (
        <div className="form-grid small">
          <label>
            <span className="muted">Kind</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
              <option value="fact">Fact</option>
              <option value="preference">Preference</option>
              <option value="instruction">Instruction</option>
            </select>
          </label>
          <label>
            <span className="muted">Applies to</span>
            <select value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
              <option value="everywhere">Everywhere</option>
              <option value="project">One project</option>
              <option value="agent">One bot</option>
            </select>
          </label>
          {scope === 'project' ? (
            <label>
              <span className="muted">Project</span>
              <input value={project} maxLength={80} onChange={(e) => setProject(e.target.value)} />
            </label>
          ) : null}
          {scope === 'agent' ? (
            <label>
              <span className="muted">Bot</span>
              <select value={bot} onChange={(e) => setBot(e.target.value)}>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="span-all">
            <span className="muted">Lesson</span>
            <textarea rows={2} maxLength={300} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
        </div>
      ) : null}
      <div className="row-gap">
        <Button size="sm" variant="primary" busy={busy === `adopt:${p.id}`} disabled={editing && !ready} onClick={() => void adopt()}>
          {editing ? 'Adopt as edited' : 'Adopt'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setEditing((x) => !x)}>
          {editing ? 'Cancel edit' : 'Edit'}
        </Button>
        <Button size="sm" variant="ghost" icon="x" busy={busy === `decline:${p.id}`} onClick={() => void run(`decline:${p.id}`, () => api.post(`/lessons/${p.id}/decline`, {}), 'Declined: it won’t be proposed again')}>
          Decline
        </Button>
        <span className="grow" />
        {p.authors.map((a) => (
          <button key={a.id} type="button" className="link-btn small" onClick={() => void run(`mute:${a.id}`, () => api.post('/lessons/mute', { principal_id: a.id, mute: true }), `Not learning from ${a.name}'s corrections`)}>
            Stop learning from {a.name}
          </button>
        ))}
      </div>
    </li>
  );
}
