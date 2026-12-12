import { useState } from 'react';
import { Button, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';

// Account recovery (S1, server: auth/account.ts), in Settings' Account card: a new password, a new authenticator and new
// recovery codes (each asks the owner to confirm it's them first: ConfirmGate), and the operator's reset link, which the
// owner can cancel, with the notice once a reset was used.

export interface AccountView {
  username: string | null;
  recovery_codes_left: number;
  passkeys: number;
  reset_link: { issued_at: string; expires_at: string } | null;
  reset_at: string | null;
}

export function AccountSecurity() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<AccountView>('/account');
  const [open, setOpen] = useState<'password' | 'totp' | null>(null);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [totp, setTotp] = useState<{ totp_secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const a = q.data;
  const close = () => {
    setOpen(null);
    setPassword('');
    setAgain('');
    setTotp(null);
    setCode('');
  };
  return (
    <div id="account-recovery">
      {a?.reset_link ? (
        <div className="attn tone-warn" role="alert">
          <div className="grow">
            <div className="attn-title">Your operator issued a reset link for this account</div>
            <div className="attn-detail">
              Made <Time value={a.reset_link.issued_at} />, usable until <Time value={a.reset_link.expires_at} abs />. Whoever uses it sets a new password and authenticator. If you didn’t ask for it, cancel
              it.
            </div>
          </div>
          <Button size="sm" variant="danger" busy={busy === 'revoke'} onClick={() => void run('revoke', async () => (await api.post('/account/reset-link/revoke'), q.reload()), 'Reset link cancelled.')}>
            Cancel the reset link
          </Button>
        </div>
      ) : null}
      {a?.reset_at ? (
        <div className="attn tone-info">
          <div className="grow">
            <div className="attn-title">Your account was reset by your operator</div>
            <div className="attn-detail">
              On <Time value={a.reset_at} abs />: a new password and authenticator were set, and every passkey and signed-in device was removed. Add your passkeys again above.
            </div>
          </div>
          <Button size="sm" busy={busy === 'dismiss'} onClick={() => void run('dismiss', async () => (await api.post('/account/reset-notice/dismiss'), q.reload()))}>
            Dismiss
          </Button>
        </div>
      ) : null}

      <div className="switch-row">
        <span>Password</span>
        <Button size="sm" icon="key" onClick={() => (open === 'password' ? close() : (close(), setOpen('password')))}>
          {open === 'password' ? 'Cancel' : 'Change password'}
        </Button>
      </div>
      {open === 'password' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (password !== again) return toast('err', 'The passwords differ.');
            void run(
              'password',
              async () => {
                const out = await api.post<{ other_sessions_ended: number }>('/account/password', { password });
                close();
                toast('ok', out.other_sessions_ended ? `Password changed. ${out.other_sessions_ended} other signed-in session${out.other_sessions_ended === 1 ? '' : 's'} ended.` : 'Password changed.');
              },
            );
          }}
        >
          <label className="field">
            <span>New password (12 or more characters)</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={12} autoComplete="new-password" />
          </label>
          <label className="field">
            <span>New password again</span>
            <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={12} autoComplete="new-password" />
          </label>
          <p className="small muted">Every other signed-in device is signed out. This one stays signed in.</p>
          <Button variant="primary" type="submit" busy={busy === 'password'}>
            Save the new password
          </Button>
        </form>
      ) : null}

      <div className="switch-row">
        <span>Authenticator</span>
        <Button
          size="sm"
          icon="refresh"
          busy={busy === 'totp-begin'}
          onClick={() => {
            if (open === 'totp') return close();
            close();
            void run('totp-begin', async () => {
              setTotp(await api.post<{ totp_secret: string; otpauth_uri: string }>('/account/totp/begin'));
              setOpen('totp');
            });
          }}
        >
          {open === 'totp' ? 'Cancel' : 'Use a new authenticator'}
        </Button>
      </div>
      {open === 'totp' && totp ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run('totp', async () => {
              const out = await api.post<{ other_sessions_ended: number }>('/account/totp/finish', { code: code.replace(/\s+/g, '') });
              close();
              toast('ok', out.other_sessions_ended ? `New authenticator in use. ${out.other_sessions_ended} other signed-in session${out.other_sessions_ended === 1 ? '' : 's'} ended.` : 'New authenticator in use.');
            });
          }}
        >
          <p className="small muted">
            Add this Square to your authenticator app: open <a href={totp.otpauth_uri}>this link</a> on the phone, or enter the key by hand. Your old authenticator keeps working until you enter a code from
            the new one here.
          </p>
          <pre className="cmd">{totp.totp_secret.replace(/(.{4})/g, '$1 ').trim()}</pre>
          <label className="field">
            <span>Code from the new authenticator</span>
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={16} />
          </label>
          <Button variant="primary" type="submit" busy={busy === 'totp'}>
            Use this authenticator
          </Button>
        </form>
      ) : null}

      <div className="switch-row">
        <span>Recovery codes{a ? <span className="muted small"> · {a.recovery_codes_left} of 10 unused</span> : null}</span>
        <Button
          size="sm"
          icon="list-checks"
          busy={busy === 'codes'}
          onClick={() => {
            if (!window.confirm('Make ten new recovery codes? Your current ones stop working, and every other signed-in device is signed out.')) return;
            void run('codes', async () => {
              const out = await api.post<{ recovery_codes: string[]; other_sessions_ended: number }>('/account/recovery-codes');
              setCodes(out.recovery_codes);
              if (out.other_sessions_ended) toast('info', `${out.other_sessions_ended} other signed-in session${out.other_sessions_ended === 1 ? '' : 's'} ended.`);
              q.reload();
            });
          }}
        >
          Make new codes
        </Button>
      </div>
      {codes ? (
        <div>
          <p className="small">Each one signs you in once instead of an authenticator code. They are not shown again: save them somewhere safe, away from this device.</p>
          <pre className="cmd">{codes.join('\n')}</pre>
          <Button size="sm" onClick={() => setCodes(null)}>
            I’ve saved them
          </Button>
        </div>
      ) : null}
    </div>
  );
}
