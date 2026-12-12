import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { MakeRepeatable } from '../components/MakeRepeatable';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Empty, ErrorBox, OriginBadge, ReviewBadge, Skeleton, Tabs, Time, useToast } from '../components/ui';
import { showsReview } from '../format';
import { useApi } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import type { AskItem, SearchHit } from '../types';
import { ContextPackPanel } from './ContextPack';

// Ask mode: TensorBank finds the evidence immediately; ChatGPT (through the owner's subscription,
// GPT-6.1 Sol per the answer playbook) writes the cited answer when it next does TensorBank work,
// or at once if the owner pastes the prompt into ChatGPT.
// Context pack mode (?mode=pack) previews what an app is handed when it asks for context on a task.

const POLL_MS = 15_000;

type Mode = 'ask' | 'pack';

export function Ask() {
  const loc = useLocation();
  const mode: Mode = loc.query.get('mode') === 'pack' ? 'pack' : 'ask';
  const modeTabs = (
    <div className="ask-mode-tabs">
      <Tabs<Mode>
        label="Ask modes"
        value={mode}
        onChange={(m) => navigate(withQuery(loc, { mode: m === 'ask' ? null : m }), { replace: true })}
        tabs={[
          { id: 'ask', label: 'Ask a question' },
          { id: 'pack', label: 'Context pack' },
        ]}
      />
    </div>
  );
  if (mode === 'pack') {
    return (
      <div className="page ask-page">
        <header className="page-head">
          <div>
            <h1>Ask</h1>
            <p className="muted">What ChatGPT, Claude or a bot gets when it asks TensorBank for context on a task.</p>
          </div>
        </header>
        {modeTabs}
        <ContextPackPanel />
      </div>
    );
  }
  return <AskQuestions modeTabs={modeTabs} />;
}

