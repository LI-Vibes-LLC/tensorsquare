import { useEffect, useState } from 'react';
import { Button } from '@tensorsquare/ui';
import { api, ApiError, setCsrf } from '../api';
import { ConfirmIdentity } from './Passkeys';
import { addPasskey, cancelled, deviceName, passkeyError, passkeysPossibleHere } from '../passkeys';

// Onboarding (B10, server: ops/setup.ts): the owner account from a one-time setup link (/setup#<token>). The link is
// checked and an authenticator key made; username, password and a code from the authenticator; the recovery codes,
// shown once. Setup ends signed in (N1), and its last step offers a passkey where this address can have one. The
// operator's reset link (S1) opens the same steps for the existing account: its username kept, a new password and
// authenticator, every passkey and signed-in device removed.

interface Begun {
  totp_secret: string;
  otpauth_uri: string;
  handle: string;
  expires_at: string;
  mode?: 'create' | 'reset';
  username?: string | null;
}

function tokenFromHash(): string {
  return decodeURIComponent(window.location.hash.replace(/^#/, ''));
}

export function Setup({ onDone }: { onDone: () => void }) {
  const [token] = useState(tokenFromHash);
  const [begun, setBegun] = useState<Begun>();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[]>();
  const [saved, setSaved] = useState(false);
  const [passkeyStep, setPasskeyStep] = useState(false);
  const [passkeysHere, setPasskeysHere] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // The token stays out of the address bar's history once read (it is only in the fragment, never sent to a server).
    window.history.replaceState(null, '', '/setup');
    if (!token) {
      setError('This page needs the whole setup link you were given.');
      return;
    }
    api
      .post<Begun>('/setup/begin', { token })
      .then((b) => {
        setBegun(b);
        if (b.mode === 'reset' && b.username) setUsername(b.username);
      })
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : String(e)));
  }, [token]);

  const createPasskey = () => {
    setBusy(true);
    setError(undefined);
    addPasskey(deviceName())
      .then(() => {
        window.history.replaceState(null, '', '/');
        onDone();
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === 'CONFIRM_REQUIRED') return setConfirming(true);
        if (!cancelled(e)) setError(passkeyError(e));
      })
      .finally(() => setBusy(false));
  };

  const finish = async () => {
    if (password !== again) return setError('The passwords differ.');
    setBusy(true);
    setError(undefined);
    try {
      const out = await api.post<{ recovery_codes: string[]; csrf?: string; passkeys_here?: boolean }>('/setup/finish', { token, username, password, code: code.replace(/\s+/g, '') });
      if (out.csrf) setCsrf(out.csrf);
      setPasskeysHere(out.csrf !== undefined && out.passkeys_here === true && passkeysPossibleHere());
      setPassword('');
      setAgain('');
      setCodes(out.recovery_codes);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="login-glow" aria-hidden="true" />
      <main className="login-card">
        <div className="wordmark">
          <img className="only-dark" src="/brand/tensorsquare-wordmark-dark.png" alt="TensorSquare" width={320} height={80} />
          <img className="only-light" src="/brand/tensorsquare-wordmark-light.png" alt="TensorSquare" width={320} height={80} />
        </div>
        {passkeyStep ? (
          <div>
            <h1>Sign in with one tap</h1>
            <p className="muted">Create a passkey: Face ID, a fingerprint or this device’s PIN signs you in. Your password and authenticator still work.</p>
            {error ? (
              <div className="form-error" role="alert">
                {error}
              </div>
            ) : null}
            {confirming ? (
              // Past the ten minutes a new sign-in counts as recent (QC1-8): confirm, then the passkey is made.
              <ConfirmIdentity
                withPasskey={false}
                onConfirmed={() => {
                  setConfirming(false);
                  createPasskey();
                }}
              />
            ) : (
              <Button variant="primary" icon="key" className="full" busy={busy} onClick={createPasskey}>
                Create a passkey
              </Button>
            )}
            <Button
              className="full"
              style={{ marginTop: 8 }}
              onClick={() => {
                window.history.replaceState(null, '', '/');
                onDone();
              }}
            >
              Not now
            </Button>
          </div>
        ) : codes ? (
          <div>
            <h1>Keep your recovery codes</h1>
            <p className="muted">Each one signs you in once instead of an authenticator code. They are not shown again: save them somewhere safe, away from this device.</p>
            <pre className="cmd">{codes.join('\n')}</pre>
            <label className="check">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I’ve saved them
            </label>
            <Button
              variant="primary"
              className="full"
              disabled={!saved}
              onClick={() => {
                if (passkeysHere) return setPasskeyStep(true);
                window.history.replaceState(null, '', '/');
                onDone();
              }}
            >
              {passkeysHere ? 'Next' : 'Continue'}
            </Button>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void finish();
            }}
            autoComplete="off"
          >
            {begun?.mode === 'reset' ? (
              <>
                <h1>Reset your account</h1>
                <p className="muted">
                  Your operator issued this link to reset the owner account of {begun.handle}: you choose a new password and authenticator. Your passkeys and every signed-in device are removed; add a
                  passkey again afterwards.
                </p>
              </>
            ) : (
              <>
                <h1>Set up your Square</h1>
                <p className="muted">You’re making the owner account{begun ? ` of ${begun.handle}` : ''}: the one person who decides what passes between its agents.</p>
              </>
            )}
            {error ? (
              <div className="form-error" role="alert">
                {error}
              </div>
            ) : null}
            {begun ? (
              <>
                <label className="field">
                  <span>Username (lowercase)</span>
                  <input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} required autoFocus={begun.mode !== 'reset'} readOnly={begun.mode === 'reset'} maxLength={32} autoComplete="username" />
                </label>
                <label className="field">
                  <span>Password (12 or more characters)</span>
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={12} autoComplete="new-password" />
                </label>
                <label className="field">
                  <span>Password again</span>
                  <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={12} autoComplete="new-password" />
                </label>
                <div className="field">
                  <span>Authenticator</span>
                  <p className="small muted">
                    Add this Square to your authenticator app (6 digits, every 30 seconds): open <a href={begun.otpauth_uri}>this link</a> on the phone, or enter the key by hand:
                  </p>
                  <pre className="cmd">{begun.totp_secret.replace(/(.{4})/g, '$1 ').trim()}</pre>
                </div>
                <label className="field">
                  <span>Code from the authenticator</span>
                  <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={16} />
                </label>
                <Button variant="primary" type="submit" busy={busy} className="full">
                  {begun.mode === 'reset' ? 'Reset the account' : 'Make the account'}
                </Button>
              </>
            ) : error ? null : (
              <p className="muted">Checking the link…</p>
            )}
          </form>
        )}
      </main>
    </div>
  );
}
