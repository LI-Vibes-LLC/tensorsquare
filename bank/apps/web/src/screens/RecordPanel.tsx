import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { DeleteDialog, TrashIcon } from '../components/DeleteDialog';
import { CLASS_CHOICES, CLASS_LABEL, classPhrase, dateOnly, FreshnessMeter, freshnessTip, useHalfLives, type DecayClass, type FreshnessInfo, type HalfLives } from '../components/Freshness';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { draftTags, NoteEditor, type NoteDraft } from '../components/NoteEditor';

const sameTags = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
import { Badge, Button, Dialog, Empty, ErrorBox, FixtureBadge, OriginBadge, ReviewBadge, Skeleton, Tabs, Time, useToast } from '../components/ui';
import { bytes, plural, relTime, shortId, showsReview, titleCase } from '../format';
import { useApi } from '../hooks';
import { DependentsPanel, type DependentsData } from '../components/DependentsPanel';
import { Link } from '../router';
import type { EdgeRef, RecordDetail, RecordRow, Revision } from '../types';
import './library-extra.css';

type Tab = 'content' | 'provenance' | 'revisions' | 'links' | 'usedby';

/** The detail as the server now sends it: freshness, any deletion, and the record's own freshness choices. */
type Detail = RecordDetail & {
  record: RecordRow & { decay_class?: DecayClass | null; valid_until?: string | null; device_id?: string | null };
  freshness?: FreshnessInfo;
  deletion?: { status: 'pending' | 'done' | 'failed'; requested_at: string; completed_at: string | null } | null;
};

const REL_LABEL: Record<string, [string, string]> = {
  derived_from: ['Derived from', 'Used to derive'],
  cites: ['Cites', 'Cited by'],
  supersedes: ['Supersedes', 'Superseded by'],
  part_of: ['Part of', 'Contains'],
  related_to: ['Related to', 'Related to'],
  contradicts: ['Contradicts', 'Contradicts'], // either way round: it means the same
  duplicates: ['Duplicates', 'Duplicated by'],
};

