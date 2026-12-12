import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Button, Dialog, useToast } from '../components/ui';

// Saved searches: a name for a Library search, its params as the Library URL has them (GET/POST /saved-filters).

export interface SavedFilter {
  id: string;
  name: string;
  params: Record<string, string>;
  created_at: string;
}

/** Keys a saved search may hold (the server refuses others). */
export const SAVED_KEYS = ['q', 'sort', 'project', 'type', 'source', 'kind', 'origin', 'review', 'tag', 'lifecycle', 'fixtures', 'stale', 'held', 'pinned', 'as_of', 'device', 'prefix'] as const;

/** How the Library names each URL param in chips and previews. */
export const PARAM_LABEL: Record<string, string> = {
  q: 'Search',
  sort: 'Sort',
  project: 'Project',
  type: 'Type',
  source: 'Source',
  kind: 'Kind',
  origin: 'Written by',
  review: 'Review',
  tag: 'Tag',
  lifecycle: 'Lifecycle',
  fixtures: 'Fixtures',
  stale: 'Stale',
  held: 'Held update',
  pinned: 'Pinned',
  as_of: 'As of',
  device: 'Device',
  prefix: 'Word beginnings',
};

export function paramText(k: string, v: string): string {
  if (k === 'prefix') return PARAM_LABEL.prefix!;
  return k === 'q' ? `“${v}”` : `${PARAM_LABEL[k] ?? k}: ${v}`;
}

/** Order-independent key for comparing a saved search with the current one. */
export function paramsKey(p: Record<string, string | undefined>): string {
  return JSON.stringify(
    Object.entries(p)
      .filter(([k, v]) => v && (SAVED_KEYS as readonly string[]).includes(k))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function SavedSearchList({ filters, current, onApply, onDeleted }: { filters: SavedFilter[]; current: string; onApply: (f: SavedFilter) => void; onDeleted: () => void }) {
  const [removing, setRemoving] = useState<SavedFilter | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (!filters.length) return null;
  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    try {
      await api.del(`/saved-filters/${encodeURIComponent(removing.id)}`);
      toast('ok', `Removed “${removing.name}”`);
      setRemoving(null);
      onDeleted();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="facet saved-searches">
      <div className="facet-title">Saved searches</div>
      {filters.map((f) => {
        const on = paramsKey(f.params) === current;
        return (
          <div key={f.id} className={on ? 'saved-item on' : 'saved-item'}>
            <button type="button" className="saved-apply" aria-pressed={on} onClick={() => onApply(f)} title={describe(f.params)}>
              <Icon name="filter" size={13} />
              <span className="grow ellipsis">{f.name}</span>
            </button>
            <button type="button" className="saved-remove" aria-label={`Remove saved search ${f.name}`} title="Remove" onClick={() => setRemoving(f)}>
              <Icon name="x" size={12} />
            </button>
          </div>
        );
      })}
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove saved search?"
        footer={
          <>
            <Button onClick={() => setRemoving(null)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="danger" busy={busy} onClick={() => void remove()}>
              Remove
            </Button>
          </>
        }
      >
        <p>
          “{removing?.name}” will no longer be listed. The records it finds aren't touched.
        </p>
      </Dialog>
    </div>
  );
}

/** "q: launch · project: Lantern", for a tooltip. */
function describe(p: Record<string, string>): string {
  return Object.entries(p)
    .map(([k, v]) => paramText(k, v))
    .join(' · ');
}

export function SaveSearchDialog({ open, params, suggestion, onClose, onSaved }: { open: boolean; params: Record<string, string>; suggestion: string; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  useEffect(() => {
    if (!open) return;
    setName(suggestion.slice(0, 80));
    setError(undefined);
    // After the dialog opens (showModal focuses its first button), so typing replaces the suggestion.
    const t = setTimeout(() => input.current?.select(), 30);
    return () => clearTimeout(t);
  }, [open]);
  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.post('/saved-filters', { name: name.trim(), params });
      toast('ok', `Saved “${name.trim()}”`);
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Save this search"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="check" busy={busy} disabled={!name.trim()} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => void save(e)}>
        {error ? <div className="form-error">{error}</div> : null}
        <label className="field">
          <span>Name</span>
          <input ref={input} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </label>
        <p className="muted small saved-desc">It keeps the words and filters, not the results: opening it later shows what matches then.</p>
        <div className="saved-preview">
          {Object.entries(params).map(([k, v]) => (
            <span key={k} className="meta-pill">
              {paramText(k, v)}
            </span>
          ))}
        </div>
      </form>
    </Dialog>
  );
}
