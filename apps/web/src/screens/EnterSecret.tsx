import { useEffect, useState } from 'react';
import { Button, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { Link } from '@tensorsquare/shell';
import { api } from '../api';
import { useAction } from '../hooks';

// URL-mode credential entry: a one-time link to this page, opened by the owner, signed in. The token is
// in the link's fragment (never sent anywhere but the API's body); the value goes straight into the vault and is not
// shown again, here or anywhere.

interface Described {
  connection: string;
  provider: string;
  label: string;
  why: string;
  requested_by: string;
}

export function EnterSecret() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [token] = useState(() => window.location.hash.slice(1));
  const [about, setAbout] = useState<Described | null>(null);
  const [error, setError] = useState<{ message: string } | null>(null);
  const [value, setValue] = useState('');
  const [done, setDone] = useState(false);
  useEffect(() => {
    // The token leaves the address bar at once (history, screenshots); the page keeps it in memory.
    history.replaceState(null, '', window.location.pathname);
    if (!token) return void setError({ message: 'This link is incomplete. Open it again from Connections.' });
    api
      .post<Described>('/secret-entry/describe', { token })
      .then(setAbout)
      .catch((e: { message?: string }) => setError({ message: e.message ?? 'This link has expired or was already used.' }));
  }, [token]);
  const save = () =>
    void run('save', async () => {
      await api.post('/secret-entry', { token, value });
      setValue('');
      setDone(true);
    });
  return (
    <div className="page" style={{ maxWidth: 560 }}>
      <h1>
        <Icon name="key" /> Enter a credential
      </h1>
      {error ? (
        <ErrorBox error={error} />
      ) : done ? (
        <div className="callout tone-ok">
          <Icon name="check" />
          <div className="callout-body">
            <div className="callout-title">Saved in the vault</div>
            It won’t be shown again. This link no longer works. <Link to="/connections">Back to Connections</Link>
          </div>
        </div>
      ) : !about ? (
        <Skeleton lines={3} />
      ) : (
        <>
          <p>
            <strong>{about.label}</strong> for <strong>{about.connection}</strong> <span className="muted">({about.provider})</span>
          </p>
          {about.requested_by !== 'you' ? (
            <p className="small">
              Asked for by {about.requested_by}
              {about.why ? (
                <>
                  : <span className="untrusted">“{about.why}”</span>
                </>
              ) : null}
              . Enter it only if you meant this connection to have it.
            </p>
          ) : null}
          <label className="field">
            <span>Value</span>
            <input type="password" autoComplete="off" spellCheck={false} value={value} maxLength={16384} onChange={(e) => setValue(e.target.value)} autoFocus />
          </label>
          <p className="muted small">It goes straight into this Square’s vault, encrypted. Your agents never see it; the Square uses it for this connection’s calls only.</p>
          <Button variant="primary" icon="lock" disabled={!value.trim()} busy={busy === 'save'} onClick={save}>
            Save in the vault
          </Button>
        </>
      )}
    </div>
  );
}
