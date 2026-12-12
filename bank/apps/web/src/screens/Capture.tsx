import { useEffect, useRef, useState } from 'react';
import { BASE, withBase } from '../square/square';
import { api, ApiError } from '../api';
import { Button } from '../components/ui';
import { Link, useLocation } from '../router';
import type { RecordDetail } from '../types';
import { bookmarklet, CLIP_LIMIT, CLIP_READY, CLIP_RECEIVED, CLIP_TYPE } from '../components/clipper';

type Kind = 'page' | 'conversation' | 'meeting' | 'document' | 'note';

const KINDS: { id: Kind; label: string; hint: string }[] = [
  { id: 'page', label: 'Web page', hint: 'The page’s text, kept with its address.' },
  { id: 'conversation', label: 'Conversation', hint: 'A chat or call, pasted, with when it happened.' },
  { id: 'meeting', label: 'Meeting', hint: 'Notes or a transcript, with when it happened.' },
  { id: 'document', label: 'Document', hint: 'A document’s text, pasted (to keep the file itself, use Import).' },
  { id: 'note', label: 'My note', hint: 'Your own words, saved as your note.' },
];

type Outcome = { status: 'created' | 'updated' | 'unchanged'; record_id: string } | { status: 'duplicate'; record_id: string; title: string };

/**
 * Quick capture (H, docs/capture.md): the page the clipper, the installed app's share target and the address bar open
 * with ?title=&url=&text= filled in. A page, conversation, meeting or document is saved as a source record of its own
 * (the original, kept apart from what is written from it; with its address and when it was captured); a note is
 * yours. The clipper sends the whole page's text by message (no length limit in the address), unless text was selected.
 */
