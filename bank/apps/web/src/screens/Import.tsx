import { useEffect, useRef, useState, type DragEvent } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Time } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { GitHubCard } from './GitHubCard';
import { GoogleCard } from './GoogleCard';
import { googleOffered } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)
import { QuickCaptureCard } from './Capture';
import { PackageImportCard } from '../components/PackageImportCard';

// Import: files and folders (one record per file: Markdown, text, HTML, Word, PDF, CSV, JSON),
// and a ChatGPT data export (one record per conversation). Files go one at a time as raw bytes;
// the server converts, redacts credentials and keeps each file as its record's original.

const SUPPORTED = ['.md', '.markdown', '.mdx', '.txt', '.text', '.log', '.html', '.htm', '.csv', '.tsv', '.json', '.docx', '.pdf'];
const MAX_FILE = 50 * 1024 * 1024;

type Outcome =
  | { status: 'created'; record_id: string; title: string; redactions: number }
  | { status: 'duplicate'; record_id: string; title: string }
  | { status: 'rejected'; error: string };

interface QueueItem {
  key: string;
  file: File;
  relPath: string;
  /** The project, tags and confirmation chosen when it was added: changing them later doesn't change where it goes. */
  opts: { project: string; tags: string; confirmed: boolean };
  state: 'waiting' | 'sending' | 'done' | 'failed';
  outcome?: Outcome;
  error?: string;
}

interface ExportJob {
  id: string;
  state: 'running' | 'done' | 'failed';
  started_at: string;
  finished_at: string | null;
  file: string;
  conversations: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  redactions: number;
  error: string | null;
}

const ext = (name: string) => {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
};

/** Files a folder upload leaves out: hidden ones, dependencies and build output, unsupported types. */
function skipInFolder(relPath: string): boolean {
  const parts = relPath.split('/');
  if (parts.some((p) => p.startsWith('.') || p === 'node_modules' || p === '__pycache__' || p === 'dist' || p === 'build')) return true;
  return !SUPPORTED.includes(ext(relPath));
}

export function Import() {
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Import</h1>
          <p className="muted">
            Add documents, your ChatGPT and Claude.ai history, {googleOffered() ? 'Gmail, Drive and GitHub' : 'and GitHub'}. Credentials in them are replaced with <code>[REDACTED]</code> before anything is stored, and each file is kept as its record's
            original.
          </p>
        </div>
      </header>
      <div className="grid-2">
        <FilesCard />
        <ExportCard />
        {googleOffered() ? <GoogleCard /> : null}
        <GitHubCard />
        <QuickCaptureCard />
        <PackageImportCard />
      </div>
    </div>
  );
}

