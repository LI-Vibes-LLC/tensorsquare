import { useState } from 'react';
import { api, ApiError } from '../api';
import { Button, useToast } from './ui';

interface Preview {
  ok: boolean;
  mode: 'empty' | 'merge';
  manifest: { format_version: number; schema_version: number; exported_at: string; originals: boolean } | null;
  counts: Record<string, number>;
  blocking: string[];
  conflicts: string[];
  not_included: string[];
  restore_note: string;
}

const LABEL: Record<string, string> = {
  records: 'records',
  revisions: 'versions',
  links: 'links',
  commitments_and_decisions: 'commitments and decisions',
  people: 'people and organizations',
  review_events: 'review steps',
  project_aliases: 'project aliases',
  repeatable_jobs: 'repeatable jobs',
  originals: 'originals',
  originals_left_out: 'originals left out (they couldn’t be shown free of credentials)',
  repeatable_jobs_left_out: 'repeatable jobs left out (this bank refused them)',
};

/**
 * Import → A TensorBank package (K, docs/package-format.md): a package exported from a bank, brought into this one
 * empty (a new install) or, add-only, one with records of its own. Previewed first: what it holds, what is left out or changed, what it never
 * carries; then imported on your word.
 */
export function PackageImportCard() {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState(0);
  const [pending, setPending] = useState<{ token: string; preview: Preview } | null>(null);
  const [done, setDone] = useState<Record<string, number> | null>(null);
  const upload = async (f: File) => {
    setBusy('upload');
    setDone(null);
    try {
      setPending(await api.upload<{ token: string; preview: Preview }>('/uploads/package', f, setProgress));
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const run = async () => {
    if (!pending) return;
    setBusy('import');
    try {
      const r = await api.post<{ counts: Record<string, number> }>(`/packages/${pending.token}/import`, {});
      setDone(r.counts);
      setPending(null);
      toast('ok', 'Package imported');
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const p = pending?.preview;
  return (
    <section className="card">
      <div className="card-head">
        <h2>A TensorBank package</h2>
      </div>
      <p className="muted small">
        Bring in a bank exported from TensorBank (Operations › System › Export): its records with their versions, links, decisions, people, review history, originals and repeatable jobs. Into
        a bank that already has records, only what isn&apos;t here is added: nothing here is changed, and nothing you deleted comes back. You see what it holds before anything is imported.
      </p>
      {!pending ? (
        <label className="btn btn-secondary btn-md">
          {busy === 'upload' ? `Uploading… ${Math.round(progress * 100)}%` : 'Choose a package (.zip)'}
          <input type="file" accept=".zip,application/zip" hidden disabled={!!busy} onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
        </label>
      ) : null}
      {p ? (
        <div className="small">
          {p.manifest ? (
            <p className="muted">
              Exported {new Date(p.manifest.exported_at).toLocaleString()} (format {p.manifest.format_version}, schema {p.manifest.schema_version}){p.manifest.originals ? ', with originals' : ', without originals'}.
            </p>
          ) : null}
          <ul className="plain-list">
            {Object.entries(p.counts).map(([k, n]) => (
              <li key={k}>
                {n.toLocaleString()} {LABEL[k] ?? k}
              </li>
            ))}
          </ul>
          {p.blocking.length ? (
            <div className="form-error" role="alert">
              {p.blocking.map((b) => (
                <p key={b}>{b}</p>
              ))}
            </div>
          ) : null}
          {p.conflicts.length ? (
            <>
              <h3 className="section-label">Left out or changed</h3>
              <ul>
                {p.conflicts.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </>
          ) : null}
          <h3 className="section-label">Never in a package</h3>
          <ul>
            {p.not_included.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <p className="muted">{p.restore_note}</p>
          <div className="row-gap">
            <Button variant="primary" busy={busy === 'import'} disabled={!p.ok} onClick={() => void run()}>
              Import it
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                void api.del(`/packages/${pending!.token}`).catch(() => {});
                setPending(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {done ? <p className="small">Imported: {Object.entries(done).map(([k, n]) => `${n.toLocaleString()} ${LABEL[k] ?? k}`).join(', ')}.</p> : null}
    </section>
  );
}
