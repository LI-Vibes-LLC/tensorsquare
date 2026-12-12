import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { Button, ErrorBox, ReviewBadge, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { CopyRow } from './BotWizard';

// Get started (B, docs/first-workflow.md): connect one app, give a project its first sources, ask for research or a
// brief, then review and accept the result, saved as a record, without copying anything between chats.

export interface FirstRun {
  run_id: string | null;
  started: boolean;
  dismissed: boolean;
  project: string | null;
  started_at: string | null;
  mcp_url: string;
  connect: { done: boolean; connections: { id: string; name: string; kind: string; created_at: string }[] };
  sources: { done: boolean; count: number; needed: number; records: { id: string; title: string; source: string; created_at: string }[] };
  ask: { done: boolean; kind: 'ask' | 'brief' | null; question: string | null; asked_at: string | null; work_id: string | null; status: 'pending' | 'done' | 'cancelled' | null; cancel_reason: string | null };
  wake: { woken: boolean; by: string[]; prompt: string | null };
  result: { done: boolean; record: { id: string; title: string; body_md: string; review_state: string; created_at: string; revision_id: string | null } | null };
  accepted: { done: boolean; at: string | null; record_id: string | null; elapsed_ms: number | null };
}

const POLL_MS = 5000;

/** 3 min 20 s, 1 h 5 min, 2 days 3 h. */
export function took(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.floor(h / 24)} days${h % 24 ? ` ${h % 24} h` : ''}`;
}

function Step({ n, title, done, active, children }: { n: number; title: string; done: boolean; active: boolean; children: React.ReactNode }) {
  return (
    <section className={`card start-step${active ? ' active' : ''}`} aria-current={active ? 'step' : undefined}>
      <div className="card-head">
        <h2>
          {done ? <Icon name="check" /> : <span className="step-n">{n}</span>} {title}
        </h2>
      </div>
      {children}
    </section>
  );
}

export function Start() {
  const toast = useToast();
  const q = useApi<FirstRun>('/start');
  const [busy, setBusy] = useState('');
  const [project, setProject] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'ask' | 'brief'>('ask');
  const [question, setQuestion] = useState('');
  const [progress, setProgress] = useState(0);
  const d = q.data;

  // While the guide is open and not done, it is read again every few seconds (while the tab is shown) and when the tab is
  // come back to: a connection approved, a file imported or a result accepted elsewhere shows here (QC402-10).
  const open = !!d && d.started && !d.dismissed && !d.accepted.done;
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') q.reload();
    }, POLL_MS);
    const back = () => document.visibilityState === 'visible' && q.reload();
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
    };
  }, [open, q.reload]);

  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await fn();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const post = <T,>(path: string, body: unknown) => api.post<T>(path, body);

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!d) return <Skeleton lines={8} />;

  const begin = () => act('begin', async () => (q.setData(await post<FirstRun>('/start/begin', { project })), setProject('')));
  const addPage = () =>
    act('page', async () => {
      const r = await post<{ outcome: { status: string }; view: FirstRun }>('/start/page', { run_id: d.run_id, url });
      q.setData(r.view);
      setUrl('');
      toast(r.outcome.status === 'duplicate' ? 'info' : 'ok', r.outcome.status === 'duplicate' ? 'That page is already in your bank, in another record.' : 'Page saved');
    });
  const upload = (f: File) =>
    act('upload', async () => {
      const params = new URLSearchParams({ name: f.name, project: d.project ?? '' });
      const r = await api.upload<{ status: string; error?: string }>(`/uploads/file?${params}`, f, setProgress);
      if (r.status === 'rejected') throw new Error(r.error ?? 'The file wasn’t saved.');
      toast('ok', r.status === 'duplicate' ? 'That file is already in your bank.' : 'File saved');
      q.reload();
    });
  const ask = () =>
    act('ask', async () => {
      const r = await post<{ outcome: { queued: boolean; message?: string }; view: FirstRun }>('/start/ask', { run_id: d.run_id, kind, ...(kind === 'ask' ? { question } : {}) });
      q.setData(r.view);
      if (!r.outcome.queued) toast('info', r.outcome.message ?? 'Nothing was queued.');
    });
  const decide = (decision: 'accept' | 'reject') => act(decision, async () => q.setData(await post<FirstRun>('/start/decide', { run_id: d.run_id, decision, record_id: d.result.record?.id, revision_id: d.result.record?.revision_id ?? null })));

  if (!d.started || d.dismissed || !d.project) {
    return (
      <div className="page">
        <header className="page-head">
          <div>
            <h1>Get started</h1>
            <p className="muted">
              Your first useful result, start to finish: connect an AI app, give a project its first sources, ask for research or a brief, and accept what comes back. It is saved in your bank, and nothing is copied
              between chats.
            </p>
          </div>
        </header>
        <section className="card">
          <label className="field">
            <span>Which project are your first sources for?</span>
            <input value={project} maxLength={80} placeholder="e.g. Launch plan" onChange={(e) => setProject(e.target.value)} />
          </label>
          <Button variant="primary" busy={busy === 'begin'} disabled={!project.trim()} onClick={() => void begin()}>
            Start
          </Button>
        </section>
      </div>
    );
  }

  const step = !d.connect.done ? 1 : !d.sources.done ? 2 : !d.ask.done || d.ask.status === 'cancelled' ? 3 : !d.result.done ? 4 : !d.accepted.done ? 5 : 6;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Get started</h1>
          <p className="muted">
            Project <strong>{d.project}</strong>, started <Time value={d.started_at} />.
          </p>
        </div>
        <div className="row-gap">
          <Button size="sm" variant="ghost" onClick={() => void act('restart', async () => q.setData(await post<FirstRun>('/start/begin', { project: d.project })))}>
            Start again
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void act('dismiss', async () => q.setData(await post<FirstRun>('/start/dismiss', { run_id: d.run_id })))}>
            Hide the guide
          </Button>
        </div>
      </header>

      <Step n={1} title="Connect an AI app" done={d.connect.done} active={step === 1}>
        {d.connect.done ? (
          <p className="small">Connected: {d.connect.connections.map((c) => c.name).join(', ')}.</p>
        ) : (
          <div className="small">
            <p>Add TensorBank to ChatGPT or Claude as a connector (custom MCP server) with this address, then approve it when TensorBank asks. This step completes on its own once it is connected.</p>
            <CopyRow value={d.mcp_url} label="Server URL" />
            <p className="muted">
              ChatGPT: Settings › Apps › Create (Developer mode). Claude: Settings › Connectors › Add custom connector. More in <Link to="/connections">Connections</Link>.
            </p>
          </div>
        )}
      </Step>

      <Step n={2} title={`Give ${d.project} its first sources`} done={d.sources.done} active={step === 2}>
        <p className="small muted">
          {plural(d.sources.count, 'source')} so far{d.sources.needed > 1 ? ` (a brief needs ${d.sources.needed})` : ''}. Paste a web page’s address, or upload files (Markdown, text, PDF, Word, HTML, CSV, JSON).
        </p>
        <div className="row-gap">
          <input aria-label="Page address" value={url} placeholder="https://…" maxLength={2000} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && url.trim() && void addPage()} />
          <Button busy={busy === 'page'} disabled={!url.trim()} onClick={() => void addPage()}>
            Add page
          </Button>
          <label className="btn btn-secondary btn-md">
            {busy === 'upload' ? `Uploading… ${Math.round(progress * 100)}%` : 'Upload a file'}
            <input type="file" hidden disabled={!!busy} onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
          </label>
        </div>
        {d.sources.records.length ? (
          <ul className="plain-list small">
            {d.sources.records.map((r) => (
              <li key={r.id}>
                <Link to={`/library?r=${r.id}`}>{r.title}</Link> <span className="muted">· {r.source}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </Step>

      <Step n={3} title="Ask for research or a brief" done={d.ask.done && d.ask.status !== 'cancelled'} active={step === 3}>
        {d.ask.done && d.ask.status !== 'cancelled' ? (
          <p className="small">
            Asked <Time value={d.ask.asked_at} />: {d.ask.question}
          </p>
        ) : (
          <div className="small">
            {d.ask.status === 'cancelled' ? <p className="muted">The last request was withdrawn ({d.ask.cancel_reason ?? 'cancelled'}): ask again.</p> : null}
            <div className="row-gap" role="radiogroup" aria-label="What to ask for">
              <label>
                <input type="radio" checked={kind === 'ask'} onChange={() => setKind('ask')} /> Research: a question answered from these sources
              </label>
              <label>
                <input type="radio" checked={kind === 'brief'} onChange={() => setKind('brief')} /> The project’s brief
              </label>
            </div>
            {kind === 'ask' ? (
              <textarea aria-label="Your question" rows={2} maxLength={500} value={question} placeholder="What do these sources say about…?" onChange={(e) => setQuestion(e.target.value)} />
            ) : null}
            <Button variant="primary" busy={busy === 'ask'} disabled={!d.sources.count || (kind === 'ask' && question.trim().length < 3)} onClick={() => void ask()}>
              Ask
            </Button>
          </div>
        )}
      </Step>

      <Step n={4} title="Your app does the work" done={d.result.done} active={step === 4}>
        {d.result.done ? (
          <p className="small">The result is back.</p>
        ) : d.ask.status === 'pending' ? (
          <div className="small">
            {d.wake.woken ? (
              <>
                <p>{d.wake.by.join(', ')} is told there is work and picks it up on its own. This page updates when the result is saved.</p>
                {d.wake.prompt ? (
                  <details>
                    <summary className="muted">Or tell it yourself</summary>
                    <CopyRow value={d.wake.prompt} label="Instruction" />
                  </details>
                ) : null}
              </>
            ) : (
              <>
                <p>Nothing wakes your app for this yet, so tell it once, in a chat where TensorBank is connected (it fetches the work itself; nothing else is copied):</p>
                {d.wake.prompt ? <CopyRow value={d.wake.prompt} label="Instruction" /> : null}
                <p className="muted">
                  To have it woken by itself next time, subscribe it to new work in <Link to="/operations?tab=schedules">Operations › Schedules</Link>, or add a trigger in <Link to="/operations?tab=workers">Operations › Workers</Link>.
                </p>
              </>
            )}
          </div>
        ) : (
          <p className="small muted">Waiting for your request.</p>
        )}
      </Step>

      <Step n={5} title="Review and accept it" done={d.accepted.done} active={step === 5}>
        {d.result.record ? (
          <div className="small">
            <p>
              <Link to={`/library?r=${d.result.record.id}`}>{d.result.record.title}</Link> <ReviewBadge state={d.result.record.review_state} />
            </p>
            <div className="start-result">
              <Markdown text={d.result.record.body_md} />
            </div>
            {!d.accepted.done ? (
              <div className="row-gap">
                <Button variant="primary" busy={busy === 'accept'} onClick={() => void decide('accept')}>
                  Accept and save
                </Button>
                <Button variant="ghost" busy={busy === 'reject'} onClick={() => void decide('reject')}>
                  Reject (ask again)
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="small muted">The result appears here to review.</p>
        )}
      </Step>

      {d.accepted.done ? (
        <section className="card">
          <div className="card-head">
            <h2>
              <Icon name="check" /> Done
            </h2>
          </div>
          <p className="small">
            Your first result is accepted and saved{d.accepted.record_id ? <> as <Link to={`/library?r=${d.accepted.record_id}`}>a record</Link></> : null}
            {d.accepted.elapsed_ms !== null ? `, ${took(d.accepted.elapsed_ms)} after you started` : ''}. Ask again from Ask, or make it repeatable from there.
          </p>
        </section>
      ) : null}
    </div>
  );
}