function AskQuestions({ modeTabs }: { modeTabs: ReactNode }) {
  const loc = useLocation();
  const selected = loc.query.get('q');
  const list = useApi<{ asks: AskItem[] }>('/ask');
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Nothing matched, so nothing was queued; the chat-only prompt can still be copied.
  const [noEvidence, setNoEvidence] = useState<{ message: string; prompt: string | null } | null>(null);
  const [fresh, setFresh] = useState<SearchHit[] | null>(null);
  const toast = useToast();
  const input = useRef<HTMLTextAreaElement>(null);

  const asks = list.data?.asks ?? [];
  // The open question by its own address: one replaced because its evidence changed (the server follows it to the
  // item that replaced it) is shown as that item, and the address moves to it.
  // Each answer is kept with the address it was fetched for, so one for a question selected before is never taken
  // for this one's replacement.
  const [detail, setDetail] = useState<{ for: string; item: AskItem } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!selected) return;
    let live = true;
    api
      .get<AskItem>(`/ask/${encodeURIComponent(selected)}`)
      .then((item) => live && setDetail({ for: selected, item }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [selected, tick]);
  const resolved = detail && detail.for === selected ? detail.item : null;
  useEffect(() => {
    if (selected && resolved && resolved.id !== selected) navigate(withQuery(loc, { q: resolved.id }), { replace: true });
  }, [selected, resolved?.id]);
  const current = asks.find((a) => a.id === selected) ?? resolved;
  const pending = asks.some((a) => a.status === 'pending') || current?.status === 'pending';

  // Answers arrive asynchronously; poll while any question is waiting.
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => {
      list.reload();
      setTick((n) => n + 1);
    }, POLL_MS);
    return () => clearInterval(t);
  }, [pending, list.reload]);

  // One question at a time (the button and Ctrl+Enter alike: QC364-2).
  const sending = useRef(false);
  const ask = async () => {
    const q = question.trim();
    if (q.length < 3 || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    setNoEvidence(null);
    try {
      const out = await api.post<{ queued: boolean; ask?: AskItem; evidence: SearchHit[]; message?: string; chatgpt_prompt?: string }>('/ask', { question: q });
      if (!out.queued || !out.ask) {
        setNoEvidence({ message: out.message ?? 'No records match this question yet.', prompt: out.chatgpt_prompt ?? null });
        return;
      }
      setFresh(out.evidence);
      // Cleared only if it is still what was sent: edits typed while it was on its way stay.
      setQuestion((cur) => (cur.trim() === q ? '' : cur));
      list.reload();
      navigate(withQuery(loc, { q: out.ask.id }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="page ask-page">
      <header className="page-head">
        <div>
          <h1>Ask</h1>
          <p className="muted">
            TensorBank finds the evidence now. ChatGPT writes a cited answer through your subscription (GPT-6.1 Sol, high effort).
          </p>
        </div>
      </header>
      {modeTabs}

      <form
        className="ask-box card"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <label className="sr-only" htmlFor="ask-input">
          Your question
        </label>
        <textarea
          id="ask-input"
          ref={input}
          rows={2}
          maxLength={500}
          placeholder="What did we decide about…?  Why did…?  What do we know about…?"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void ask();
            }
          }}
          autoFocus
        />
        <div className="ask-actions">
          <span className="muted small">Ctrl+Enter to ask · answers cite only your records</span>
          <Button variant="primary" type="submit" icon="send" busy={busy} disabled={question.trim().length < 3}>
            Ask
          </Button>
        </div>
        {error ? <div className="form-error" role="alert">{error}</div> : null}
        {noEvidence ? (
          <div className="callout tone-info" role="status">
            <Icon name="info" />
            <div className="grow">
              <span>{noEvidence.message}</span>
              {noEvidence.prompt ? (
                <>
                  <p className="muted small">You can still ask ChatGPT to search TensorBank and answer in the chat (nothing is saved here).</p>
                  <Button
                    icon="copy"
                    onClick={() => {
                      const prompt = noEvidence.prompt!;
                      navigator.clipboard.writeText(prompt).then(
                        () => toast('ok', 'Prompt copied. Paste it into a ChatGPT chat with TensorBank on.'),
                        () => toast('err', 'Copy failed. Select the prompt text and copy it manually.'),
                      );
                    }}
                  >
                    Copy prompt for ChatGPT
                  </Button>
                  <details>
                    <summary className="muted">Show the prompt</summary>
                    <pre className="cmd">{noEvidence.prompt}</pre>
                  </details>
                </>
              ) : null}
            </div>
          </div>
        ) : null}
      </form>

      <div className="ask-layout">
        <section className="ask-history" aria-label="Your questions">
          <h2 className="section-label">Your questions</h2>
          {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : null}
          {!list.data && list.loading ? <Skeleton lines={4} /> : null}
          {list.data && asks.length === 0 ? <p className="muted small">Questions you ask appear here with their answers.</p> : null}
          <ul>
            {asks.map((a) => (
              <li key={a.id}>
                <Link to={withQuery(loc, { q: a.id })} className={a.id === selected ? 'ask-item active' : 'ask-item'} aria-current={a.id === selected || undefined}>
                  <span className={`ask-dot status-${a.status}`} aria-hidden="true" />
                  <span className="grow ellipsis">{a.question}</span>
                  <span className="muted small">
                    <Time value={a.created_at} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <section className="ask-detail" aria-live="polite">
          {current ? (
            <AskDetail
              a={current}
              evidenceSnippets={fresh}
              onChanged={list.reload}
              onCopied={() => toast('ok', 'Prompt copied. Paste it into ChatGPT (chat mode) with TensorBank on.')}
            />
          ) : (
            <Empty icon="ask" title="Ask your memory bank">
              Ask a question in plain words. TensorBank shows the records it found right away and queues the question for ChatGPT, which answers
              from those records only and marks anything you haven't confirmed.
            </Empty>
          )}
        </section>
      </div>
    </div>
  );
}

function AskDetail({ a, evidenceSnippets, onChanged, onCopied }: { a: AskItem; evidenceSnippets: SearchHit[] | null; onChanged: () => void; onCopied: () => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const titles = useMemo(() => new Map(a.evidence.map((e) => [e.id, e.title])), [a.evidence]);
  const snippets = useMemo(() => new Map((evidenceSnippets ?? []).map((h) => [h.id, h])), [evidenceSnippets]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(a.chatgpt_prompt);
      onCopied();
    } catch {
      toast('err', 'Copy failed. Select the prompt text and copy it manually.');
    }
  };
  const withdraw = async () => {
    setBusy(true);
    try {
      await api.del(`/ask/${a.id}`);
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="ask-card">
      <div className="ask-q">
        <h2>{a.question}</h2>
        <div className="ask-meta">
          {a.status === 'pending' ? (
            <Badge tone="warn" icon="clock">
              waiting for ChatGPT
            </Badge>
          ) : a.status === 'done' ? (
            <Badge tone="ok" icon="check">
              answered
            </Badge>
          ) : (
            <Badge tone="neutral">withdrawn</Badge>
          )}
          {a.fixture ? <Badge tone="info">fixtures</Badge> : null}
          <span className="muted small">
            asked <Time value={a.created_at} />
          </span>
          {a.rejected_submissions ? <span className="warn small">{a.rejected_submissions} rejected attempt(s)</span> : null}
          {a.status === 'done' ? <MakeRepeatable key={`ask:${a.id}`} from={{ kind: 'ask', work_id: a.id }} /> : null}
        </div>
      </div>

      {a.answer ? (
        <div className="ask-answer card">
          <div className="card-head">
            <h3>
              <Icon name="sparkles" className="violet" /> Answer
            </h3>
            <div className="ask-answer-meta">
              {a.answer.model_reported ? <span className="muted small">{a.answer.model_reported}</span> : null}
              <ReviewBadge state={a.answer.review_state} />
              {a.answer.stale ? <Badge tone="warn" icon="clock">evidence changed</Badge> : null}
              <Link to={`/library?r=${a.answer.id}`} className="small">
                Review in Library
              </Link>
            </div>
          </div>
          <div className="prose">
            <Markdown text={a.answer.body_md} titles={titles} />
          </div>
        </div>
      ) : a.status === 'pending' ? (
        <div className="ask-waiting card">
          <div className="ask-waiting-glow" aria-hidden="true" />
          <p>
            <strong>Queued for ChatGPT.</strong> It answers when it next does TensorBank work, for example your scheduled task. To get the answer
            now, copy the prompt into a ChatGPT chat (chat mode, TensorBank on).
          </p>
          <div className="row-gap">
            <Button variant="primary" icon="copy" onClick={() => void copy()}>
              Copy prompt for ChatGPT
            </Button>
            <Button variant="ghost" icon="x" busy={busy} onClick={() => void withdraw()}>
              Withdraw
            </Button>
          </div>
          <details className="small">
            <summary className="muted">Show the prompt</summary>
            <pre className="cmd">{a.chatgpt_prompt}</pre>
          </details>
        </div>
      ) : null}

      <h3 className="section-label">Evidence TensorBank found ({a.evidence.length})</h3>
      <ol className="evidence">
        {a.evidence.map((e, i) => {
          const hit = snippets.get(e.id);
          return (
            <li key={e.id}>
              <Link to={`/library?r=${e.id}`} className="evidence-item">
                <span className="evidence-rank">{i + 1}</span>
                <span className="grow">
                  <span className="evidence-title">{e.title}</span>
                  {hit?.snippet ? <span className="evidence-snippet">{hit.snippet.replace(/[\u0002\u0003]/g, '')}</span> : null}
                  <span className="evidence-meta">
                    {e.project ? <span className="meta-pill">{e.project}</span> : null}
                    <span className="meta-pill">{e.type}</span>
                    <OriginBadge origin={e.origin_kind} />
                    {showsReview(e) || e.review_state === 'confirmed' ? <ReviewBadge state={e.review_state} /> : null}
                    {hit?.matched.includes('meaning') ? <Badge tone="violet">matched by meaning</Badge> : null}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ol>
    </article>
  );
}
