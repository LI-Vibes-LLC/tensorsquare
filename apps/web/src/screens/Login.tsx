import { useEffect, useRef, useState } from 'react';
import { Button } from '@tensorsquare/ui';
import { api, ApiError, setCsrf } from '../api';
import { autofillAvailable, cancelled, passkeyError, passkeysPossibleHere, signInWithPasskey } from '../passkeys';

/** How often the browser's passkey suggestion is renewed: its server challenge lasts five minutes. */
const AUTOFILL_RENEW_MS = 4 * 60 * 1000;

// Sign-in. The same page whether or not the Square has an owner yet (the server doesn't say before sign-in, QC33-5); a
// new Square's owner starts from their setup link instead. A passkey (N1) signs in with one tap: offered by the
// browser among its saved sign-ins when it holds one for this address (autofill), and by the passkey button.
export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const possible = passkeysPossibleHere();
  const done = useRef(false);

  const finish = (csrf: string) => {
    if (done.current) return;
    done.current = true;
    setCsrf(csrf);
    setPassword('');
    onSignedIn();
  };

  // The browser's own suggestion: shown only when it holds a passkey for this address. Renewed before its challenge
  // runs out, but never while the owner's own passkey dialog is open (starting one cancels any other, QC1-6); offered
  // again once that dialog ends without signing in.
  const explicit = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const stopped = useRef(false);
  // Each offer's number: an offer still fetching its options when a newer one, or the owner's own dialog, starts is
  // withdrawn before it asks the browser (QC2-2).
  const generation = useRef(0);
  const offer = async () => {
    window.clearTimeout(timer.current);
    const mine = ++generation.current;
    if (stopped.current || explicit.current || !(await autofillAvailable())) return;
    timer.current = window.setTimeout(() => void offer(), AUTOFILL_RENEW_MS);
    try {
      const out = await signInWithPasskey(true, () => mine === generation.current && !explicit.current && !stopped.current);
      if (!stopped.current) finish(out.csrf);
    } catch (e) {
      if (!stopped.current && !explicit.current && !cancelled(e)) setError(passkeyError(e));
    }
  };
  useEffect(() => {
    stopped.current = false;
    void offer();
    return () => {
      stopped.current = true;
      window.clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const withPasskey = async () => {
    explicit.current = true;
    generation.current++;
    window.clearTimeout(timer.current);
    setPasskeyBusy(true);
    setError(undefined);
    try {
      finish((await signInWithPasskey()).csrf);
    } catch (e) {
      if (!cancelled(e)) setError(passkeyError(e));
      explicit.current = false;
      void offer();
    } finally {
      setPasskeyBusy(false);
    }
  };

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const out = await api.post<{ csrf: string; used_recovery_code: boolean }>('/session', { password, code: code.replace(/\s+/g, '') });
      finish(out.csrf);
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
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          autoComplete="off"
        >
          <h1>Sign in</h1>
          <p className="muted">Your Square: where your agents meet, and where you decide what passes between them.</p>
          {error ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
          {possible ? (
            <>
              <Button variant="primary" icon="key" type="button" busy={passkeyBusy} className="full" onClick={() => void withPasskey()}>
                Sign in with a passkey
              </Button>
              <p className="muted small" style={{ textAlign: 'center' }}>
                or with your password and code
              </p>
            </>
          ) : null}
          <label className="field">
            <span>Password</span>
            <input type="password" autoComplete="current-password webauthn" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus={!possible} />
          </label>
          <label className="field">
            <span>Authenticator code or recovery code</span>
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={64} />
          </label>
          <Button variant={possible ? 'secondary' : 'primary'} type="submit" busy={busy} className="full">
            Sign in
          </Button>
          <p className="muted small" style={{ marginTop: 12 }}>
            New Square? Open the setup link you were given (this Square&rsquo;s address, then <code>/setup#…</code>) to make your account.
          </p>
        </form>
      </main>
    </div>
  );
}