function FilesCard() {
  const projects = useApi<{ projects: { project: string | null }[] }>('/projects');
  const [project, setProject] = useState('');
  const [tags, setTags] = useState('');
  const [confirmed, setConfirmed] = useState(true);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [skipped, setSkipped] = useState(0);
  const [drag, setDrag] = useState(false);
  const running = useRef(false);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '');
  }, []);

  const add = (files: File[], fromFolder: boolean) => {
    let skip = 0;
    const items: QueueItem[] = [];
    // As chosen now, for these files (QC349-4).
    const opts = { project, tags, confirmed };
    for (const f of files) {
      const relPath = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      if (fromFolder && skipInFolder(relPath)) {
        skip++;
        continue;
      }
      items.push({ key: `${relPath}:${f.size}:${f.lastModified}:${Math.random()}`, file: f, relPath, opts, state: 'waiting' });
    }
    setSkipped((s) => s + skip);
    setQueue((q) => [...q, ...items]);
  };

  // Sends waiting files one at a time.
  useEffect(() => {
    if (running.current) return;
    const next = queue.find((i) => i.state === 'waiting');
    if (!next) return;
    running.current = true;
    const update = (patch: Partial<QueueItem>) => setQueue((q) => q.map((i) => (i.key === next.key ? { ...i, ...patch } : i)));
    update({ state: 'sending' });
    void (async () => {
      try {
        if (next.file.size > MAX_FILE) throw new ApiError(413, 'too_large', 'Files are at most 50 MB.');
        const o = next.opts;
        const params = new URLSearchParams({ name: next.file.name });
        if (next.relPath !== next.file.name) params.set('path', next.relPath);
        if (o.project.trim()) params.set('project', o.project.trim());
        if (o.tags.trim()) params.set('tags', o.tags);
        if (o.confirmed) params.set('confirmed', '1');
        const outcome = await api.upload<Outcome>(`/uploads/file?${params}`, next.file);
        update({ state: outcome.status === 'rejected' ? 'failed' : 'done', outcome });
      } catch (e) {
        update({ state: 'failed', error: e instanceof ApiError ? e.message : String(e) });
      } finally {
        running.current = false;
        setQueue((q) => [...q]); // look for the next one
      }
    })();
  }, [queue]);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    add([...e.dataTransfer.files], false);
  };

  const done = queue.filter((i) => i.outcome?.status === 'created').length;
  const dup = queue.filter((i) => i.outcome?.status === 'duplicate').length;
  const failed = queue.filter((i) => i.state === 'failed').length;
  const pending = queue.filter((i) => i.state === 'waiting' || i.state === 'sending').length;

  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="file" /> Files and folders
        </h2>
      </div>
      <p className="muted small">Markdown, text, HTML, Word (.docx), PDF (with a text layer), CSV and JSON. One record per file, up to 50 MB each.</p>
      <div
        className={drag ? 'drop-zone active' : 'drop-zone'}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={onDrop}
      >
        <Icon name="upload" size={22} />
        <span>Drop files here, or</span>
        <div className="row-gap">
          <Button size="sm" icon="file" onClick={() => filesInput.current?.click()}>
            Choose files
          </Button>
          <Button size="sm" icon="projects" onClick={() => folderInput.current?.click()}>
            Choose a folder
          </Button>
        </div>
        <input ref={filesInput} type="file" multiple hidden onChange={(e) => (add([...(e.target.files ?? [])], false), (e.target.value = ''))} />
        <input ref={folderInput} type="file" multiple hidden onChange={(e) => (add([...(e.target.files ?? [])], true), (e.target.value = ''))} />
      </div>
      <div className="field-row">
        <label className="field grow">
          <span>Project (optional)</span>
          <input value={project} onChange={(e) => setProject(e.target.value)} list="import-projects" placeholder="No project" maxLength={80} />
          <datalist id="import-projects">
            {(projects.data?.projects ?? []).flatMap((p) => (p.project ? [<option key={p.project} value={p.project} />] : []))}
          </datalist>
        </label>
        <label className="field grow">
          <span>Tags (optional)</span>
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="contracts, 2026" />
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
        These are mine and correct: save them as confirmed (otherwise they wait in Review)
      </label>
      {queue.length ? (
        <>
          <p className="small">
            {pending ? `${plural(pending, 'file')} to go · ` : ''}
            {plural(done, 'file')} added{dup ? ` · ${dup} already in the bank` : ''}
            {failed ? ` · ${failed} not added` : ''}
            {skipped ? ` · ${skipped} skipped in folders (hidden, build output or unsupported)` : ''}
          </p>
          <ul className="upload-list">
            {queue.map((i) => (
              <li key={i.key}>
                <span className="ellipsis" title={i.relPath}>
                  {i.relPath}
                </span>
                {i.state === 'waiting' ? <Badge>waiting</Badge> : null}
                {i.state === 'sending' ? <Badge tone="info">sending</Badge> : null}
                {i.outcome?.status === 'created' ? (
                  <Link to={`/library?r=${i.outcome.record_id}`} className="meta-pill">
                    added{i.outcome.redactions ? ` · ${plural(i.outcome.redactions, 'credential')} redacted` : ''}
                  </Link>
                ) : null}
                {i.outcome?.status === 'duplicate' ? (
                  <Link to={`/library?r=${i.outcome.record_id}`} className="meta-pill">
                    already in the bank
                  </Link>
                ) : null}
                {i.state === 'failed' ? (
                  <span className="err small" title={i.outcome?.status === 'rejected' ? i.outcome.error : i.error}>
                    {i.outcome?.status === 'rejected' ? i.outcome.error : i.error}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {!pending ? (
            <Button size="sm" variant="ghost" onClick={() => (setQueue([]), setSkipped(0))}>
              Clear the list
            </Button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function ExportCard() {
  const jobs = useApi<{ jobs: ExportJob[] }>('/uploads/jobs');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const [job, setJob] = useState<ExportJob | null>(null);
  const input = useRef<HTMLInputElement>(null);

  // Polls a running import.
  useEffect(() => {
    if (!job || job.state !== 'running') return;
    const t = setTimeout(() => {
      api
        .get<{ job: ExportJob }>(`/uploads/jobs/${job.id}`)
        .then((r) => {
          setJob(r.job);
          if (r.job.state !== 'running') jobs.reload();
        })
        .catch((e: unknown) => setError(e instanceof ApiError ? e.message : String(e)));
    }, 1500);
    return () => clearTimeout(t);
  }, [job, jobs]);

  const send = async (f: File) => {
    setError(undefined);
    setJob(null);
    setProgress(0);
    try {
      const r = await api.upload<{ job: ExportJob }>(`/uploads/chatgpt-export?${new URLSearchParams({ name: f.name })}`, f, setProgress);
      setJob(r.job);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setProgress(null);
    }
  };

  const shown = job ?? null;
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="message" /> ChatGPT or Claude.ai data export
        </h2>
      </div>
      <ol className="steps">
        <li>
          In ChatGPT, open <strong>Settings › Data controls › Export data</strong>; in Claude.ai, <strong>Settings › Privacy › Export data</strong>. Confirm.
        </li>
        <li>You get an email with a download link (it expires after a day or so). Download the ZIP.</li>
        <li>Choose that ZIP here (or the conversations.json inside it). Nothing else in it is read.</li>
      </ol>
      <div className="row-gap import-actions">
        <Button variant="primary" icon="upload" busy={progress !== null || shown?.state === 'running'} onClick={() => input.current?.click()}>
          Choose the export
        </Button>
        <input ref={input} type="file" accept=".zip,.json" hidden onChange={(e) => (e.target.files?.[0] && void send(e.target.files[0]), (e.target.value = ''))} />
      </div>
      {progress !== null ? (
        <div className="progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${Math.round(progress * 100)}%` }} />
          <em>Uploading {Math.round(progress * 100)}%</em>
        </div>
      ) : null}
      {error ? <p className="err small">{error}</p> : null}
      {shown ? <JobLine job={shown} /> : null}
      <p className="muted small">
        Each conversation becomes one record (source <code>chatgpt-export</code> or <code>claude-export</code>, told apart automatically), waiting in Review; long ones get a digest. Importing the same export again changes nothing, and
        a newer export updates the conversations that changed. Custom instructions and saved memories are left out (import memories from Agents › Import ChatGPT memory).
      </p>
      {(jobs.data?.jobs ?? []).filter((j) => j.id !== shown?.id).length ? (
        <>
          <h3 className="section-label">Earlier imports</h3>
          {(jobs.data?.jobs ?? [])
            .filter((j) => j.id !== shown?.id)
            .map((j) => (
              <JobLine key={j.id} job={j} />
            ))}
        </>
      ) : null}
    </section>
  );
}

function JobLine({ job }: { job: ExportJob }) {
  return (
    <div className="import-job">
      <div className="row-gap">
        <strong className="ellipsis">{job.file}</strong>
        {job.state === 'running' ? <Badge tone="info">importing</Badge> : job.state === 'done' ? <Badge tone="ok">done</Badge> : <Badge tone="err">stopped</Badge>}
        <span className="grow" />
        <span className="muted small">
          <Time value={job.finished_at ?? job.started_at} />
        </span>
      </div>
      <p className="small">
        {plural(job.conversations, 'conversation')} read: {job.created} added, {job.updated} updated, {job.unchanged} unchanged
        {job.skipped ? `, ${job.skipped} empty or not collected` : ''}
        {job.failed ? `, ${job.failed} could not be read` : ''}
        {job.redactions ? ` · ${plural(job.redactions, 'credential')} redacted` : ''}
      </p>
      {job.error ? <p className="err small">{job.error}</p> : null}
      {job.state === 'done' && job.created + job.updated > 0 ? (
        <Link to="/library?type=conversation" className="small">
          See them in the Library
        </Link>
      ) : null}
    </div>
  );
}
