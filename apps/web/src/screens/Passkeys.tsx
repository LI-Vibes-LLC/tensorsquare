import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Dialog, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api, ApiError, onConfirmRequired } from '../api';
import { useAction, useApi } from '../hooks';
import { addPasskey, cancelled, confirmWithPasskey, deviceName, passkeyError, passkeysPossibleHere, type PasskeyView } from '../passkeys';

interface PasskeysData {
  passkeys: PasskeyView[];
  /** The passkey domain of the address this page is on, or null where passkeys can't be used. */
  here: string | null;
  here_has_passkey: boolean;
  this_session_passkey: string | null;
  fresh: boolean;
}

/**
 * Proving who is signed in before a change that needs it (adding a passkey): a passkey tap where there is one for this
 * address, else (or as well) the password and an authenticator or recovery code.
 */
export function ConfirmIdentity({ withPasskey, onConfirmed }: { withPasskey: boolean; onConfirmed: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string | null>(null);
  const tap = async () => {
    setBusy('tap');
    setError(undefined);
    try {
      await confirmWithPasskey();
      onConfirmed();
    } catch (e) {
      if (!cancelled(e)) setError(passkeyError(e));
    } finally {
      setBusy(null);
    }
  };
  const withCode = async () => {
    setBusy('code');
    setError(undefined);
    try {
      await api.post('/session/confirm', { password, code: code.replace(/\s+/g, '') });
      setPassword('');
      onConfirmed();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setCode('');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div>
      <p className="muted">Confirm it’s you first.</p>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
      {withPasskey ? (
        <p>
          <Button variant="primary" icon="key" busy={busy === 'tap'} onClick={() => void tap()}>
            Confirm with a passkey
          </Button>
        </p>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void withCode();
        }}
        autoComplete="off"
      >
        <label className="field">
          <span>Password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <label className="field">
          <span>Authenticator code or recovery code</span>
          <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={64} />
        </label>
        <Button type="submit" busy={busy === 'code'}>
          Confirm with password and code
        </Button>
      </form>
    </div>
  );
}

/** Whether this address has one of the owner's passkeys, to offer a tap before password and code. */
async function passkeyHere(): Promise<boolean> {
  if (!passkeysPossibleHere()) return false;
  try {
    return (await api.get<{ here_has_passkey: boolean }>('/passkeys')).here_has_passkey;
  } catch {
    return false;
  }
}

/**
 * The confirmation a sensitive action asks for (N1 item 8), once per request that needs it: a passkey tap or password
 * and code, then the action goes ahead (api.ts retries it). Closing the dialog cancels it.
 */
export function ConfirmGate() {
  const waiting = useRef<((ok: boolean) => void)[]>([]);
  const [open, setOpen] = useState(false);
  const [withPasskey, setWithPasskey] = useState(false);
  useEffect(
    () =>
      onConfirmRequired(
        () =>
          new Promise<boolean>((resolve) => {
            waiting.current.push(resolve);
            void passkeyHere().then(setWithPasskey);
            setOpen(true);
          }),
      ),
    [],
  );
  const done = (ok: boolean) => {
    const all = waiting.current.splice(0);
    setOpen(false);
    for (const r of all) r(ok);
  };
  return (
    <Dialog open={open} onClose={() => done(false)} title="Confirm it’s you">
      <ConfirmIdentity withPasskey={withPasskey} onConfirmed={() => done(true)} />
    </Dialog>
  );
}

/**
 * Where /confirm may go back to (QC3-4): a path on this Square, as the browser itself resolves it (tabs and newlines it
 * drops, backslashes it reads as slashes), with no control characters; anything else goes home.
 */
function sameSquare(asked: string | null): string {
  if (!asked || !asked.startsWith('/') || /[\u0000-\u001f\u007f\\]/.test(asked)) return '/';
  try {
    const u = new URL(asked, window.location.origin);
    // The checked address itself (QC4-3): a path rebuilt from it could start with "//" and mean another site.
    return u.origin === window.location.origin ? u.href : '/';
  } catch {
    return '/';
  }
}

/** Where TensorBank's screens send the owner to confirm (N1 item 8), and back: only to an address on this Square. */
export function ConfirmPage() {
  const [withPasskey, setWithPasskey] = useState(false);
  useEffect(() => void passkeyHere().then(setWithPasskey), []);
  const back = sameSquare(new URLSearchParams(window.location.search).get('back'));
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Confirm it’s you</h1>
          <p className="muted">This needs a recent proof that it’s you. Then go back and do it again.</p>
        </div>
      </div>
      <section className="card">
        <ConfirmIdentity withPasskey={withPasskey} onConfirmed={() => window.location.assign(back)} />
      </section>
    </div>
  );
}

/** The owner's passkeys (N1), in Settings → Account: each with its address and last use; add, rename, remove. */
export function PasskeysCard({ onSignedOut }: { onSignedOut: () => void }) {
  const q = useApi<PasskeysData>('/passkeys');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState('');
  const [addError, setAddError] = useState<string>();
  const [renaming, setRenaming] = useState<PasskeyView | null>(null);
  const [newName, setNewName] = useState('');
  const [removing, setRemoving] = useState<PasskeyView | null>(null);
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={2} />;
  const d = q.data;
  const possible = passkeysPossibleHere() && d.here !== null;

  const create = async () => {
    setAddError(undefined);
    try {
      const pk = await addPasskey(name);
      setAdding(false);
      setConfirming(false);
      toast('ok', `Passkey “${pk.name}” added.`);
      q.reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CONFIRM_REQUIRED') return setConfirming(true);
      if (!cancelled(e)) setAddError(passkeyError(e));
    }
  };

  return (
    <div className="passkeys">
      <div className="switch-row">
        <span>
          <Icon name="key" /> Passkeys
        </span>
        <span className="muted small">{d.passkeys.length ? `${d.passkeys.length}` : 'none yet'}</span>
      </div>
      {d.passkeys.map((p) => (
        <div className="switch-row" key={p.id}>
          <span>
            {p.name}{' '}
            {p.id === d.this_session_passkey ? <Badge tone="ok">this session</Badge> : null}
            <br />
            <span className="muted small">
              {p.rp_id === d.here ? 'this address' : p.rp_id} · {p.last_used_at ? <>used <Time value={p.last_used_at} /></> : <>added <Time value={p.created_at} /></>}
              {p.synced ? ' · synced' : ''}
            </span>
          </span>
          <span>
            <Button
              size="sm"
              onClick={() => {
                setNewName(p.name);
                setRenaming(p);
              }}
            >
              Rename
            </Button>{' '}
            <Button size="sm" variant="danger" onClick={() => setRemoving(p)}>
              Remove
            </Button>
          </span>
        </div>
      ))}
      {possible ? (
        <Button
          icon="key"
          onClick={() => {
            setName(deviceName());
            setAddError(undefined);
            setConfirming(false);
            setAdding(true);
          }}
        >
          Create a passkey here
        </Button>
      ) : (
        <p className="muted small">Passkeys work at this Square’s https address. Open it there to add one.</p>
      )}
      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Create a passkey"
        footer={
          confirming ? null : (
            <Button variant="primary" busy={busy === 'add'} onClick={() => void run('add', create)}>
              Create
            </Button>
          )
        }
      >
        {confirming ? (
          <ConfirmIdentity
            withPasskey={d.here_has_passkey}
            onConfirmed={() => {
              setConfirming(false);
              void run('add', create);
            }}
          />
        ) : (
          <>
            <p className="muted">Sign in with one tap: Face ID, a fingerprint or this device’s PIN. Your password and authenticator still work.</p>
            {addError ? (
              <div className="form-error" role="alert">
                {addError}
              </div>
            ) : null}
            <label className="field">
              <span>Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </label>
          </>
        )}
      </Dialog>
      <Dialog
        open={renaming !== null}
        onClose={() => setRenaming(null)}
        title="Rename passkey"
        footer={
          <Button
            variant="primary"
            busy={busy === 'rename'}
            onClick={() =>
              void run(
                'rename',
                async () => {
                  await api.patch(`/passkeys/${renaming!.id}`, { name: newName });
                  setRenaming(null);
                  q.reload();
                },
                'Renamed.',
              )
            }
          >
            Save
          </Button>
        }
      >
        <label className="field">
          <span>Name</span>
          <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={60} />
        </label>
      </Dialog>
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove passkey?"
        footer={
          <Button
            variant="danger"
            busy={busy === 'remove'}
            onClick={() =>
              void run('remove', async () => {
                const out = await api.del<{ signed_out: boolean; sessions_ended: number }>(`/passkeys/${removing!.id}`);
                setRemoving(null);
                if (out.signed_out) return onSignedOut();
                toast('ok', out.sessions_ended ? `Passkey removed; ${out.sessions_ended} sign-in${out.sessions_ended === 1 ? '' : 's'} made with it ended.` : 'Passkey removed.');
                q.reload();
              })
            }
          >
            Remove
          </Button>
        }
      >
        <p>
          “{removing?.name}” will no longer sign you in, and every session signed in with it ends
          {removing?.id === d.this_session_passkey ? ', this one included: you’ll be signed out' : ''}.
        </p>
      </Dialog>
    </div>
  );
}
