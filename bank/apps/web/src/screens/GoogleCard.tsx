import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { SQUARE, SquareGoogleNote, SquareGoogleOff } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)

// Import → Google: Gmail and Drive through the owner's own Google Cloud OAuth client (a Workspace
// "Internal" app, DEC-11). Set up once: create the client, upload its file, sign in. Then choose
// Gmail labels (collected privately; shared with apps only label by label, DEC-10) and Drive
// folders.

interface Label {
  label_id: string;
  name: string;
  tag: string;
  kind: string;
  collect: number;
  share_apps: number;
  backfill_done: number;
  threads: number;
  synced_at: string | null;
}

interface Folder {
  folder_id: string;
  name: string;
  project: string | null;
  subfolder_mode: 'all' | 'only' | 'except';
  subfolders: string;
  collect: number;
  files: number;
  synced_at: string | null;
  last_error: string | null;
}

interface Calendar {
  calendar_id: string;
  name: string;
  project: string | null;
  collect: number;
  bots: number;
  events: number;
  synced_at: string | null;
  last_error: string | null;
}

interface GoogleStatus {
  key_error: string | null;
  redirect_uri: string;
  client: { client_id: string } | null;
  account: { email: string | null; connected_at: string | null; gmail: boolean; drive: boolean; calendar: boolean } | null;
  last_sync_at: string | null;
  last_error: string | null;
  syncing: boolean;
  labels: Label[];
  folders: Folder[];
  calendars: Calendar[];
}