export function RecordPanel({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const q = useApi<Detail>(`/records/${encodeURIComponent(id)}`);
  const [tab, setTab] = useState<Tab>('content');
  const [editing, setEditing] = useState(false);
  // The version the edit started from, kept with its draft for the whole edit (a newer one loaded meanwhile, say by a pin,
  // must not lend its version to the older draft: the save would then overwrite it).
  const [editBase, setEditBase] = useState<{ revision: string | null; updated: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editError, setEditError] = useState<string>();
  const [viewRev, setViewRev] = useState<Revision | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Set once this panel deleted the record, so the 404 that follows the purge reads as "Deleted".
  const [deletedHere, setDeletedHere] = useState(false);
  const halfLives = useHalfLives();
  const toast = useToast();

  const titles = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of [...(q.data?.edges.out ?? []), ...(q.data?.edges.in ?? [])]) m.set(e.id, e.title);
    return m;
  }, [q.data]);

  // A deleted record is gone from the API (404) once purged, which usually follows the request within moments.
  if (q.error || q.data?.record.lifecycle_state === 'deleted') {
    const gone = q.data?.record.lifecycle_state === 'deleted' || (q.error?.status === 404 && deletedHere);
    return (
      <aside className="panel" aria-label="Record">
        <PanelBar onClose={onClose} />
        <div className="panel-body">
          {gone ? (
            <Empty icon="shield" title="Deleted">
              Its text, history and original files are gone, and apps and bots no longer see it. Only an empty marker remains, so its source won't add it again. Older copies stay in
              backups until they age out.
            </Empty>
          ) : q.error?.status === 404 ? (
            <Empty icon="file" title="Record not found">
              It may have been deleted, or removed by clearing fixtures.
            </Empty>
          ) : q.error ? (
            <ErrorBox error={q.error} onRetry={q.reload} />
          ) : null}
        </div>
      </aside>
    );
  }
  if (!q.data) {
    return (
      <aside className="panel" aria-label="Record" aria-busy="true">
        <PanelBar onClose={onClose} />
        <div className="panel-body">
          <Skeleton lines={2} height={22} />
          <div className="gap" />
          <Skeleton lines={8} />
        </div>
      </aside>
    );
  }

  const d = q.data;
  const r = d.record;
  const act = async (label: string, fn: () => Promise<Detail>, done: string) => {
    setBusy(label);
    try {
      q.setData(await fn());
      onChanged();
      toast('ok', done);
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  // With the version shown: refused if the record has new text since (it reloads).
  const review = (state: string, done: string) => act(state, () => api.post(`/records/${r.id}/review`, { state, expected_revision_id: r.current_revision_id ?? undefined }), done);
  const save = async (draft: NoteDraft) => {
    setBusy('save');
    setEditError(undefined);
    try {
      q.setData(
        await api.patch<Detail>(`/records/${r.id}`, {
          // Refused (409) if the record changed since the edit started, e.g. a collector update.
          expected_revision_id: editBase?.revision ?? r.current_revision_id,
          expected_updated_at: editBase?.updated ?? r.updated_at,
          title: draft.title,
          body_md: draft.body_md,
          project: draft.project.trim() || null,
          type: draft.type.trim() || r.type,
          // Tags only when changed: a record with more than the editor's limit (a merge, an older one) stays editable.
          ...(sameTags(draftTags(draft.tags), d.tags.map((t) => t.tag)) ? {} : { tags: draftTags(draft.tags) }),
          note: draft.note.trim() || null,
        }),
      );
      setEditing(false);
      onChanged();
      toast('ok', 'Saved as a new revision');
      // What is built on it is out of date now: offered for a refresh (I).
      void api
        .get<DependentsData>(`/records/${r.id}/dependents`)
        .then((dep) => {
          const n = dep.dependents.filter((x) => x.refresh !== 'none').length;
          if (!n) return;
          setTab('usedby');
          toast('info', `${plural(n, 'record')} built on this can be refreshed: pick them under Used by.`);
        })
        .catch(() => {});
    } catch (e) {
      setEditError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy('delete');
    try {
      await api.post(`/records/${r.id}/delete`, {});
      setDeletedHere(true);
      setConfirmDelete(false);
      setEditing(false);
      toast('ok', 'Deleting: it is hidden from search, apps and bots now');
      q.reload();
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const held = d.revisions.filter((v) => !v.applied).length;
  const isDerived = r.kind === 'derived';
  const aiWritten = r.origin_kind === 'ai' || r.origin_kind === 'agent';
  const reviewable = showsReview(r);
  // Once deleting starts, nothing about the record can change: it only waits for the purge.
  const deleting = r.lifecycle_state === 'deletion_pending' || d.deletion?.status === 'pending' || d.deletion?.status === 'failed';

  return (
    <aside className={deleting ? 'panel deleting' : 'panel'} aria-label={`Record: ${r.title}`}>
      <PanelBar onClose={onClose} id={r.id} />
      <div className="panel-body">
        <div className="rec-badges">
          <Badge tone={isDerived || aiWritten ? 'violet' : 'neutral'} icon={isDerived || aiWritten ? 'sparkles' : 'file'}>
            {isDerived ? 'derived' : aiWritten ? 'saved memory' : 'source'} · {r.type}
          </Badge>
          {reviewable ? <ReviewBadge state={r.review_state} /> : null}
          {deleting ? (
            <Badge tone="err" icon="clock">
              being deleted
            </Badge>
          ) : r.lifecycle_state !== 'active' ? (
            <Badge tone="neutral" icon="archive">
              {r.lifecycle_state}
            </Badge>
          ) : null}
          {r.stale ? <Badge tone="warn" icon="clock" title="A source changed after this was written">stale</Badge> : null}
          {r.pinned ? <Badge tone="accent" icon="pin">pinned</Badge> : null}
          {r.owner_override ? <Badge tone="accent" icon="edit" title="You edited this record; source updates will not overwrite it">edited</Badge> : null}
          {r.is_fixture ? <FixtureBadge /> : null}
        </div>
        <h1 className="rec-title">{r.title}</h1>
        <div className="rec-meta">
          {r.project ? (
            <Link to={`/library?project=${encodeURIComponent(r.project)}`} className="meta-link">
              <Icon name="projects" size={13} />
              {r.project}
            </Link>
          ) : null}
          <span>
            <Icon name="database" size={13} /> {r.source}
          </span>
          <span title="Original time (from the source)">
            <Icon name="clock" size={13} /> {r.source_created_at ? <Time value={r.source_created_at} /> : <span className="muted">original date unknown</span>}
          </span>
          <span>{plural(r.revision_count, 'revision')}</span>
          {d.freshness && !deleting ? (
            <button type="button" className="meta-fresh" title={freshnessTip(d.freshness, halfLives, r.valid_until)} onClick={() => setTab('provenance')}>
              <FreshnessMeter f={d.freshness} />
              {d.freshness.expired ? 'expired' : d.freshness.uncertain ? 'freshness unknown' : `${Math.round(d.freshness.value * 100)}% fresh`}
            </button>
          ) : null}
        </div>

        {deleting ? (
          <div className="callout tone-err deleting-callout" role="status">
            <TrashIcon size={16} />
            <div className="callout-body">
              <div className="callout-title">Being deleted</div>
              <div>
                It's already hidden from search, apps and bots, along with anything built on it. Its text, history and original files are being removed
                {d.deletion?.requested_at ? <> (asked <Time value={d.deletion.requested_at} />)</> : null}.
              </div>
              {d.deletion?.status === 'failed' ? <div className="small">The last attempt didn't finish. It's retried automatically.</div> : null}
            </div>
            <Button size="sm" variant="ghost" icon="refresh" onClick={q.reload} busy={q.loading}>
              Check
            </Button>
          </div>
        ) : null}

        {editing || deleting ? null : (
          <div className="rec-actions">
            {!aiWritten && reviewable ? (
              <Button size="sm" icon="refresh" busy={busy === 'unreviewed'} onClick={() => review('unreviewed', 'Review cleared')}>
                Clear {r.review_state}
              </Button>
            ) : null}
            {aiWritten ? (
              <>
                <Button size="sm" variant={r.review_state === 'confirmed' ? 'secondary' : 'primary'} icon="check" busy={busy === 'confirmed'} disabled={r.review_state === 'confirmed'} onClick={() => review('confirmed', 'Confirmed')}>
                  Confirm
                </Button>
                <Button size="sm" icon="alert" busy={busy === 'disputed'} disabled={r.review_state === 'disputed'} onClick={() => review('disputed', 'Marked as disputed')}>
                  Dispute
                </Button>
                <Button size="sm" icon="x" busy={busy === 'rejected'} disabled={r.review_state === 'rejected'} onClick={() => review('rejected', 'Rejected')}>
                  Reject
                </Button>
              </>
            ) : null}
            <span className="grow" />
            <Button
                size="sm"
                variant="ghost"
                icon="edit"
                disabled={busy !== null}
                onClick={() => {
                  setEditBase({ revision: r.current_revision_id, updated: r.updated_at });
                  setEditing(true);
                }}
              >
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="pin"
              busy={busy === 'pin'}
              aria-pressed={!!r.pinned}
              onClick={() => act('pin', () => api.post(`/records/${r.id}/pin`, { pinned: !r.pinned }), r.pinned ? 'Unpinned' : 'Pinned')}
            >
              {r.pinned ? 'Unpin' : 'Pin'}
            </Button>
            {r.lifecycle_state === 'active' || r.lifecycle_state === 'archived' ? (
              <Button
                size="sm"
                variant="ghost"
                icon="archive"
                busy={busy === 'archive'}
                onClick={() =>
                  act('archive', () => api.post(`/records/${r.id}/lifecycle`, { state: r.lifecycle_state === 'archived' ? 'active' : 'archived' }), r.lifecycle_state === 'archived' ? 'Restored' : 'Archived')
                }
              >
                {r.lifecycle_state === 'archived' ? 'Restore' : 'Archive'}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" className="btn-destructive" title="Delete for good" onClick={() => setConfirmDelete(true)}>
              <TrashIcon size={14} />
              Delete
            </Button>
          </div>
        )}

        {held ? (
          <div className="callout tone-info">
            <Icon name="info" />
            <div className="callout-body">
              The source sent {plural(held, 'newer version')} after you edited this record. Your edit was kept. Compare them under Revisions.
            </div>
          </div>
        ) : null}
        {r.stale ? (
          <div className="callout tone-warn">
            <Icon name="clock" />
            <div className="callout-body">A record this was derived from has changed since it was written. Re-check it against the sources under Links.</div>
          </div>
        ) : null}

        {editing ? (
          <NoteEditor
            initial={{ title: r.title, body_md: r.body_md, project: r.project ?? '', type: r.type, tags: d.tags.map((t) => t.tag).join(', '), note: '' }}
            submitLabel="Save revision"
            showNote
            busy={busy === 'save'}
            error={editError}
            onCancel={() => {
              setEditing(false);
              setEditError(undefined);
            }}
            onSubmit={save}
          />
        ) : (
          <>
            <Tabs
              label="Record sections"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'content', label: 'Content' },
                { id: 'provenance', label: 'Provenance' },
                { id: 'revisions', label: 'Revisions', count: d.revisions.length },
                { id: 'links', label: 'Links', count: d.edges.out.length + d.edges.in.length },
                { id: 'usedby', label: 'Used by' },
              ]}
            />
            <div className="tab-panel" role="tabpanel">
              {tab === 'content' ? (
                <>
                  {d.tags.length ? (
                    <div className="tag-row">
                      {d.tags.map((t) => (
                        <Link key={t.tag} to={`/library?tag=${encodeURIComponent(t.tag)}`} className="tag" title={`Tag from ${t.origin}`}>
                          #{t.tag}
                        </Link>
                      ))}
                    </div>
                  ) : null}
                  {r.body_md.trim() ? <Markdown text={r.body_md} titles={titles} /> : <p className="muted">This record has no text.</p>}
                </>
              ) : null}
              {tab === 'provenance' ? (
                <>
                  <FreshnessSection
                    d={d}
                    halfLives={halfLives}
                    readOnly={deleting}
                    onSaved={() => {
                      q.reload();
                      onChanged();
                    }}
                  />
                  <Provenance d={d} />
                </>
              ) : null}
              {tab === 'revisions' ? <Revisions revisions={d.revisions} onView={setViewRev} /> : null}
              {tab === 'links' ? <Links d={d} /> : null}
              {tab === 'usedby' ? <DependentsPanel recordId={r.id} /> : null}
            </div>
          </>
        )}
      </div>
      <RevisionDialog recordId={r.id} rev={viewRev} onClose={() => setViewRev(null)} />
      <DeleteDialog
        open={confirmDelete}
        count={1}
        title={r.title}
        recordId={r.id}
        canArchive={r.lifecycle_state === 'active'}
        busy={busy === 'delete' || busy === 'archive'}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => void remove()}
        onArchive={() => {
          setConfirmDelete(false);
          void act('archive', () => api.post(`/records/${r.id}/lifecycle`, { state: 'archived' }), 'Archived');
        }}
      />
    </aside>
  );
}

/** How current the record is, how fast it fades (the owner's choice, else its source's), and until when it holds. */
function FreshnessSection({ d, halfLives, readOnly, onSaved }: { d: Detail; halfLives: HalfLives; readOnly: boolean; onSaved: () => void }) {
  const r = d.record;
  const f = d.freshness;
  const cls = r.decay_class ?? null;
  const until = r.valid_until ?? null;
  const [draft, setDraft] = useState(until ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  useEffect(() => setDraft(until ?? ''), [until]);

  // Only the field changed is sent, and one change at a time (every control waits).
  const save = async (label: string, next: { decay_class?: DecayClass | null; valid_until?: string | null }, done: string) => {
    if (busy) return;
    setBusy(label);
    try {
      await api.post(`/records/${r.id}/freshness`, next);
      toast('ok', done);
      onSaved();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // The information's own time: its last change at the source (or creation), or a later check.
  const own = r.source_modified_at ?? r.source_created_at;
  const ref =
    r.verified_at && (!own || r.verified_at > own)
      ? { at: r.verified_at, what: 'when it was last verified' }
      : own
        ? { at: own, what: r.source_modified_at ? 'its last change at the source' : 'its original date' }
        : null;
  const explain = !f
    ? null
    : f.expired
      ? `Past its valid-until date${until ? ` (${dateOnly(until)})` : ''}. It's still found, but ranked as out of date.`
      : f.class === 'durable'
        ? "Settled knowledge: it doesn't fade with age."
        : f.uncertain
          ? "Its source gave no date, so how current it is can't be told. It ranks in the middle."
          : `Counted from ${ref?.what ?? 'its date'}${ref ? ` (${relTime(ref.at)})` : ''}; it ${classPhrase(f.class, halfLives)}.`;
  const draftValid = draft === '' || /^\d{4}-\d{2}-\d{2}$/.test(draft);

  return (
    <section className="fresh-section">
      <h3>Freshness</h3>
      {f ? (
        <div className="fresh-summary">
          <FreshnessMeter f={f} wide title={freshnessTip(f, halfLives, until)} />
          <div className="grow">
            <div className="fresh-value">
              {f.expired ? 'Expired' : f.uncertain ? 'Date unknown' : `${Math.round(f.value * 100)}% fresh`}
              <span className="muted"> · {CLASS_LABEL[f.class]}</span>
            </div>
            <div className="muted small">{explain}</div>
          </div>
        </div>
      ) : null}
      {/* A record being deleted can't change; only how current it was is shown. */}
      {readOnly ? null : (
        <>
          <div className="fresh-field">
            <div className="fresh-label">How fast it fades</div>
            <div className="seg fresh-seg" role="radiogroup" aria-label="How fast it fades">
              {CLASS_CHOICES.map((c) => {
                const on = cls === c.value;
                return (
                  <button
                    key={c.value ?? 'default'}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className={on ? 'on' : undefined}
                    disabled={busy !== null}
                    onClick={() => !on && void save('class', { decay_class: c.value }, c.value ? `Set to ${c.label.toLowerCase()}` : 'Back to the default for its source')}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
            <p className="fresh-hint">
              {cls === null && f ? `By default this record counts as ${CLASS_LABEL[f.class].toLowerCase()}, from its source and kind. ` : null}
              Fades fast halves every {halfLives.transient} days, ordinary every {halfLives.ordinary}.
            </p>
          </div>
          <div className="fresh-field">
            <div className="fresh-label">Valid until</div>
            <form
              className="fresh-until"
              onSubmit={(e) => {
                e.preventDefault();
                if (draftValid && draft !== (until ?? '')) void save('until', { valid_until: draft || null }, draft ? `Valid until ${dateOnly(draft)}` : 'End date cleared');
              }}
            >
              <input type="date" value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy !== null} aria-label="Valid until" />
              {draft !== (until ?? '') ? (
                <Button type="submit" size="sm" variant="primary" busy={busy === 'until'} disabled={!draftValid || busy !== null}>
                  Save
                </Button>
              ) : null}
              {until ? (
                <Button size="sm" variant="ghost" icon="x" busy={busy === 'clear'} disabled={busy !== null} onClick={() => void save('clear', { valid_until: null }, 'End date cleared')}>
                  Clear
                </Button>
              ) : null}
            </form>
            <p className="fresh-hint">{until ? 'After this date it counts as expired: still found, but ranked as out of date.' : 'Optional. Set it for things that stop being true, like a price or a schedule.'}</p>
          </div>
        </>
      )}
    </section>
  );
}

function PanelBar({ onClose, id }: { onClose: () => void; id?: string }) {
  const toast = useToast();
  return (
    <div className="panel-bar">
      {id ? (
        <button
          type="button"
          className="id-chip"
          title="Copy record ID"
          onClick={() => {
            void navigator.clipboard?.writeText(id).then(() => toast('info', 'Record ID copied'));
          }}
        >
          {id}
        </button>
      ) : (
        <span />
      )}
      <button type="button" className="icon-btn" onClick={onClose} aria-label="Close record (Esc)" title="Close (Esc)">
        <Icon name="x" />
      </button>
    </div>
  );
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="kv">
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Provenance({ d }: { d: RecordDetail }) {
  const r = d.record;
  const toast = useToast();
  return (
    <div className="prov">
      <section>
        <h3>Origin</h3>
        <dl>
          <Row k="Origin">
            <OriginBadge origin={r.origin_kind} />
            {d.origin_principal ? (
              <Link to="/connections" className="meta-link">
                {d.origin_principal.name}
              </Link>
            ) : null}
          </Row>
          <Row k="Source">{r.source}</Row>
          <Row k="Source item">{r.source_ref ? <code>{r.source_ref}</code> : <span className="muted">—</span>}</Row>
          <Row k="Processing">{r.processing_state}</Row>
        </dl>
      </section>
      {d.enrichment ? (
        <section>
          <h3>AI processing</h3>
          <dl>
            <Row k="Task">{d.enrichment.task}</Row>
            <Row k="Playbook">
              v{d.enrichment.playbook_version} <code title={d.enrichment.playbook_sha256}>{d.enrichment.playbook_sha256.slice(0, 12)}</code>
            </Row>
            <Row k="Model (reported)">{d.enrichment.model_reported}</Row>
            <Row k="Connection">{d.enrichment.principal_name}</Row>
            <Row k="Work item">
              <Link to="/operations?tab=queue" className="meta-link">
                {shortId(d.enrichment.work_item_id)}
              </Link>
            </Row>
            <Row k="Written">
              <Time value={d.enrichment.created_at} abs />
            </Row>
          </dl>
        </section>
      ) : null}
      <section>
        <h3>Timeline</h3>
        <dl>
          <Row k="Original time">{r.source_created_at ? <Time value={r.source_created_at} abs /> : <span className="muted">unknown (not replaced with the import time)</span>}</Row>
          <Row k="Source modified">
            <Time value={r.source_modified_at} abs />
          </Row>
          <Row k="Last observed">
            <Time value={r.observed_at} abs />
          </Row>
          <Row k="Ingested">
            <Time value={r.created_at} abs />
          </Row>
          <Row k="Indexed">
            {d.index ? (
              <>
                <Time value={d.index.indexed_at} abs /> {d.index.current ? <Badge tone="ok">current</Badge> : <Badge tone="warn">behind</Badge>}
              </>
            ) : (
              <span className="muted">not indexed</span>
            )}
          </Row>
          <Row k="Verified">{r.verified_at ? <Time value={r.verified_at} abs /> : <span className="muted">never</span>}</Row>
        </dl>
      </section>
      <ReadBy id={r.id} />
      <section>
        <h3>Layers</h3>
        <dl>
          <Row k="1 · Original">
            {d.artifact ? (
              <>
                <span>
                  {d.artifact.filename ?? 'original'} · {d.artifact.mime} · {bytes(d.artifact.size)}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="download"
                  onClick={() => {
                    void api.download(`/records/${r.id}/original`, d.artifact?.filename ?? `${r.id}.bin`).catch((e: unknown) => toast('err', e instanceof Error ? e.message : String(e)));
                  }}
                >
                  Download
                </Button>
              </>
            ) : (
              <span className="muted">none stored (text-only source)</span>
            )}
          </Row>
          <Row k="2 · Canonical">
            Markdown · {r.body_md.length.toLocaleString()} chars · <code title={r.body_sha256}>{r.body_sha256.slice(0, 12)}</code>
          </Row>
          <Row k="3 · Index copy">{d.index ? 'plain text, weighted title / headings / tags / body' : 'missing'}</Row>
        </dl>
      </section>
      {d.work_items.length ? (
        <section>
          <h3>Work items</h3>
          <ul className="plain-list">
            {d.work_items.map((w) => (
              <li key={w.id}>
                <code>{shortId(w.id)}</code> {w.task} · {w.status}
                {w.result_record_id === r.id ? ' · produced this record' : ''}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function Revisions({ revisions, onView }: { revisions: Revision[]; onView: (r: Revision) => void }) {
  return (
    <ol className="timeline">
      {revisions.map((v) => (
        <li key={v.id} className={v.current ? 'current' : v.applied ? '' : 'held'}>
          <div className="tl-dot" />
          <div className="tl-body">
            <div className="tl-head">
              <strong>#{v.seq}</strong>
              <OriginBadge origin={v.origin_kind} />
              <span className="muted">{v.actor_name}</span>
              {v.current ? <Badge tone="ok">current</Badge> : null}
              {!v.applied ? <Badge tone="info">held</Badge> : null}
              <span className="grow" />
              <Time value={v.created_at} />
            </div>
            {v.note ? <div className="tl-note">{v.note}</div> : null}
            <div className="tl-foot">
              {v.title} · {v.chars.toLocaleString()} chars · <code>{v.body_sha256.slice(0, 10)}</code>
              <Button size="sm" variant="ghost" icon="eye" onClick={() => onView(v)}>
                View
              </Button>
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

function RevisionDialog({ recordId, rev, onClose }: { recordId: string; rev: Revision | null; onClose: () => void }) {
  const q = useApi<{ body_md: string; title: string }>(rev ? `/records/${recordId}/revisions/${rev.id}` : null);
  return (
    <Dialog open={rev !== null} onClose={onClose} title={rev ? `Revision #${rev.seq} · ${titleCase(rev.origin_kind)}` : 'Revision'} wide>
      {q.error ? <ErrorBox error={q.error} /> : q.data && !q.loading ? (
        <>
          <h3 className="rev-title">{q.data.title}</h3>
          <Markdown text={q.data.body_md} />
        </>
      ) : (
        <Skeleton lines={6} />
      )}
    </Dialog>
  );
}

function Links({ d }: { d: RecordDetail }) {
  const groups: { label: string; items: EdgeRef[] }[] = [];
  const add = (dir: 0 | 1, edges: EdgeRef[]) => {
    const by = new Map<string, EdgeRef[]>();
    for (const e of edges) by.set(e.rel, [...(by.get(e.rel) ?? []), e]);
    for (const [rel, items] of by) groups.push({ label: REL_LABEL[rel]?.[dir] ?? `${rel}${dir ? ' (incoming)' : ''}`, items });
  };
  add(0, d.edges.out);
  add(1, d.edges.in);
  if (!groups.length) return <Empty icon="link" title="No links yet">Summaries, citations and supersessions show up here.</Empty>;
  return (
    <div className="links">
      {groups.map((g) => (
        <section key={g.label}>
          <h3>
            {g.label} <span className="muted">{g.items.length}</span>
          </h3>
          <ul className="link-list">
            {g.items.map((e) => (
              <li key={e.id + e.rel}>
                <Link to={`/library?r=${encodeURIComponent(e.id)}`} className="link-item">
                  <Icon name={e.kind === 'derived' ? 'sparkles' : 'file'} size={14} />
                  <span className="grow ellipsis">{e.title}</span>
                  <span className="muted small">{e.type}</span>
                  {e.lifecycle_state !== 'active' ? <Badge tone="neutral">{e.lifecycle_state}</Badge> : null}
                  <LinkBy e={e} />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

const LINK_BY: Record<string, { tone: 'accent' | 'neutral' | 'violet' | 'info'; label: string; says: string }> = {
  owner: { tone: 'accent', label: 'you', says: 'Confirmed by you.' },
  system: { tone: 'neutral', label: 'TensorBank', says: 'Recorded by TensorBank (confirmed).' },
  source: { tone: 'neutral', label: 'in text', says: "Stated in the record's text." },
  ai: { tone: 'violet', label: 'AI', says: 'Inferred by AI, not confirmed.' },
  agent: { tone: 'info', label: 'bot', says: 'Inferred by a bot or app, not confirmed.' },
};

/** Who asserted a link, how sure they were and why (on hover). */
function LinkBy({ e }: { e: EdgeRef }) {
  const by = LINK_BY[e.origin] ?? { tone: 'neutral' as const, label: e.origin, says: `Asserted by ${e.origin}.` };
  const title = [
    by.says,
    e.principal_name && e.origin !== 'source' && e.origin !== 'system' ? `Stated or proposed by ${e.principal_name}.` : null,
    e.confidence !== null ? `How sure: ${Math.round(e.confidence * 100)}%.` : null,
    e.evidence ? `Why: ${e.evidence}` : null,
    e.resolved_at ? 'Settled: both stand.' : null,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Badge tone={by.tone} title={title}>
      {e.origin === 'agent' && e.principal_name ? e.principal_name : by.label}
    </Badge>
  );
}

/** Which apps and bots read this record (from the audit log), and when last. */
function ReadBy({ id }: { id: string }) {
  const q = useApi<{ readers: { id: string; name: string; kind: string; reads: number; last_at: string }[] }>(`/records/${encodeURIComponent(id)}/readers`);
  return (
    <section>
      <h3>Read by</h3>
      {q.data && q.data.readers.length === 0 ? <p className="muted small">No app or bot has read it.</p> : null}
      <dl>
        {q.data?.readers.map((r) => (
          <Row key={r.id} k={r.name}>
            {r.reads === 1 ? 'once' : `${r.reads} times`}, last <Time value={r.last_at} />
          </Row>
        ))}
      </dl>
      <Link to="/access" className="meta-link small">
        Access report
      </Link>
    </section>
  );
}
