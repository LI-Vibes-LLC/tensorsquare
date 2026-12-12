import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { plural } from '../format';
import { useHotkey } from '../hooks';
import type { Facet } from '../types';
import { DeleteDialog, TrashIcon } from './DeleteDialog';
import { CLASS_CHOICES } from './Freshness';
import { Icon, type IconName } from './Icon';
import { Button, useToast } from './ui';

// The Library's actions on many records at once (POST /records/bulk). Values are asked for in small popovers
// above the bar; every action reports what was done and what failed, then the list refreshes.

type Action = 'tag_add' | 'tag_remove' | 'project' | 'review' | 'archive' | 'unarchive' | 'delete' | 'decay_class';
type Pop = 'tag_add' | 'tag_remove' | 'project' | 'review' | 'decay_class' | null;

// Whether a bulk action is running (any bar, mounted or not).
let bulkRunning = false;
export function bulkInProgress(): boolean {
  return bulkRunning;
}

/** The server takes at most this many ids per request. */
const CHUNK = 500;

const REVIEW_CHOICES: { value: string; label: string; hint: string }[] = [
  { value: 'confirmed', label: 'Confirmed', hint: 'Checked and right' },
  { value: 'disputed', label: 'Disputed', hint: 'Something in it is wrong' },
  { value: 'rejected', label: 'Rejected', hint: 'Not worth keeping in answers' },
  { value: 'unreviewed', label: 'Unreviewed', hint: 'Clear the review' },
];

export interface BulkResult {
  done: number;
  failed: number;
  errors: string[];
}