export function GoogleCard() {
  const q = useApi<GoogleStatus>('/google');
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const params = new URLSearchParams(window.location.search);
  const returned = params.get('google') === 'connected' ? 'Google is connected.' : null;
  const returnedError = params.get('google_error');
  // The latest status: from polling while a sync runs, else as loaded (a reload replaces it).
  const [live, setLive] = useState<GoogleStatus | null>(null);
  useEffect(() => setLive(null), [q.data]);
  const s = live ?? q.data;

  // While a sync runs, the card refreshes: one request at a time, the next a few seconds after the
  // last settles (failed ones included), until a refreshed status says the sync has finished.
  const syncing = !!s?.syncing;
  useEffect(() => {
    if (!syncing) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      api
        .get<GoogleStatus>('/google')
        .then((r) => !stopped && setLive(r))
        .catch(() => {})
        .finally(() => {
          if (!stopped) timer = setTimeout(tick, 3000);
        });
    };
    timer = setTimeout(tick, 3000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [syncing]);

  const run = async (label: string, f: () => Promise<GoogleStatus | unknown>) => {
    setBusy(label);
    setErr(undefined);
    try {
      await f();
      q.reload();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const uploadClient = (file: File) =>
    void run('client', async () => {
      if (file.size > 20_000) throw new ApiError(400, 'too_large', 'That file is too large to be an OAuth client file.');
      await api.put('/google/client', { json: await file.text() });
      toast('ok', 'OAuth client saved (sealed on the server)');
    });

  // On the loopback address (the SSH tunnel) Google's return lands here. Anywhere else (the tailnet name) it can't, so
  // Google opens in a new tab and the owner pastes the address it ends on.
  const onLoopback = /^(127\.|localhost$|\[::1\]$)/.test(window.location.hostname);
  const [pasting, setPasting] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const connect = () => {
    // The new tab is opened now, during the click (a popup blocker allows that), and sent to Google once the sign-in
    // URL arrives; it can't reach back to this page. If it was blocked anyway, the link shown below opens it.
    const tab = onLoopback ? null : window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    void run('connect', async () => {
      try {
        const { url } = await api.post<{ url: string }>('/google/connect', {});
        if (onLoopback) return window.location.assign(url);
        setAuthUrl(url);
        setPasting(true);
        if (tab) tab.location.href = url;
      } catch (e) {
        tab?.close();
        throw e;
      }
    });
  };
  const finish = (pasted: string) =>
    void run('finish', async () => {
      await api.post('/google/finish', { url: pasted });
      setPasting(false);
      toast('ok', 'Google is connected. Choose what to collect below.');
    });

  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>
          <Icon name="mail" /> Google: Gmail, Drive and Calendar
        </h2>
        {s?.account ? (
          <Button size="sm" icon="refresh" busy={busy === 'sync' || s.syncing} onClick={() => void run('sync', () => api.post('/google/sync', {}))}>
            Sync now
          </Button>
        ) : null}
      </div>
      {returned ? <p className="ok small">{returned} Choose what to collect below.</p> : null}
      {returnedError ? <p className="err small">{returnedError}</p> : null}
      {err ? <p className="err small">{err}</p> : null}
      {s?.key_error ? <p className="err small">{s.key_error}</p> : null}
      {!s ? null : SQUARE && !s.account ? <SquareGoogleNote /> /* TensorSquare fork (docs/fork-ledger.md) */ : (!s.client && !SQUARE) || !s.account ? ( // TensorSquare fork (docs/fork-ledger.md)
        <Setup
          status={s}
          busy={busy}
          onPick={() => fileInput.current?.click()}
          onConnect={connect}
          onRemove={() => void run('remove', () => api.del('/google/client'))}
          pasting={pasting || !onLoopback}
          authUrl={authUrl}
          onFinish={finish}
        />
      ) : (
        <>
          <p className="small">
            Connected as <strong>{s.account.email}</strong> · read-only{' '}
            {[s.account.gmail && 'Gmail', s.account.drive && 'Drive', s.account.calendar && 'Calendar'].filter(Boolean).join(', ')} · {s.last_sync_at ? <>last sync <Time value={s.last_sync_at} /></> : 'not synced yet'}
            {s.syncing ? ' · syncing now' : ''}
          </p>
          {s.last_error ? <p className="err small">{s.last_error}</p> : null}
          <div className="grid-2 google-grid">
            {s.account.gmail ? <Labels labels={s.labels} busy={busy} run={run} /> : <p className="muted small">Gmail access was not granted at sign-in.</p>}
            {s.account.drive ? <Folders folders={s.folders} busy={busy} run={run} /> : <p className="muted small">Drive access was not granted at sign-in.</p>}
            {s.account.calendar ? (
              <Calendars calendars={s.calendars} busy={busy} run={run} />
            ) : (
              <p className="muted small">Calendar access was not granted at sign-in. Sign in again (Disconnect, then Sign in with Google) to add it.</p>
            )}
          </div>
          <div className="row-gap end">
            {SQUARE ? <SquareGoogleOff /> : ( // TensorSquare fork (docs/fork-ledger.md)
            <Button size="sm" variant="ghost" busy={busy === 'disconnect'} onClick={() => void run('disconnect', () => api.post('/google/disconnect', {}))}>
              Disconnect Google
            </Button>
            )} {/* TensorSquare fork (docs/fork-ledger.md) */}
          </div>
        </>
      )}
      <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={(e) => (e.target.files?.[0] && uploadClient(e.target.files[0]), (e.target.value = ''))} />
    </section>
  );
}

function Setup({
  status,
  busy,
  onPick,
  onConnect,
  onRemove,
  pasting,
  authUrl,
  onFinish,
}: {
  status: GoogleStatus;
  busy: string | null;
  onPick: () => void;
  onConnect: () => void;
  onRemove: () => void;
  pasting: boolean;
  authUrl: string | null;
  onFinish: (url: string) => void;
}) {
  const [pasted, setPasted] = useState('');
  return (
    <>
      <p className="muted small">
        TensorBank reads Gmail, Drive and Calendar through your own Google Cloud app, so nothing passes through anyone else's. Read-only: it never sends, changes or deletes anything in
        Google. Set up once (about ten minutes, as the Workspace admin):
      </p>
      <ol className="steps">
        <li>
          At <strong>console.cloud.google.com</strong>, create a project named <em>TensorBank</em>.
        </li>
        <li>
          <strong>APIs &amp; Services › Library</strong>: enable the <strong>Gmail API</strong>, the <strong>Google Drive API</strong> and the <strong>Google Calendar API</strong>.
        </li>
        <li>
          <strong>OAuth consent screen</strong>: user type <strong>Internal</strong> (only your Workspace's accounts; no review by Google, sign-ins don't expire), app name
          TensorBank, your email as support contact. No scopes need adding there.
        </li>
        <li>
          <strong>Credentials › Create credentials › OAuth client ID</strong>, application type <strong>Desktop app</strong>, then <strong>Download JSON</strong>.
        </li>
        <li>
          <div className="row-gap">
          {status.client ? (
            <>
              <Badge tone="ok" icon="check">
                OAuth client saved
              </Badge>
              <code className="small ellipsis">{status.client.client_id}</code>
              <Button size="sm" variant="ghost" busy={busy === 'remove'} onClick={onRemove}>
                Remove
              </Button>
            </>
          ) : (
            <Button size="sm" icon="upload" busy={busy === 'client'} onClick={onPick}>
              Upload the client JSON
            </Button>
          )}
          </div>
        </li>
        <li>
          <div className="row-gap">
          <Button variant="primary" size="sm" icon="external" disabled={!status.client} busy={busy === 'connect'} onClick={onConnect}>
            Sign in with Google
          </Button>
          <span className="muted small">Choose your Workspace account and allow read-only Gmail, Drive and Calendar. Google returns you here.</span>
          </div>
          {pasting && status.client ? (
            <form
              className="row-gap"
              onSubmit={(e) => {
                e.preventDefault();
                if (pasted.trim()) onFinish(pasted);
              }}
            >
              <label className="grow small">
                {authUrl ? (
                  <>
                    Google's sign-in opened in a new tab (or{' '}
                    <a href={authUrl} target="_blank" rel="noopener noreferrer">
                      open it here
                    </a>
                    ).{' '}
                  </>
                ) : null}
                After you allow access, Google's last page won't load from here (it returns to <code>{status.redirect_uri}</code>). Copy that tab's whole address and
                paste it:
                <input type="url" value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="http://127.0.0.1:7411/google/callback?state=…" autoComplete="off" spellCheck={false} />
              </label>
              <Button type="submit" size="sm" variant="primary" busy={busy === 'finish'} disabled={!pasted.trim()}>
                Finish sign-in
              </Button>
            </form>
          ) : null}
        </li>
      </ol>
      <p className="muted small">
        Sign-in comes back to <code>{status.redirect_uri}</code>: over the SSH tunnel it lands here; over Tailscale, paste the address it ends on as shown above. The client
        secret and sign-in are stored sealed with a key that isn't in the database or its backups.
      </p>
    </>
  );
}

function Labels({ labels, busy, run }: { labels: Label[]; busy: string | null; run: (label: string, f: () => Promise<unknown>) => Promise<void> }) {
  const patch = (l: Label, body: { collect?: boolean; share_apps?: boolean }) => void run(`label:${l.label_id}`, () => api.patch(`/google/labels/${encodeURIComponent(l.label_id)}`, body));
  return (
    <div>
      <div className="row-gap">
        <h3 className="section-label grow">Gmail labels</h3>
        <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'labels'} onClick={() => void run('labels', () => api.post('/google/labels/refresh', {}))}>
          {labels.length ? 'Refresh' : 'Load labels'}
        </Button>
      </div>
      <p className="muted small">
        Nothing is collected until you turn a label on. Collected mail is yours only: ChatGPT and bots can't read it, unless you also share the label with apps (bots never).
      </p>
      {labels.length ? (
        <table className="table compact">
          <thead>
            <tr>
              <th>Label</th>
              <th>Collect</th>
              <th>Share with apps</th>
              <th className="num">Threads</th>
            </tr>
          </thead>
          <tbody>
            {labels.map((l) => (
              <tr key={l.label_id}>
                <td>
                  {l.collect ? (
                    <Link to={`/library?tag=${encodeURIComponent(l.tag)}`}>{l.name}</Link>
                  ) : (
                    l.name
                  )}
                  {l.collect && !l.backfill_done ? <span className="muted small"> · collecting older mail</span> : null}
                </td>
                <td>
                  <input type="checkbox" aria-label={`Collect ${l.name}`} checked={!!l.collect} disabled={busy === `label:${l.label_id}`} onChange={(e) => patch(l, { collect: e.target.checked })} />
                </td>
                <td>
                  <input type="checkbox" aria-label={`Share ${l.name} with apps`} checked={!!l.share_apps} disabled={busy === `label:${l.label_id}` || !l.collect} onChange={(e) => patch(l, { share_apps: e.target.checked })} />
                </td>
                <td className="num">{l.threads || ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

function Folders({ folders, busy, run }: { folders: Folder[]; busy: string | null; run: (label: string, f: () => Promise<unknown>) => Promise<void> }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: string; name: string }[] | null>(null);
  const [project, setProject] = useState('');
  const search = () =>
    void run('find', async () => {
      const r = await api.get<{ folders: { id: string; name: string }[] }>(`/google/drive/folders?${new URLSearchParams({ q })}`);
      setFound(r.folders);
    });
  return (
    <div>
      <h3 className="section-label">Drive folders</h3>
      <p className="muted small">Everything under a folder you add (Docs, Sheets, Slides, PDFs, Word and text files) becomes a record, updated when it changes in Drive.</p>
      {folders.length ? (
        <ul className="upload-list">
          {folders.map((f) => (
            <li key={f.folder_id}>
              <span className="ellipsis">{f.name}</span>
              {f.project ? <Badge tone="info">{f.project}</Badge> : null}
              <span className="muted small">{f.synced_at ? `${plural(f.files, 'file')}` : 'waiting for sync'}</span>
              {f.last_error ? <span className="err small">{f.last_error}</span> : null}
              <SubfolderPicker folder={f} run={run} />
              <Button size="sm" variant="ghost" icon="x" aria-label={`Stop collecting ${f.name}`} busy={busy === `rm:${f.folder_id}`} onClick={() => void run(`rm:${f.folder_id}`, () => api.del(`/google/drive/folders/${encodeURIComponent(f.folder_id)}`))} />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="field-row">
        <label className="field grow">
          <span>Find a folder</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} placeholder="Folder name (empty: top level)" />
        </label>
        <label className="field">
          <span>Project (optional)</span>
          <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} />
        </label>
      </div>
      <Button size="sm" icon="search" busy={busy === 'find'} onClick={search}>
        Search Drive
      </Button>
      {found ? (
        found.length ? (
          <ul className="upload-list">
            {found.map((f) => (
              <li key={f.id}>
                <span className="ellipsis">{f.name}</span>
                {folders.some((x) => x.folder_id === f.id) ? (
                  <Badge tone="ok">added</Badge>
                ) : (
                  <Button size="sm" icon="plus" busy={busy === `add:${f.id}`} onClick={() => void run(`add:${f.id}`, () => api.put(`/google/drive/folders/${encodeURIComponent(f.id)}`, { name: f.name, project: project.trim() || null }))}>
                    Add
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">No folders found.</p>
        )
      ) : null}
    </div>
  );
}

function Calendars({ calendars, busy, run }: { calendars: Calendar[]; busy: string | null; run: (label: string, f: () => Promise<unknown>) => Promise<void> }) {
  const [found, setFound] = useState<{ id: string; name: string; primary: boolean }[] | null>(null);
  const [project, setProject] = useState('');
  const load = () =>
    void run('calendars', async () => {
      const r = await api.get<{ calendars: { id: string; name: string; primary: boolean }[] }>('/google/calendars');
      setFound(r.calendars);
    });
  const save = (c: Calendar, body: Partial<{ collect: boolean; bots: boolean }>) =>
    void run(`cal:${c.calendar_id}`, () =>
      // Only the switch changed: the server keeps the others as they are now (a stale page can't restore bot sharing).
      api.put(`/google/calendars/${encodeURIComponent(c.calendar_id)}`, body),
    );
  return (
    <div className="span-2">
      <div className="row-gap">
        <h3 className="section-label grow">Calendars</h3>
        <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'calendars'} onClick={load}>
          {found ? 'Refresh' : 'Load calendars'}
        </Button>
      </div>
      <p className="muted small">
        Each event from a week ago to two months ahead becomes a record (when, where, who, the description), updated when it changes; Today shows what's coming up. Events are for
        your own apps only unless you let bots read a calendar.
      </p>
      {calendars.length ? (
        <table className="table compact">
          <thead>
            <tr>
              <th>Calendar</th>
              <th>Collect</th>
              <th>Bots may read</th>
              <th className="num">Events</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {calendars.map((c) => (
              <tr key={c.calendar_id}>
                <td>
                  {c.name} {c.project ? <Badge tone="info">{c.project}</Badge> : null}
                  {c.last_error ? <div className="err small">{c.last_error}</div> : null}
                </td>
                <td>
                  <input type="checkbox" aria-label={`Collect ${c.name}`} checked={!!c.collect} disabled={busy === `cal:${c.calendar_id}`} onChange={(e) => save(c, { collect: e.target.checked })} />
                </td>
                <td>
                  <input type="checkbox" aria-label={`Let bots read ${c.name}`} checked={!!c.bots} disabled={busy === `cal:${c.calendar_id}`} onChange={(e) => save(c, { bots: e.target.checked })} />
                </td>
                <td className="num">{c.synced_at ? c.events : <span className="muted small">waiting for sync</span>}</td>
                <td>
                  <Button size="sm" variant="ghost" icon="x" aria-label={`Stop collecting ${c.name}`} busy={busy === `rmcal:${c.calendar_id}`} onClick={() => void run(`rmcal:${c.calendar_id}`, () => api.del(`/google/calendars/${encodeURIComponent(c.calendar_id)}`))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {found ? (
        <>
          <label className="field">
            <span>Project for a calendar you add (optional)</span>
            <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} />
          </label>
          <ul className="upload-list">
            {found.map((f) => (
              <li key={f.id}>
                <span className="ellipsis">
                  {f.name}
                  {f.primary ? <span className="muted small"> · your main calendar</span> : null}
                </span>
                {calendars.some((x) => x.calendar_id === f.id) ? (
                  <Badge tone="ok">added</Badge>
                ) : (
                  <Button size="sm" icon="plus" busy={busy === `addcal:${f.id}`} onClick={() => void run(`addcal:${f.id}`, () => api.put(`/google/calendars/${encodeURIComponent(f.id)}`, { name: f.name, project: project.trim() || null }))}>
                    Add
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

interface Sub {
  id: string;
  name: string;
}

/** Which subfolders of a chosen folder are collected: all, only some, or all but some (browsed level by level). */
function SubfolderPicker({ folder, run }: { folder: Folder; run: (label: string, f: () => Promise<unknown>) => Promise<void> }) {
  const parse = (): Sub[] => {
    try {
      return JSON.parse(folder.subfolders || '[]') as Sub[];
    } catch {
      return [];
    }
  };
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(folder.subfolder_mode);
  const [chosen, setChosen] = useState<Sub[]>(parse);
  const [path, setPath] = useState<Sub[]>([{ id: folder.folder_id, name: folder.name }]);
  const [children, setChildren] = useState<Sub[] | null>(null);
  const [err, setErr] = useState<string>();
  const here = path[path.length - 1]!;
  useEffect(() => {
    if (!open) return;
    setChildren(null);
    setErr(undefined);
    // Only the folder shown now fills the list: a reply for one left meanwhile (a breadcrumb clicked) is dropped, so a
    // tick never saves a folder from another level (QC413-4).
    let current = true;
    api
      .get<{ folders: Sub[] }>(`/google/drive/folders/${encodeURIComponent(here.id)}/subfolders`)
      .then((r) => current && setChildren(r.folders))
      .catch((e: unknown) => current && setErr(e instanceof ApiError ? e.message : String(e)));
    return () => {
      current = false;
    };
  }, [open, here.id]);
  const label = folder.subfolder_mode === 'all' ? 'all subfolders' : `${folder.subfolder_mode === 'only' ? 'only' : 'all but'} ${plural(parse().length, 'subfolder')}`;
  const toggle = (s: Sub) => setChosen((c) => (c.some((x) => x.id === s.id) ? c.filter((x) => x.id !== s.id) : [...c, s]));
  return (
    <span className="subfolders">
      <button type="button" className="link-btn small" onClick={() => setOpen(!open)} aria-expanded={open}>
        {label}
      </button>
      {open ? (
        <div className="subfolder-editor">
          <label className="field">
            <span>Collect</span>
            <select value={mode} onChange={(e) => setMode(e.target.value as Folder['subfolder_mode'])}>
              <option value="all">Everything under this folder</option>
              <option value="only">Only the subfolders ticked below (and what is under them)</option>
              <option value="except">Everything except the subfolders ticked below</option>
            </select>
          </label>
          {mode !== 'all' ? (
            <>
              <div className="row-gap small">
                {path.map((p, i) => (
                  <span key={p.id}>
                    {i ? ' / ' : ''}
                    <button type="button" className="link-btn small" onClick={() => setPath(path.slice(0, i + 1))}>
                      {p.name}
                    </button>
                  </span>
                ))}
              </div>
              {mode === 'only' && !chosen.length ? <p className="warn-text small">Nothing under this folder is collected until you tick a subfolder.</p> : null}
              {err ? <p className="err small">{err}</p> : null}
              {!children && !err ? <p className="muted small">Loading…</p> : null}
              {children && !children.length ? <p className="muted small">No subfolders here.</p> : null}
              <ul className="plain-list">
                {(children ?? []).map((s) => (
                  <li key={s.id} className="row-gap">
                    <label className="row-gap grow">
                      <input type="checkbox" checked={chosen.some((x) => x.id === s.id)} onChange={() => toggle(s)} />
                      {s.name}
                    </label>
                    <button type="button" className="link-btn small" onClick={() => setPath([...path, s])}>
                      open
                    </button>
                  </li>
                ))}
              </ul>
              {chosen.length ? <p className="muted small">Ticked: {chosen.map((s) => s.name).join(', ')}</p> : null}
            </>
          ) : null}
          <div className="row-gap end">
            <Button
              size="sm"
              variant="primary"
              onClick={() =>
                void run(`sub:${folder.folder_id}`, () =>
                  api.put(`/google/drive/folders/${encodeURIComponent(folder.folder_id)}`, { name: folder.name, project: folder.project, collect: !!folder.collect, subfolder_mode: mode, subfolders: mode === 'all' ? [] : chosen }),
                ).then(() => setOpen(false))
              }
            >
              Save
            </Button>
          </div>
        </div>
      ) : null}
    </span>
  );
}