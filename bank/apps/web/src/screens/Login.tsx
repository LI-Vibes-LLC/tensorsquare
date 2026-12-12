import { useState } from 'react';
import { api, ApiError, setToken } from '../api';
import { Wordmark } from '../components/Logo';
import { Button } from '../components/ui';

export function Login({ ownerExists, onSignedIn }: { ownerExists: boolean; onSignedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const out = await api.post<{ token: string; used_recovery_code: boolean }>('/session', { password, code: code.replace(/\s+/g, '') });
      setToken(out.token);
      setPassword('');
      onSignedIn();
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
        <Wordmark />
        {ownerExists ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            autoComplete="off"
          >
            <h1>Sign in</h1>
            <p className="muted">Private admin console. Reachable only through your SSH tunnel.</p>
            {error ? (
              <div className="form-error" role="alert">
                {error}
              </div>
            ) : null}
            <label className="field">
              <span>Password</span>
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
            </label>
            <label className="field">
              <span>Authenticator code or recovery code</span>
              <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={64} />
            </label>
            <Button variant="primary" type="submit" busy={busy} className="full">
              Sign in
            </Button>
          </form>
        ) : (
          <div>
            <h1>Create the owner account first</h1>
            <p className="muted">There is no owner yet. On the server, in your own SSH session, run:</p>
            <pre className="cmd">sudo -u tensorbank /srv/tensorbank/bin/tensorbank owner:create</pre>
            <p className="muted">It sets your password and authenticator and shows recovery codes once. Then reload this page.</p>
          </div>
        )}
      </main>
    </div>
  );
}
