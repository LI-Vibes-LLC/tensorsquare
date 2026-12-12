import { useState } from 'react';
import { Markdown } from './Markdown';
import { Button } from './ui';

export interface NoteDraft {
  title: string;
  body_md: string;
  project: string;
  type: string;
  tags: string;
  note: string;
}

export function draftTags(s: string): string[] {
  return s
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Shared form for new notes and owner edits. `showNote` adds the "why" field that goes on the revision. */
export function NoteEditor({
  initial,
  onSubmit,
  onCancel,
  submitLabel,
  showNote,
  busy,
  error,
}: {
  initial: NoteDraft;
  onSubmit: (d: NoteDraft) => void;
  onCancel: () => void;
  submitLabel: string;
  showNote?: boolean;
  busy?: boolean;
  error?: string | undefined;
}) {
  const [d, setD] = useState(initial);
  const [preview, setPreview] = useState(false);
  const set = (k: keyof NoteDraft) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });
  return (
    <form
      className="editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) onSubmit(d); // never twice while one save is on its way (and the fields can't change meanwhile: QC366-3)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          if (!busy && !e.repeat) onSubmit(d);
        }
      }}
    >
      <label className="field">
        <span>Title</span>
        <input value={d.title} onChange={set('title')} required maxLength={300} autoFocus disabled={busy} />
      </label>
      <div className="field-row">
        <label className="field">
          <span>Project</span>
          <input value={d.project} onChange={set('project')} maxLength={80} placeholder="none" disabled={busy} />
        </label>
        <label className="field">
          <span>Type</span>
          <input value={d.type} onChange={set('type')} maxLength={40} disabled={busy} />
        </label>
        <label className="field grow">
          <span>Tags</span>
          <input value={d.tags} onChange={set('tags')} placeholder="comma, separated" disabled={busy} />
        </label>
      </div>
      <div className="field">
        <div className="field-label-row">
          <span>Body (Markdown)</span>
          <div className="seg" role="group" aria-label="Editor mode">
            <button type="button" className={preview ? '' : 'on'} onClick={() => setPreview(false)}>
              Write
            </button>
            <button type="button" className={preview ? 'on' : ''} onClick={() => setPreview(true)}>
              Preview
            </button>
          </div>
        </div>
        {preview ? (
          <div className="editor-preview">{d.body_md.trim() ? <Markdown text={d.body_md} /> : <span className="muted">Nothing to preview.</span>}</div>
        ) : (
          <textarea value={d.body_md} onChange={set('body_md')} rows={14} spellCheck aria-label="Body (Markdown)" disabled={busy} />
        )}
      </div>
      {showNote ? (
        <label className="field">
          <span>Why this change (saved with the revision)</span>
          <input value={d.note} onChange={set('note')} maxLength={500} placeholder="optional" disabled={busy} />
        </label>
      ) : null}
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="editor-actions">
        <span className="muted small">Ctrl+Enter to save</span>
        <span className="grow" />
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" busy={busy ?? false}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
