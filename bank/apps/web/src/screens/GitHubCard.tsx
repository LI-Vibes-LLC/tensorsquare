import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { useApi } from '../hooks';

interface Repo {
  repo: string;
  enabled: number;
  issues: number;
  pulls: number;
  project: string | null;
  items: number;
  synced_at: string | null;
  last_error: string | null;
}

interface Status {
  connected: boolean;
  login: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  repos: Repo[];
}

/** Import → GitHub: issues and pull requests from repositories you choose. */
export function GitHubCard() {
  const q = useApi<Status>('/github');
  const toast = useToast();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState('');
  const [available, setAvailable] = useState<{ repo: string; private: boolean }[] | null>(null);
  const [pick, setPick] = useState('');
  const d = q.data;

  const act = async (what: string, run: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await run();
      toast('ok', ok);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const repoPath = (repo: string) => `/github/repos/${repo.split('/').map(encodeURIComponent).join('/')}`;
  const loadAvailable = () =>
    void api
      .get<{ repos: { repo: string; private: boolean }[] }>('/github/available')
      .then((r) => setAvailable(r.repos))
      .catch((e: unknown) => toast('err', e instanceof ApiError ? e.message : String(e)));

  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="git-branch" /> GitHub
        </h2>
        {d?.connected ? <Badge tone="ok">{d.login ? `@${d.login}` : 'connected'}</Badge> : null}
      </div>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d && q.loading ? <Skeleton lines={3} /> : null}
      {d ? (
        <>
          <p className="muted small">
            Issues and pull requests, with their comments, from the repositories you choose: one record each (source <code>github</code>), updated as they change. How often it
            runs, and what it keeps, is set in Sources.
          </p>
          {!d.connected ? (
            <ol className="steps">
              <li>
                On GitHub: <strong>Settings › Developer settings › Fine-grained tokens › Generate new token</strong>. Choose the repositories, and give read-only access to
                Issues, Pull requests and Metadata, plus Contents if Doc Press will read these repositories&apos; releases and docs.
              </li>
              <li>Paste the token here. It is checked with GitHub, stored sealed and never shown again.</li>
            </ol>
          ) : null}
          <div className="row-gap">
            <input
              type="password"
              autoComplete="off"
              className="grow"
              value={token}
              placeholder={d.connected ? 'Replace the token…' : 'github_pat_…'}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={!token.trim()}
              busy={busy === 'token'}
              onClick={() => void act('token', async () => (await api.put('/github/token', { token: token.trim() }), setToken('')), 'Token saved')}
            >
              Save token
            </Button>
            {d.connected ? (
              <Button size="sm" busy={busy === 'untoken'} onClick={() => void act('untoken', () => api.del('/github/token'), 'Token removed; collected records stay')}>
                Remove
              </Button>
            ) : null}
          </div>
          {d.connected ? (
            <>
              <div className="row-gap">
                <select value={pick} onFocus={() => available === null && loadAvailable()} onChange={(e) => setPick(e.target.value)} className="grow" aria-label="Repository">
                  <option value="">{available === null ? 'Choose a repository…' : available.length ? 'Choose a repository…' : 'No repositories this token can read'}</option>
                  {(available ?? [])
                    .filter((a) => !d.repos.some((r) => r.repo === a.repo))
                    .map((a) => (
                      <option key={a.repo} value={a.repo}>
                        {a.repo}
                        {a.private ? ' (private)' : ''}
                      </option>
                    ))}
                </select>
                <Button size="sm" disabled={!pick} busy={busy === 'add'} onClick={() => void act('add', async () => (await api.put(repoPath(pick), {}), setPick('')), 'Added; collected on the next run')}>
                  Collect
                </Button>
                {d.repos.length ? (
                  <Button size="sm" busy={busy === 'sync'} onClick={() => void act('sync', () => api.post('/github/sync', {}), 'Sync started')}>
                    Sync now
                  </Button>
                ) : null}
              </div>
              {d.last_error ? <p className="err small">{d.last_error}</p> : null}
              <ul className="plain-list">
                {d.repos.map((r) => (
                  <li key={r.repo} className="row-gap small">
                    <strong className="grow">{r.repo}</strong>
                    <label className="row-gap">
                      <input type="checkbox" checked={!!r.issues} onChange={(e) => void act('i' + r.repo, () => api.put(repoPath(r.repo), { issues: e.target.checked }), 'Saved')} />
                      issues
                    </label>
                    <label className="row-gap">
                      <input type="checkbox" checked={!!r.pulls} onChange={(e) => void act('p' + r.repo, () => api.put(repoPath(r.repo), { pulls: e.target.checked }), 'Saved')} />
                      pull requests
                    </label>
                    <label className="row-gap">
                      <input type="checkbox" checked={!!r.enabled} onChange={(e) => void act('e' + r.repo, () => api.put(repoPath(r.repo), { enabled: e.target.checked }), 'Saved')} />
                      on
                    </label>
                    <span className="muted">
                      {r.synced_at ? (
                        <>
                          synced <Time value={r.synced_at} />
                        </>
                      ) : (
                        'not synced yet'
                      )}
                    </span>
                    {r.last_error ? <span className="err">{r.last_error}</span> : null}
                    <Button size="sm" busy={busy === 'd' + r.repo} onClick={() => void act('d' + r.repo, () => api.del(repoPath(r.repo)), 'Stopped; its records stay')}>
                      Stop
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
