import { useEffect, useState } from 'react';
import { ErrorBox, Icon, Skeleton } from '@tensorsquare/ui';
import { Link } from '@tensorsquare/shell';
import { api } from '../api';

// Where Google sends the owner back after signing in. The session cookie is SameSite=Strict, so that
// redirect itself arrives without it; this page, loaded signed in, hands the code to the Square.

export function OAuthGoogle() {
  const [state, setState] = useState<{ ok: boolean; message: string; account?: string | null } | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const code = q.get('code');
    const st = q.get('state');
    const err = q.get('error');
    // The code leaves the address bar at once.
    history.replaceState(null, '', window.location.pathname);
    if (err || !code || !st) return void setState({ ok: false, message: err === 'access_denied' ? 'You didn’t allow it at Google. Nothing changed.' : 'Google didn’t send a sign-in back. Start again from Connections.' });
    api
      .post<{ connection: { name: string; account: string | null } }>('/oauth/google/finish', { state: st, code })
      .then((out) => setState({ ok: true, message: `${out.connection.name} is signed in.`, account: out.connection.account }))
      .catch((e: { message?: string }) => setState({ ok: false, message: e.message ?? 'The sign-in didn’t complete.' }));
  }, []);
  return (
    <div className="page" style={{ maxWidth: 560 }}>
      <h1>
        <Icon name="mail" /> Google sign-in
      </h1>
      {!state ? (
        <Skeleton lines={2} />
      ) : state.ok ? (
        <div className="callout tone-ok">
          <Icon name="check" />
          <div className="callout-body">
            <div className="callout-title">{state.message}</div>
            {state.account ? `As ${state.account}. ` : ''}Run its test on <Link to="/connections">Connections</Link>.
          </div>
        </div>
      ) : (
        <ErrorBox error={{ message: state.message }} />
      )}
    </div>
  );
}