export function BulkBar({
  ids,
  revisions,
  archived,
  shown,
  allShown,
  tags,
  projects,
  onSelectAll,
  onClear,
  onDone,
}: {
  ids: string[];
  /** The version shown of each loaded record: a review is refused for one that has new text since. */
  revisions?: Record<string, string | null>;
  /** How many of the selected records are archived (decides Archive / Unarchive). */
  archived: number;
  shown: number;
  allShown: boolean;
  tags: Facet[] | undefined;
  projects: Facet[] | undefined;
  onSelectAll: () => void;
  onClear: () => void;
  onDone: (action: Action) => void;
}) {
  const [pop, setPop] = useState<Pop>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const toast = useToast();

  // A popover closes on a click elsewhere or Esc (the Library leaves the selection alone while one is open).
  useEffect(() => {
    if (!pop) return;
    const h = (e: MouseEvent) => {
      if (bar.current && !bar.current.contains(e.target as Node)) setPop(null);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [pop]);
  useHotkey((e) => e.key === 'Escape' && pop !== null, () => setPop(null));

  // One bulk action at a time, over all its chunks (a second, say removing a tag while adding it, could overtake it).
  // The lock lives outside the bar: clearing the selection unmounts it while its loop goes on, and a new bar must wait.
  const run = async (action: Action, value: string | null, report: (r: BulkResult) => string) => {
    if (bulkRunning) return;
    bulkRunning = true;
    setBusy(action);
    setPop(null);
    const total: BulkResult = { done: 0, failed: 0, errors: [] };
    try {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const shownVersions = action === 'review' && revisions ? Object.fromEntries(chunk.flatMap((id) => (revisions[id] ? [[id, revisions[id]!]] : []))) : undefined;
        const r = await api.post<BulkResult>('/records/bulk', { ids: chunk, action, value, ...(shownVersions ? { revisions: shownVersions } : {}) });
        total.done += r.done;
        total.failed += r.failed;
        total.errors.push(...r.errors);
      }
      // Done with every chunk: released before onDone, which clears the selection (a clear waits while this runs).
      bulkRunning = false;
      if (total.failed) {
        const first = total.errors.slice(0, 2).join(' · ');
        toast('err', `${report(total)}. ${plural(total.failed, 'record')} failed${first ? `: ${first}` : ''}`);
      } else toast('ok', report(total));
      onDone(action);
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      bulkRunning = false;
      setBusy(null);
      setConfirmDelete(false);
    }
  };

  const n = (r: BulkResult) => plural(r.done, 'record');
  const toggle = (p: Pop) => {
    if (busy === null) setPop((cur) => (cur === p ? null : p)); // no other action opens while one runs
  };
  const anyActive = archived < ids.length;

  return (
    <div className="bulk-bar" ref={bar} role="toolbar" aria-label="Actions on selected records">
      <div className="bulk-count">
        <button type="button" className="icon-btn bulk-clear" onClick={onClear} disabled={busy !== null} aria-label="Clear selection (Esc)" title="Clear selection (Esc)">
          <Icon name="x" size={15} />
        </button>
        <strong>{ids.length.toLocaleString()}</strong>&nbsp;selected
        {!allShown ? (
          <button type="button" className="link-btn small" onClick={onSelectAll} disabled={busy !== null}>
            Select all {shown.toLocaleString()}
          </button>
        ) : null}
      </div>
      <div className="bulk-actions">
        <PopButton icon="plus" label="Add tag" open={pop === 'tag_add'} busy={busy === 'tag_add'} onToggle={() => toggle('tag_add')}>
          <ValueForm
            label="Tag to add"
            placeholder="e.g. launch"
            submit="Add tag"
            suggestions={tags?.map((t) => t.value)}
            onSubmit={(v) => run('tag_add', v, (r) => `Tagged ${n(r)} #${v.replace(/^#/, '')}`)}
          />
        </PopButton>
        <PopButton icon="x" label="Remove tag" open={pop === 'tag_remove'} busy={busy === 'tag_remove'} onToggle={() => toggle('tag_remove')}>
          <ValueForm
            label="Tag to remove"
            placeholder="e.g. draft"
            submit="Remove tag"
            suggestions={tags?.map((t) => t.value)}
            onSubmit={(v) => run('tag_remove', v, (r) => `Removed #${v.replace(/^#/, '')} from ${n(r)}`)}
          />
        </PopButton>
        <PopButton icon="projects" label="Move to project" open={pop === 'project'} busy={busy === 'project'} onToggle={() => toggle('project')}>
          <ValueForm
            label="Project"
            placeholder="Project name"
            submit="Move"
            hint="Leave it empty to take them out of any project."
            allowEmpty
            suggestions={projects?.map((p) => p.value).filter((p) => p !== '(none)')}
            onSubmit={(v) => run('project', v || null, (r) => (v ? `Moved ${n(r)} to ${v}` : `Took ${n(r)} out of their project`))}
          />
        </PopButton>
        <PopButton icon="check" label="Review" open={pop === 'review'} busy={busy === 'review'} onToggle={() => toggle('review')}>
          <Menu
            title="Set review"
            items={REVIEW_CHOICES.map((c) => ({
              key: c.value,
              label: c.label,
              hint: c.hint,
              onClick: () => void run('review', c.value, (r) => (c.value === 'unreviewed' ? `Cleared the review on ${n(r)}` : `Marked ${n(r)} ${c.label.toLowerCase()}`)),
            }))}
          />
        </PopButton>
        <PopButton icon="clock" label="Freshness" open={pop === 'decay_class'} busy={busy === 'decay_class'} onToggle={() => toggle('decay_class')}>
          <Menu
            title="How fast they fade"
            items={CLASS_CHOICES.map((c) => ({
              key: c.value ?? 'default',
              label: c.label,
              hint: c.value === null ? 'As their source or kind decides' : c.value === 'transient' ? 'Operational: a thread, an event' : c.value === 'ordinary' ? 'Project context' : 'Settled knowledge',
              onClick: () => void run('decay_class', c.value, (r) => `Set ${n(r)} to ${c.label.toLowerCase()}`),
            }))}
          />
        </PopButton>
        {anyActive ? (
          <Button size="sm" variant="ghost" icon="archive" busy={busy === 'archive'} disabled={busy !== null} onClick={() => void run('archive', null, (r) => `Archived ${n(r)}`)}>
            Archive
          </Button>
        ) : null}
        {archived > 0 ? (
          <Button size="sm" variant="ghost" icon="undo" busy={busy === 'unarchive'} disabled={busy !== null} onClick={() => void run('unarchive', null, (r) => `Restored ${n(r)}`)}>
            Unarchive
          </Button>
        ) : null}
        <span className="bulk-sep" />
        <Button size="sm" variant="ghost" className="btn-destructive" disabled={busy !== null} onClick={() => setConfirmDelete(true)}>
          <TrashIcon size={14} />
          Delete…
        </Button>
      </div>
      <DeleteDialog
        open={confirmDelete}
        count={ids.length}
        canArchive={anyActive}
        busy={busy === 'delete' || busy === 'archive'}
        onClose={() => setConfirmDelete(false)}
        onArchive={() => void run('archive', null, (r) => `Archived ${n(r)}`)}
        onConfirm={() => void run('delete', null, (r) => `Deleting ${n(r)}: hidden everywhere now`)}
      />
    </div>
  );
}

function PopButton({ icon, label, open, busy, onToggle, children }: { icon: IconName; label: string; open: boolean; busy: boolean; onToggle: () => void; children: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState<number>();
  // The popover sits above the bar, under its button but kept inside the bar's width (the list column can be narrow).
  useLayoutEffect(() => {
    if (!open) return;
    const a = anchor.current;
    const p = popRef.current;
    const bar = a?.offsetParent as HTMLElement | null | undefined;
    if (!a || !p || !bar) return;
    setLeft(Math.max(6, Math.min(a.offsetLeft, bar.clientWidth - p.offsetWidth - 6)));
  }, [open]);
  return (
    <span className="bulk-pop-anchor" ref={anchor}>
      <Button size="sm" variant="ghost" icon={icon} busy={busy} aria-expanded={open} aria-haspopup="dialog" className={open ? 'on' : undefined} onClick={onToggle}>
        {label}…
      </Button>
      {open ? (
        <div className="bulk-pop" role="dialog" aria-label={label} ref={popRef} style={{ left }}>
          {children}
        </div>
      ) : null}
    </span>
  );
}

let listSeq = 0;

function ValueForm({
  label,
  placeholder,
  submit,
  hint,
  suggestions,
  allowEmpty,
  onSubmit,
}: {
  label: string;
  placeholder: string;
  submit: string;
  hint?: string;
  suggestions?: string[];
  allowEmpty?: boolean;
  onSubmit: (value: string) => void;
}) {
  const [v, setV] = useState('');
  const [listId] = useState(() => `bulk-list-${++listSeq}`);
  const clean = v.trim().replace(/^#/, '');
  const go = (e: FormEvent) => {
    e.preventDefault();
    if (clean || allowEmpty) onSubmit(clean);
  };
  return (
    <form onSubmit={go} className="bulk-form">
      <label className="field">
        <span>{label}</span>
        <input value={v} onChange={(e) => setV(e.target.value)} placeholder={placeholder} list={suggestions?.length ? listId : undefined} autoFocus maxLength={100} />
      </label>
      {suggestions?.length ? (
        <datalist id={listId}>
          {suggestions.slice(0, 50).map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      ) : null}
      {hint ? <p className="bulk-form-hint">{hint}</p> : null}
      <Button type="submit" size="sm" variant="primary" disabled={!clean && !allowEmpty}>
        {submit}
      </Button>
    </form>
  );
}

function Menu({ title, items }: { title: string; items: { key: string; label: string; hint: string; onClick: () => void }[] }) {
  return (
    <div className="bulk-menu">
      <div className="bulk-menu-title">{title}</div>
      {items.map((i) => (
        <button key={i.key} type="button" className="bulk-menu-item" onClick={i.onClick}>
          <span>{i.label}</span>
          <span className="muted small">{i.hint}</span>
        </button>
      ))}
    </div>
  );
}