export function Capture() {
  const loc = useLocation();
  const url0 = loc.query.get('url') ?? '';
  const text0 = loc.query.get('text') ?? '';
  const [kind, setKind] = useState<Kind>(url0 ? 'page' : 'note');
  const [title, setTitle] = useState(loc.query.get('title') ?? '');
  const [url, setUrl] = useState(url0);
  const [text, setText] = useState(text0);
  const [occurred, setOccurred] = useState('');
  const [project, setProject] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<Outcome | null>(null);
  const [dup, setDup] = useState<Extract<Outcome, { status: 'duplicate' }> | null>(null);
  // The clipper's page text, sent by the page that opened this one (window.opener) and nothing else; once. A page
  // longer than the limit arrives cut: said, and saved only if you agree (QC398-9). Nothing arriving is said too.
  const [clip, setClip] = useState<'waiting' | 'arrived' | 'failed' | null>(loc.query.get('clip') === '1' ? 'waiting' : null);
  const [cutFrom, setCutFrom] = useState<number | null>(null);
  const [keepPart, setKeepPart] = useState(false);
  useEffect(() => {
    if (loc.query.get('clip') !== '1') return;
    if (!window.opener) {
      setClip('failed');
      return;
    }
    const took = { done: false };
    const on = (e: MessageEvent) => {
      if (took.done || e.source !== window.opener) return;
      const d = e.data as { type?: unknown; text?: unknown; length?: unknown } | null;
      if (!d || d.type !== CLIP_TYPE || typeof d.text !== 'string') return;
      took.done = true;
      const t = d.text.slice(0, CLIP_LIMIT);
      setText(t);
      const full = typeof d.length === 'number' ? d.length : d.text.length;
      if (full > t.length) setCutFrom(full);
      setClip('arrived');
      (window.opener as Window).postMessage(CLIP_RECEIVED, '*');
    };
    window.addEventListener('message', on);
    // Ready now (signed in, showing): the clipper sends the text on this, however long signing in took (QC399-6).
    (window.opener as Window).postMessage(CLIP_READY, '*');
    const late = setTimeout(() => setClip((c) => (c === 'waiting' ? 'failed' : c)), 8000);
    return () => {
      window.removeEventListener('message', on);
      clearTimeout(late);
    };
  }, []);
  // Once at a time, and the draft can't change while it is sent (what was typed meanwhile would be lost: QC367-2).
  const save = async (keepDuplicate = false) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    const tagList = tags.split(',').map((t) => t.trim()).filter(Boolean);
    try {
      if (kind === 'note') {
        const body = [text.trim(), url ? `Source: <${url}>` : ''].filter(Boolean).join('\n\n');
        const out = await api.post<RecordDetail>('/records', {
          title: title.trim() || (url ? new URL(url).hostname : 'Captured note'),
          body_md: body || title.trim(),
          project: project.trim() || null,
          type: 'note',
          tags: ['capture', ...tagList],
        });
        setSaved({ status: 'created', record_id: out.record.id });
      } else {
        const out = await api.post<Outcome>('/capture', {
          kind,
          title: title.trim(),
          text,
          url: url.trim() || null,
          project: project.trim() || null,
          tags: tagList,
          occurred_at: kind === 'conversation' || kind === 'meeting' ? occurred || null : null,
          keep_duplicate: keepDuplicate,
        });
        if (out.status === 'duplicate') setDup(out);
        else setSaved(out);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (saved) {
    return (
      <div className="page capture">
        <h1>{saved.status === 'unchanged' ? 'Already saved' : saved.status === 'updated' ? 'Saved as a new version' : 'Saved'}</h1>
        <p className="muted">
          {saved.status === 'unchanged'
            ? 'This was captured before, with the same text: nothing new was saved.'
            : saved.status === 'updated'
              ? 'This page was captured before; its new text is a new version of the same record.'
              : 'It’s in your Library, tagged capture.'}
        </p>
        <div className="row-gap">
          <a className="btn btn-secondary btn-md" href={withBase(`/library?r=${encodeURIComponent(saved.record_id)}`)}>
            Open it
          </a>
          <Button onClick={() => window.close()}>Close</Button>
        </div>
      </div>
    );
  }
  const k = KINDS.find((x) => x.id === kind)!;
  return (
    <div className="page capture">
      <h1>Quick capture</h1>
      <form
        className="capture-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="row-gap" role="radiogroup" aria-label="What it is">
          {KINDS.map((x) => (
            <label key={x.id} className="row-gap small">
              <input type="radio" name="kind" checked={kind === x.id} onChange={() => setKind(x.id)} disabled={busy} />
              {x.label}
            </label>
          ))}
        </div>
        <p className="muted small">{k.hint}</p>
        <label className="field">
          <span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} autoFocus disabled={busy} />
        </label>
        {kind === 'page' || url ? (
          <label className="field">
            <span>Address</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} maxLength={2000} disabled={busy} />
          </label>
        ) : null}
        <label className="field">
          <span>{kind === 'note' ? 'Note' : 'Its text'}</span>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={12} disabled={busy} />
        </label>
        <div className="row-gap">
          {kind === 'conversation' || kind === 'meeting' ? (
            <label className="field">
              <span>When it happened</span>
              <input type="date" value={occurred} onChange={(e) => setOccurred(e.target.value)} disabled={busy} />
            </label>
          ) : null}
          <label className="field grow">
            <span>Project (optional)</span>
            <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} disabled={busy} />
          </label>
          <label className="field grow">
            <span>Tags (comma-separated)</span>
            <input value={tags} onChange={(e) => setTags(e.target.value)} maxLength={200} disabled={busy} />
          </label>
        </div>
        {kind === 'document' ? (
          <p className="muted small">
            To keep the file itself (a PDF, a Word document), upload it in <Link to="/import">Import</Link>: its text is read out and the file kept as its original.
          </p>
        ) : null}
        {clip === 'waiting' ? <p className="muted small">Receiving the page’s text…</p> : null}
        {clip === 'failed' ? (
          <p className="warn-text small">The page’s text didn’t arrive (some sites block it). Select the text you want on the page and click the clipper again, or paste it here.</p>
        ) : null}
        {cutFrom !== null ? (
          <label className="warn-text small row-gap">
            <input type="checkbox" checked={keepPart} onChange={(e) => setKeepPart(e.target.checked)} />
            The page is {cutFrom.toLocaleString('en-US')} characters: only the first 1,000,000 are here. Save just that part (or select less and clip again).
          </label>
        ) : null}
        {dup ? (
          <div className="form-error" role="alert">
            The same text is already in your bank: <a href={withBase(`/library?r=${encodeURIComponent(dup.record_id)}`)}>{dup.title}</a>.{' '}
            <button type="button" className="link-btn" onClick={() => void save(true)}>
              Save it anyway
            </button>
          </div>
        ) : null}
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="row-gap">
          <Button type="submit" variant="primary" icon="check" busy={busy} disabled={(!text.trim() && !(kind === 'note' && title.trim())) || (cutFrom !== null && !keepPart)}>
            Save to TensorBank
          </Button>
        </div>
      </form>
    </div>
  );
}


/** The Quick capture card (Import): the clipper to drag to the bookmarks bar, and installing the app. */
export function QuickCaptureCard() {
  const link = useRef<HTMLAnchorElement>(null);
  const code = bookmarklet(window.location.origin, BASE); // TensorSquare fork (docs/fork-ledger.md)
  // Set outside React, which refuses javascript: links in markup.
  useEffect(() => {
    link.current?.setAttribute('href', code);
  }, [code]);
  return (
    <section className="card">
      <div className="card-head">
        <h2>Quick capture</h2>
      </div>
      <p className="muted">
        Save any web page (its whole text, or what you select on it), a conversation, a meeting or a document's text in a few clicks, kept with where it came from and when.
        Drag this button to your browser's bookmarks bar, then click it on any page (TensorBank must be reachable: on your tailnet):
      </p>
      <p>
        <a ref={link} className="btn btn-secondary btn-md" onClick={(e) => e.preventDefault()} draggable>
          Save to TensorBank
        </a>
      </p>
      <p className="muted small">
        Or install TensorBank as an app (Edge or Chrome: the install icon in the address bar; on a phone, “Add to Home screen” with Tailscale on): it then appears in the share
        menu, and its Quick capture shortcut opens this page directly. An existing clipper from before still works; drag the new one to send whole pages.
      </p>
    </section>
  );
}
