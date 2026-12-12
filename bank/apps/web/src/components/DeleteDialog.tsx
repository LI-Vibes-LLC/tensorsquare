import { useEffect, useRef, useState } from 'react';
import { useApi } from '../hooks';
import { plural } from '../format';
import { Icon } from './Icon';
import { Button, Dialog } from './ui';

// Confirms deleting one record or many. Spells out how it differs from archiving, since it can't be undone.

/** Above this many, typing "delete" guards against a slip of the bulk bar. */
const TYPE_TO_CONFIRM = 10;

/** A bin, drawn like Icon.tsx's set (kept here: only deleting uses it). */
export function TrashIcon({ size = 16 }: { size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6" />
    </svg>
  );
}

export function DeleteDialog({
  open,
  count,
  title,
  recordId,
  canArchive,
  busy,
  onClose,
  onConfirm,
  onArchive,
}: {
  open: boolean;
  count: number;
  /** The record's title, when deleting one. */
  title?: string;
  /** Deleting one record: who read it is named (copies TensorBank can't remove). */
  recordId?: string;
  /** Offer archiving instead (when the record isn't archived already). */
  canArchive?: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  onArchive?: () => void;
}) {
  const status = useApi<{ backup_keep: number }>(open ? '/deletions' : null);
  const copies = useApi<{ outside_copies: { readers: { id: string; name: string }[]; notes: string[] } }>(open && recordId ? `/records/${recordId}/dependents` : null);
  const readers = copies.data?.outside_copies.readers ?? [];
  const [typed, setTyped] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const needsTyping = count > TYPE_TO_CONFIRM;
  useEffect(() => {
    if (!open) return;
    setTyped('');
    // After showModal has focused the dialog's first button.
    const t = needsTyping ? setTimeout(() => input.current?.focus(), 30) : undefined;
    return () => clearTimeout(t);
  }, [open]);
  const keep = status.data?.backup_keep;
  const what = count === 1 ? 'this record' : plural(count, 'record');
  const ready = !needsTyping || typed.trim().toLowerCase() === 'delete';

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={count === 1 ? 'Delete this record?' : `Delete ${plural(count, 'record')}?`}
      footer={
        <>
          {canArchive && onArchive ? (
            <Button variant="ghost" icon="archive" onClick={onArchive} disabled={busy} className="del-archive">
              Archive instead
            </Button>
          ) : null}
          <span className="grow" />
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" busy={busy} disabled={!ready} onClick={onConfirm}>
            {busy ? null : <TrashIcon size={15} />}
            {count === 1 ? 'Delete for good' : `Delete ${plural(count, 'record')}`}
          </Button>
        </>
      }
    >
      {title ? <p className="del-title">{title}</p> : null}
      <div className="del-compare">
        <div className="del-option">
          <div className="del-option-head">
            <Icon name="archive" size={15} /> Archive
          </div>
          <p>Keeps it. It's out of the way, still yours, and you can restore it any time.</p>
        </div>
        <div className="del-option danger">
          <div className="del-option-head">
            <TrashIcon size={15} /> Delete
          </div>
          <p>Removes its text, history and original files for good.</p>
        </div>
      </div>
      <ul className="del-facts">
        <li>
          <Icon name="eye" size={14} />
          <span>Apps and bots stop seeing {what} at once, along with anything built on it, such as summaries.</span>
        </li>
        <li>
          <Icon name="shield" size={14} />
          <span>Its source won't bring it back on the next collection.</span>
        </li>
        <li>
          <Icon name="history" size={14} />
          <span>
            Copies stay in earlier backups until they age out: the server keeps its newest {keep !== undefined ? plural(keep, 'backup') : 'backups'} and, however old, the
            newest one that passed its restore drill; copies you keep off the server age out as your copy tool keeps them.
          </span>
        </li>
        {readers.length ? (
          <li>
            <Icon name="user" size={14} />
            <span>
              Read by {readers.slice(0, 5).map((r) => r.name).join(', ')}
              {readers.length > 5 ? ` and ${readers.length - 5} more` : ''}. {copies.data!.outside_copies.notes.join(' ')}
            </span>
          </li>
        ) : null}
      </ul>
      {needsTyping ? (
        <label className="field del-type">
          <span>
            Type <strong>delete</strong> to confirm
          </span>
          <input ref={input} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
      ) : null}
    </Dialog>
  );
}
