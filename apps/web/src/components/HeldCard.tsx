import { useRef, useState } from 'react';
import { Link } from '@tensorsquare/shell';
import { Badge, Button, modalOpen, Time, useHotkey, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction } from '../hooks';
import type { HeldItem } from '../types';
import { threadTitle, vendorName, vendorWords } from '../words';
import { Diff } from './Diff';
import { HallSeen } from '../hall/seen';

const MODE_LABEL: Record<string, string> = { hold: 'Held for approval', owner_edits: 'You edit first', auto_redact: 'Redaction to check', pass_through: 'Held: looks sensitive' };
const KIND_VERB: Record<HeldItem['kind'], string> = { ask: 'wants to ask', answer: 'wants to answer', input: 'wants to add to its question for', post: 'wants to tell' };

/**
 * One message waiting for the owner (Needs you): who wants to send what to whom, and why it waits.
 * Approve sends it as is (or with the proposed redaction), Edit opens it to change first, Reject stops it.
 * Keys: a approve, e edit, x reject, for the card that has focus, or for the first card when nothing else has it.
 */
export function HeldCard({ item, onDone, first }: { item: HeldItem; onDone: () => void; first?: boolean }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const latest = item.versions[item.versions.length - 1]!;
  const original = item.versions[0]!;
  const [editing, setEditing] = useState(item.held_for.some((h) => h.mode === 'owner_edits'));
  // The editor takes focus only when the owner asks for it (Edit first, or e): a card that opens already editing, as
  // Today loads or a poll adds it, leaves focus where it is (QC79-2).
  const editor = useRef<HTMLTextAreaElement>(null);
  const startEdit = () => {
    setEditing(true);
    requestAnimationFrame(() => editor.current?.focus());
  };
  const [text, setText] = useState(latest.body);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const ref = useRef<HTMLElement>(null);
  // a, e and x act on this card when it has focus. Today no longer moves focus into the first card as it opens (Tab
  // starts at the skip link, the app switch and the sidebar); the first card still answers them while nothing else has
  // focus (the page itself, its main area, or the heading a jump just focused: the page's, or Held messages'), never
  // from a control, a field or another card, nor under a dialog, the palette or the phone's Menu (useHotkey waits while
  // one is open).
  const act = (key: string): boolean => {
    if (busy) return false;
    // While editing, approving means sending what the editor shows (nothing else), and only if it isn't empty.
    if (key === 'a') void (editing ? (text.trim() ? release(text) : undefined) : release());
    else if (key === 'e') startEdit();
    else if (key === 'x') setRejecting(true);
    else return false;
    return true;
  };
  useHotkey(
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || !['a', 'e', 'x'].includes(e.key)) return false;
      const at = document.activeElement;
      return !at || at === document.body || at === document.documentElement || at.id === 'main' || (!!at.closest('#main') && (at.matches('h1') || at.id === 'held-messages-h'));
    },
    (e) => {
      if (act(e.key)) e.preventDefault();
    },
    !!first,
  );

  // A guest is always marked as one: its name is only its own label and may repeat one of your agents' (QC8-2).
  const label = (p: { name: string; kind?: string }) => (p.kind === 'guest' ? `${p.name} (guest)` : p.name);
  const to = item.held_for.map(label).join(', ');
  const release = (body?: string) =>
    run(
      'release',
      async () => {
        // The version and the recipients shown on this card are the ones approved (QC15-2): if the message changed, or
        // someone else is now held for it, the server refuses or leaves them for their own card.
        const recipients = item.held_for.map((h) => h.id);
        await api.post(`/held/${item.message_id}/release`, body !== undefined && body !== latest.body ? { version_id: latest.id, text: body, recipients } : { version_id: latest.id, recipients });
        onDone();
      },
      body !== undefined && body !== latest.body ? `Edited and sent to ${to}.` : `Approved: sent to ${to}.`,
    );
  const reject = () =>
    run(
      'reject',
      async () => {
        await api.post(`/held/${item.message_id}/reject`, { recipients: item.held_for.map((h) => h.id), ...(reason.trim() ? { reason: reason.trim() } : {}) });
        onDone();
      },
      `Stopped: ${to} won’t receive it.`,
    );

  return (
    <article
      ref={ref}
      className="held-card"
      data-focus-ctx={`held:${item.message_id}`}
      tabIndex={0}
      aria-label={`${label(item.sender)} ${KIND_VERB[item.kind]} ${to}`}
      onKeyDown={(e) => {
        // Never behind something modal (TensorBank's QC417-6, QC418-1): a key pressed in a dialog or the palette is not
        // meant for the card under it.
        if (e.target !== ref.current || modalOpen() || e.ctrlKey || e.metaKey || e.altKey) return;
        if (act(e.key)) e.preventDefault();
      }}
    >
      <HallSeen kind="held_message" id={item.message_id} />
      <div className="held-title">
        <span>
          {item.sender.name} {item.sender.kind === 'guest' ? <Badge tone="warn">guest</Badge> : null} {item.sender.vendor ? <span className="vendor">{vendorName(item.sender.vendor)}</span> : null} {KIND_VERB[item.kind]} {to}
          {item.held_for.map((h) => (h.vendor ? <span key={h.id} className="vendor" style={{ marginLeft: 6 }}>{vendorName(h.vendor)}</span> : null))}
        </span>
        <Badge tone="warn">{MODE_LABEL[item.held_for[0]?.mode ?? 'hold']}</Badge>
        <span className="grow" />
        <span className="muted small">
          <Time value={item.created_at} />
        </span>
      </div>
      <div className="held-why">
        {vendorWords(item.held_for[0]?.reason ?? 'Held for your approval.')} <span className="muted">Conversation:</span> <Link to={`/conversations?t=${item.thread_id}`}>{threadTitle(item.thread_title)}</Link>
      </div>
      {editing ? (
        <label className="field">
          <span>What {to} will receive</span>
          <textarea value={text} onChange={(e) => setText(e.target.value)} ref={editor} aria-label="Edit before sending" />
        </label>
      ) : latest.id !== original.id ? (
        <div>
          <div className="section-label">Proposed changes (auto-redact)</div>
          <Diff before={original.body} after={latest.body} />
        </div>
      ) : (
        <div className="message-body">{latest.body}</div>
      )}
      {editing && text !== original.body ? (
        <details style={{ marginTop: 8 }}>
          <summary className="muted small">Compare with the original</summary>
          <Diff before={original.body} after={text} />
        </details>
      ) : null}
      {rejecting ? (
        <div className="composer-row" style={{ marginTop: 10 }}>
          <input className="grow" placeholder="Why (optional, kept in Activity)" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} autoFocus aria-label="Reason" />
          <Button variant="danger" size="sm" busy={busy === 'reject'} onClick={() => void reject()}>
            Stop it
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setRejecting(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="held-actions">
          {editing ? (
            <>
              <Button variant="primary" size="sm" icon="send" busy={busy === 'release'} disabled={!text.trim()} onClick={() => void release(text)}>
                {text === latest.body ? 'Send as is' : 'Send edited'}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => (setEditing(false), setText(latest.body))}>
                Cancel edit
              </Button>
            </>
          ) : (
            <>
              <Button variant="primary" size="sm" icon="check" busy={busy === 'release'} onClick={() => void release()} title="a">
                Approve and send
              </Button>
              <Button size="sm" icon="edit" onClick={startEdit} title="e">
                Edit first
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" icon="x" onClick={() => setRejecting(true)} title="x">
            Reject
          </Button>
        </div>
      )}
    </article>
  );
}
