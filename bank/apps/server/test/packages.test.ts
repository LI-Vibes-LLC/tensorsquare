import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, onTestFinished } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { writeExport, ZipWriter } from '../src/exporter.js';
import { COMMIT_TASK, PRIOR_READINGS_LIVE, scheduleCommitments } from '../src/commitments.js';
import { createJob, updateJob } from '../src/jobs.js';
import { cleanRecord } from '../src/package-format.js';
import { importPackage, previewPackage } from '../src/packages.js';
import { addEdge, getRecord, ingestSourceItem, insertRecord, ownerEditRecord, setReviewState } from '../src/records.js';
import { openZipBuffer } from '../src/uploads/zip.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

/** A temporary folder, removed when the test finishes (CQ401-3). */
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deps() {
  const d = makeDeps();
  d.config.artifactsDir = tempDir('tb-pkg-');
  return d;
}

async function zipOf(write: (z: ZipWriter) => Promise<void>): Promise<string> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const z = new ZipWriter(out);
  await write(z);
  await z.finish();
  out.end();
  const file = path.join(tempDir('tb-pkgfile-'), 'package.zip');
  fs.writeFileSync(file, Buffer.concat(chunks));
  return file;
}

async function packageOf(d: ReturnType<typeof deps>): Promise<string> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  await writeExport(d.db, d.config, out, { originals: true });
  out.end();
  const file = path.join(tempDir('tb-pkgfile-'), 'package.zip');
  fs.writeFileSync(file, Buffer.concat(chunks));
  return file;
}

/** Every entry of a package as text. */
async function entries(file: string): Promise<Map<string, string>> {
  const zip = await openZipBuffer(fs.readFileSync(file));
  const out = new Map<string, string>();
  for (const e of zip.entries) out.set(e.name, (await zip.read(e, 64 << 20)).toString('utf8'));
  await zip.close();
  return out;
}

/** A package made from another, some entries changed (as a hand-made or damaged one would be). */
async function rewritten(file: string, change: Record<string, (text: string) => string>): Promise<string> {
  const all = await entries(file);
  return zipOf(async (z) => {
    for (const [name, text] of all) await z.add(name, change[name] ? change[name](text) : text);
  });
}

const lines = (text: string) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const asLines = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

describe('packages (K)', () => {
  it('a bank’s package imports into an empty bank with ids, links, decisions, review history, originals and jobs', async () => {
    const a = deps();
    const art = storeArtifact(a.db, a.config.artifactsDir, Buffer.from('The launch plan, as written.'), { mime: 'text/plain' });
    const plan = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Launch plan', project: 'Launch', source: 'manual', bodyMd: 'The launch is in March.', originKind: 'owner', reviewState: 'unreviewed', tags: ['plan'], originalSha256: art.sha256 });
    ownerEditRecord(a.db, plan, { bodyMd: `The launch is in April. See also the brief.` });
    setReviewState(a.db, plan, 'confirmed');
    const brief = insertRecord(a.db, { kind: 'derived', type: 'brief', title: 'Launch brief', project: 'Launch', source: 'tensorbank', bodyMd: `Built on [${plan}].`, originKind: 'ai', reviewState: 'unreviewed' });
    addEdge(a.db, brief, plan, 'derived_from', { origin: 'system' });
    a.db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_1', 'decision', 'Launch in April', 'The launch is in April', ?, ?, 'open', 1, ?, ?, ?)").run(
      plan,
      brief,
      'f'.repeat(64),
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const job = createJob(a.db, { name: 'Launch check', definition: { kind: 'ask', question: 'What changed in the launch?', project: 'Launch', parameters: [], connections: [] } });
    updateJob(a.db, job, { definition: { question: 'What changed in the launch plan?' } });
    // A summary gone out of date stays so (QC400-11).
    a.db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(brief);
    const file = await packageOf(a);

    const b = deps();
    const preview = await previewPackage(b.db, file);
    expect(preview).toMatchObject({ ok: true, blocking: [], counts: { records: 2, links: 1, commitments_and_decisions: 1, repeatable_jobs: 1, originals: 1 } });
    expect(preview.not_included.join(' ')).toMatch(/Connections/);
    expect(preview.restore_note).toMatch(/restore a backup/);
    const counts = await importPackage(b.db, b.config, file);
    expect(counts).toMatchObject({ records: 2, originals: 1, repeatable_jobs: 1, repeatable_jobs_left_out: 0 });
    expect(getRecord(b.db, plan)).toMatchObject({ title: 'Launch plan', body_md: 'The launch is in April. See also the brief.', review_state: 'confirmed', original_sha256: art.sha256, owner_override: 1 });
    expect(getRecord(b.db, plan)!.revision_count).toBe(2);
    expect(getRecord(b.db, brief)!.stale).toBe(1);
    expect(b.db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'derived_from'").get(brief, plan)).toBeTruthy();
    // Its identity across readings and the reading it came from, as they were (QC400-9/10).
    expect(b.db.prepare("SELECT kind, owner_set, fingerprint, result_record_id FROM commitments WHERE id = 'cmt_1'").get()).toEqual({ kind: 'decision', owner_set: 1, fingerprint: 'f'.repeat(64), result_record_id: brief });
    expect((b.db.prepare('SELECT COUNT(*) AS n FROM review_events WHERE record_id = ?').get(plan) as { n: number }).n).toBeGreaterThan(0);
    expect(b.db.prepare('SELECT mime FROM artifacts WHERE sha256 = ?').get(art.sha256)).toEqual({ mime: 'text/plain' });
    const j = b.db.prepare('SELECT version, grant_runs_left, definition FROM jobs').get() as { version: number; grant_runs_left: number | null; definition: string };
    expect(j).toMatchObject({ version: 2, grant_runs_left: null });
    expect(JSON.parse(j.definition).question).toBe('What changed in the launch plan?');
  });

  it('an owner-edited source keeps its text when its collector sends a new version after the import (QC400-8)', async () => {
    const a = deps();
    const id = ingestSourceItem(a.db, { source: 'files', sourceRef: 'f1', type: 'note', title: 'Hangar notes', bodyMd: 'The hangar is in Ohio.' }).recordId;
    ownerEditRecord(a.db, id, { bodyMd: 'The hangar is in Iowa (my correction).' });
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    const out = ingestSourceItem(b.db, { source: 'files', sourceRef: 'f1', type: 'note', title: 'Hangar notes', bodyMd: 'The hangar is in Ohio, Hangar 2.' });
    expect(out).toMatchObject({ status: 'held', recordId: id });
    expect(getRecord(b.db, id)!.body_md).toBe('The hangar is in Iowa (my correction).');
  });

  it('what held a record from bots or apps there holds it here (QC400-6)', async () => {
    const a = deps();
    const src = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Private source', source: 'manual', bodyMd: 'Something being deleted.', originKind: 'owner', reviewState: 'confirmed' });
    const sum = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'tensorbank', bodyMd: 'A summary.', originKind: 'ai', reviewState: 'unreviewed' });
    addEdge(a.db, sum, src, 'derived_from', { origin: 'system' });
    a.db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(src);
    const waiting = insertRecord(a.db, { kind: 'derived', type: 'brief', title: 'Brief waiting', project: 'P', source: 'tensorbank', bodyMd: 'New brief.', originKind: 'ai', reviewState: 'unreviewed' });
    a.db.prepare("INSERT INTO brief_proposals (record_id, state, created_at) VALUES (?, 'waiting', ?)").run(waiting, new Date().toISOString());
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    expect(getRecord(b.db, src)).toBeUndefined();
    expect(b.db.prepare('SELECT lineage_blocked FROM records WHERE id = ?').get(sum)).toEqual({ lineage_blocked: 1 });
    expect(b.db.prepare("SELECT origin FROM record_tags WHERE record_id = ? AND tag = 'owner-only'").get(waiting)).toEqual({ origin: 'rule' });
  });

  it('a package never carries a credential: metadata, split across fields, or in an original it can’t show clean (QC400-1/2/3)', async () => {
    const a = deps();
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const r = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Config', source: 'manual', bodyMd: 'Nothing secret.', originKind: 'owner', reviewState: 'confirmed' });
    // As stored before a rule found them (the stored-text sweep not run yet).
    a.db.prepare('UPDATE records SET body_md = ?, source_ref = ? WHERE id = ?').run(`The token is ${key}.`, `ref-${key}`, r);
    a.db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'owner', ?)").run(r, `t-${key}`, new Date().toISOString());
    a.db.prepare("UPDATE revisions SET title = 'DB_PASSWORD =', body_md = '\"Zq8vLm2pXr7tNw4k\"' WHERE record_id = ?").run(r);
    const csv = storeArtifact(a.db, a.config.artifactsDir, Buffer.from('user,password\nann,Zq8vLm2pXr7tNw4k\n'), { mime: 'text/csv' });
    insertRecord(a.db, { kind: 'source', type: 'table', title: 'Accounts', source: 'manual', bodyMd: 'A table.', originKind: 'owner', reviewState: 'confirmed', originalSha256: csv.sha256 });
    const file = await packageOf(a);
    const all = await entries(file);
    for (const [name, text] of all) {
      expect(text, name).not.toContain(key);
      expect(text, name).not.toContain('Zq8vLm2pXr7tNw4k');
    }
    expect(all.get('data/originals-missing.json')).toMatch(/withheld/);
    expect([...all.keys()].some((n) => n.includes(csv.sha256))).toBe(false);
  });

  it('a hand-made package’s credentials and unclean originals are not brought in (QC400-4/5)', async () => {
    const a = deps();
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const clean = Buffer.from('Plain words.');
    const art = storeArtifact(a.db, a.config.artifactsDir, clean, { mime: 'text/plain' });
    const r = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Plain.', originKind: 'owner', reviewState: 'confirmed', originalSha256: art.sha256 });
    a.db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_1', 'person', 'Ann', 'Kind.', 1, ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    const file = await packageOf(a);
    // An original whose bytes hold a credential, named by its own hash; a note holding one.
    const dirty = Buffer.from(`token ${key}`);
    const { createHash } = await import('node:crypto');
    const dirtySha = createHash('sha256').update(dirty).digest('hex');
    const all = await entries(file);
    const hostile = await zipOf(async (z) => {
      for (const [name, text] of all) {
        if (name === 'data/people/entities.jsonl') await z.add(name, asLines(lines(text).map((e) => ({ ...e, note: `The key is ${key}` }))));
        else if (name === 'data/records.jsonl') await z.add(name, asLines(lines(text).map((x) => ({ ...x, original_sha256: dirtySha }))));
        else if (name === 'data/revisions.jsonl') await z.add(name, asLines(lines(text).map((x) => ({ ...x, original_sha256: dirtySha }))));
        else if (name.startsWith('originals/')) await z.add(`originals/${dirtySha}.txt`, dirty);
        else if (name === 'data/originals.jsonl') await z.add(name, asLines([{ sha256: dirtySha, mime: 'text/plain', filename: null, created_at: new Date().toISOString() }]));
        else await z.add(name, text);
      }
    });
    const b = deps();
    const counts = await importPackage(b.db, b.config, hostile);
    expect(counts).toMatchObject({ originals: 0, originals_left_out: 1 });
    expect(getRecord(b.db, r)!.original_sha256).toBeNull();
    expect(b.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 });
    expect((b.db.prepare("SELECT note FROM entities WHERE id = 'ent_1'").get() as { note: string }).note).not.toContain(key);
  });

  it('a damaged package is refused whole: versions with a gap, a link out of range, a job version refused (QC400-12/13/14)', async () => {
    const a = deps();
    const s = insertRecord(a.db, { kind: 'source', type: 'note', title: 'S', source: 'manual', bodyMd: 'Source.', originKind: 'owner', reviewState: 'confirmed' });
    ownerEditRecord(a.db, s, { bodyMd: 'Source, edited.' });
    const d = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'D', source: 'tensorbank', bodyMd: 'Summary.', originKind: 'ai', reviewState: 'unreviewed' });
    addEdge(a.db, d, s, 'derived_from', { origin: 'system' });
    const file = await packageOf(a);
    const gap = await rewritten(file, { 'data/revisions.jsonl': (t) => asLines(lines(t).map((v) => (v.seq === 2 ? { ...v, seq: 3 } : v))) });
    const b = deps();
    expect((await previewPackage(b.db, gap)).blocking.join(' ')).toMatch(/numbered 1, 2, 3/);
    await expect(importPackage(b.db, b.config, gap)).rejects.toThrow(/damaged/);
    const badEdge = await rewritten(file, { 'data/edges.jsonl': (t) => asLines(lines(t).map((e) => ({ ...e, confidence: 2 }))) });
    expect((await previewPackage(b.db, badEdge)).blocking.join(' ')).toMatch(/damaged/);
    expect(b.db.prepare('SELECT COUNT(*) AS n FROM records').get()).toEqual({ n: 0 });

    // A job whose second version is refused leaves no job; one suspended by a removed project stays suspended (QC400-15).
    const jobs = [
      { name: 'Half', kind: 'ask', versions: [{ version: 1, created_at: null, definition: { kind: 'ask', question: 'What is new?', project: null, parameters: [], connections: [], criteria: { deadline_hours: 24 } } }, { version: 2, created_at: null, definition: { kind: 'ask', question: 'x', parameters: [], connections: [] } }] },
      { name: 'Suspended', kind: 'ask', versions: [{ version: 1, created_at: null, definition: { kind: 'ask', question: 'What changed?', project: null, scope_removed: true, parameters: [], connections: [], criteria: { deadline_hours: 24 } } }] },
    ];
    const withJobs = await rewritten(file, { 'data/jobs.json': () => JSON.stringify(jobs) });
    const counts = await importPackage(b.db, b.config, withJobs);
    expect(counts).toMatchObject({ repeatable_jobs: 1, repeatable_jobs_left_out: 1 });
    const left = b.db.prepare('SELECT name, definition FROM jobs').all() as { name: string; definition: string }[];
    expect(left.map((x) => x.name)).toEqual(['Suspended']);
    expect(JSON.parse(left[0]!.definition).scope_removed).toBe(true);
  });

  it('an original keeps its type, and a failed import leaves no original or row behind (QC400-16/17)', async () => {
    const a = deps();
    const jl = storeArtifact(a.db, a.config.artifactsDir, Buffer.from('{"a":1}\n{"a":2}\n'), { mime: 'application/x-ndjson' });
    insertRecord(a.db, { kind: 'source', type: 'conversation', title: 'Log', source: 'manual', bodyMd: 'A log.', originKind: 'owner', reviewState: 'confirmed', originalSha256: jl.sha256 });
    const file = await packageOf(a);
    const b = deps();
    b.db.exec("CREATE TEMP TRIGGER tb_test_fail BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await expect(importPackage(b.db, b.config, file)).rejects.toThrow(/boom/);
    expect(b.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 });
    expect(fs.existsSync(path.join(b.config.artifactsDir, jl.sha256.slice(0, 2), jl.sha256))).toBe(false);
    b.db.exec('DROP TRIGGER tb_test_fail');
    await importPackage(b.db, b.config, file);
    expect(b.db.prepare('SELECT mime FROM artifacts WHERE sha256 = ?').get(jl.sha256)).toEqual({ mime: 'application/x-ndjson' });
  });

  it('into a bank with records of its own: add-only (what is here, deleted here or off here is left; nothing here changes)', async () => {
    const a = deps();
    const shared = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'same-session', type: 'conversation', title: 'Theirs: shared session', bodyMd: 'Their copy of the shared session.' }).recordId;
    const fresh = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Theirs: new note', source: 'manual', bodyMd: 'A note only they have, citing nothing.', originKind: 'owner', reviewState: 'confirmed' });
    const gone = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'deleted-here', type: 'conversation', title: 'Theirs: deleted here', bodyMd: 'Something deleted in the other bank.' }).recordId;
    const offSrc = ingestSourceItem(a.db, { source: 'github', sourceRef: 'o/r#1', type: 'issue', title: 'Theirs: github', bodyMd: 'An issue from a source turned off there.' }).recordId;
    const byId = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Theirs: deleted here by id', source: 'manual', bodyMd: 'A note this bank once had and deleted.', originKind: 'owner', reviewState: 'confirmed' });
    createJob(a.db, { name: 'Launch check', definition: { kind: 'ask', question: 'What changed in the launch?', project: 'Launch', parameters: [], connections: [] } });
    const file = await packageOf(a);

    const b = deps();
    const mine = ingestSourceItem(b.db, { source: 'claude-code', sourceRef: 'same-session', type: 'conversation', title: 'Mine: shared session', bodyMd: 'My own copy of the shared session.' }).recordId;
    const deletedHere = ingestSourceItem(b.db, { source: 'claude-code', sourceRef: 'deleted-here', type: 'conversation', title: 'Mine: deleted', bodyMd: 'I deleted this one.' }).recordId;
    b.db.prepare("UPDATE records SET lifecycle_state = 'deleted', body_md = '' WHERE id = ?").run(deletedHere);
    b.db.prepare("INSERT INTO source_rules (source, mode, updated_at) VALUES ('github', 'off', ?)").run(new Date().toISOString());
    b.db.prepare("INSERT INTO deletions (record_id, requested_at, status) VALUES (?, ?, 'done')").run(byId, new Date().toISOString());
    createJob(b.db, { name: 'launch check', definition: { kind: 'ask', question: 'My own question.', project: 'Launch', parameters: [], connections: [] } });
    const preview = await previewPackage(b.db, file);
    expect(preview).toMatchObject({ ok: true, mode: 'merge' });
    expect(preview.conflicts.join(' ')).toMatch(/only what isn’t here is added/);
    expect(preview.conflicts.join(' ')).toMatch(/deleted here are left out/);
    expect(preview.conflicts.join(' ')).toMatch(/already collected are left/);
    expect(preview.conflicts.join(' ')).toMatch(/source rules wouldn’t take/);
    expect(preview.conflicts.join(' ')).toMatch(/job\(s\) with the name of one here/);
    const counts = await importPackage(b.db, b.config, file);
    expect(counts.records).toBe(1);
    expect(getRecord(b.db, fresh)).toMatchObject({ title: 'Theirs: new note' });
    for (const id of [shared, gone, offSrc, byId]) expect(getRecord(b.db, id)).toBeUndefined();
    expect(b.db.prepare('SELECT COUNT(*) AS n FROM jobs').get()).toEqual({ n: 1 });
    // What was here is as it was.
    expect(getRecord(b.db, mine)).toMatchObject({ title: 'Mine: shared session', body_md: 'My own copy of the shared session.' });
    expect(getRecord(b.db, deletedHere)!.lifecycle_state).toBe('deleted');
    // The same package again adds nothing.
    expect((await previewPackage(b.db, file)).counts.records).toBe(0);
  });

  it('QC410: merging keeps this bank’s rules, never brings back what was deleted, and is bound to its preview', async () => {
    const a = deps();
    const kept = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'k1', type: 'conversation', title: 'Theirs: a session', bodyMd: 'A session only they have, about the harbour.', project: 'Secret' }).recordId;
    const goneRec = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'g1', type: 'conversation', title: 'Theirs: deleted here', bodyMd: 'Deleted in the other bank.' }).recordId;
    const sha = storeArtifact(a.db, a.config.artifactsDir, Buffer.from('the raw text of the deleted one'), { mime: 'text/plain', filename: 'raw.txt' }).sha256;
    a.db.prepare('UPDATE records SET original_sha256 = ? WHERE id = ?').run(sha, goneRec);
    a.db.prepare('UPDATE revisions SET original_sha256 = ? WHERE record_id = ?').run(sha, goneRec);
    a.db.prepare("INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES ('secret', 'Secret', 'Public', ?)").run(new Date().toISOString());
    const file = await packageOf(a);

    const b = deps();
    insertRecord(b.db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'My own note.', originKind: 'owner', reviewState: 'confirmed' });
    b.db.prepare("INSERT INTO deletions (record_id, requested_at, status) VALUES (?, ?, 'done')").run(goneRec, new Date().toISOString());
    // Here, Claude Code sessions arrive owner-only.
    b.db.prepare("INSERT INTO source_rules (source, mode, privacy, updated_at) VALUES ('claude-code', 'collect', 'owner-only', ?)").run(new Date().toISOString());
    // And the owner took owner-only off one of their own records: an import mustn't put it back (QC410-9).
    const mine = insertRecord(b.db, { kind: 'source', type: 'note', title: 'Uses tensorbank_watches', source: 'manual', bodyMd: 'Called tensorbank_watches here.', originKind: 'owner', reviewState: 'confirmed' });
    b.db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag IN ('owner-only', 'uncited-private')").run(mine);
    const preview = await previewPackage(b.db, file);
    expect(preview.conflicts.join(' ')).toMatch(/Project aliases are not brought/);
    // Bound to the preview: a record arriving meanwhile with an id the package has changes the plan (QC410-10).
    await expect(importPackage(b.db, b.config, file, { plan: 'not the plan' })).rejects.toThrow(/changed since the preview/);
    await importPackage(b.db, b.config, file, { plan: preview.plan });
    // Owner-only here by this bank's rule (QC410-3); the deleted record's original never stored (QC410-2); no alias (QC410-4).
    expect((b.db.prepare("SELECT tag FROM record_tags WHERE record_id = ? AND tag = 'owner-only'").get(kept) as { tag: string } | undefined)?.tag).toBe('owner-only');
    expect(b.db.prepare('SELECT 1 FROM artifacts WHERE sha256 = ?').get(sha)).toBeUndefined();
    expect(b.db.prepare("SELECT 1 FROM project_aliases WHERE alias_folded = 'secret'").get()).toBeUndefined();
    expect(b.db.prepare("SELECT 1 FROM record_tags WHERE record_id = ? AND tag = 'owner-only'").get(mine)).toBeUndefined();
  });

  it('QC411-6: a summary built on a record whose text here has changed comes in stale', async () => {
    const a = deps();
    const src = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'The launch is in April.', originKind: 'owner', reviewState: 'confirmed' });
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    ownerEditRecord(b.db, src, { bodyMd: 'The launch is in May.' });
    const sum = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Launch summary', source: 'chatgpt', bodyMd: `The launch is in April [${src}].`, originKind: 'ai' });
    addEdge(a.db, sum, src, 'derived_from', { origin: 'system' });
    const file = await packageOf(a);
    expect((await previewPackage(b.db, file)).conflicts.join(' ')).toMatch(/come in stale/);
    await importPackage(b.db, b.config, file);
    expect(getRecord(b.db, sum)!.stale).toBe(1);
  });

  it('QC412-4: a title-only change here makes what is built on it come in stale', async () => {
    const a = deps();
    const src = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Launch in April', source: 'manual', bodyMd: 'Notes about the launch.', originKind: 'owner', reviewState: 'confirmed' });
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    ownerEditRecord(b.db, src, { title: 'Launch in May' });
    const sum = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Launch summary', source: 'chatgpt', bodyMd: `The launch is in April [${src}].`, originKind: 'ai' });
    addEdge(a.db, sum, src, 'derived_from', { origin: 'system' });
    await importPackage(b.db, b.config, await packageOf(a));
    expect(getRecord(b.db, sum)!.stale).toBe(1);
  });

  it('QC413-2/3: a confirmation withdrawn here, reached through a new conversation, makes a new summary stale', async () => {
    const a = deps();
    const src = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'The plan is settled.', originKind: 'owner', reviewState: 'confirmed' });
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    setReviewState(b.db, src, 'unreviewed');
    const conv = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'c-new', type: 'conversation', title: 'Talk', bodyMd: `We discussed the plan [${src}].` }).recordId;
    const sum = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Talk summary', source: 'chatgpt', bodyMd: `The plan is settled [${conv}].`, originKind: 'ai' });
    addEdge(a.db, sum, conv, 'derived_from', { origin: 'system' });
    await importPackage(b.db, b.config, await packageOf(a));
    expect(getRecord(b.db, sum)!.stale).toBe(1);
    expect(getRecord(b.db, conv)!.stale).toBe(0);
  });

  it('QC414-2/3: an input disputed here, or one this bank moves to another project, makes what rests on it stale', async () => {
    const a = deps();
    const src = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'The plan stands.', originKind: 'owner' });
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    setReviewState(b.db, src, 'disputed');
    const sum = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Plan summary', source: 'chatgpt', bodyMd: `The plan stands [${src}].`, originKind: 'ai' });
    addEdge(a.db, sum, src, 'derived_from', { origin: 'system' });
    // A new source in a project this bank folds into another, and a summary of it.
    const moved = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Old notes', source: 'manual', bodyMd: 'Notes filed under Old.', project: 'Old', originKind: 'owner' });
    const sum2 = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Old summary', source: 'chatgpt', bodyMd: `Notes [${moved}].`, originKind: 'ai' });
    addEdge(a.db, sum2, moved, 'derived_from', { origin: 'system' });
    b.db.prepare("INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES ('old', 'Old', 'New', ?)").run(new Date().toISOString());
    await importPackage(b.db, b.config, await packageOf(a));
    expect(getRecord(b.db, sum)!.stale).toBe(1);
    expect(getRecord(b.db, moved)!.project).toBe('New');
    expect(getRecord(b.db, sum2)!.stale).toBe(1);
  });

  it('QC415-2: a record imported under this bank’s project name keeps following its source', async () => {
    const a = deps();
    const id = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'fol-1', type: 'conversation', title: 'Session', bodyMd: 'A session in Old.', project: 'Old' }).recordId;
    const file = await packageOf(a);
    const b = deps();
    insertRecord(b.db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'My own note.', originKind: 'owner', reviewState: 'confirmed' });
    b.db.prepare("INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES ('old', 'Old', 'Public', ?)").run(new Date().toISOString());
    await importPackage(b.db, b.config, file);
    expect(getRecord(b.db, id)).toMatchObject({ project: 'Public', project_owner_set: 0 });
    // The same source item observed again, unchanged, then moved: it follows, as it would have here.
    ingestSourceItem(b.db, { source: 'claude-code', sourceRef: 'fol-1', type: 'conversation', title: 'Session', bodyMd: 'A session in Old.', project: 'Old' });
    expect(getRecord(b.db, id)).toMatchObject({ project: 'Public', project_owner_set: 0 });
    ingestSourceItem(b.db, { source: 'claude-code', sourceRef: 'fol-1', type: 'conversation', title: 'Session', bodyMd: 'A session in Old, now moved.', project: 'Restricted' });
    expect(getRecord(b.db, id)!.project).toBe('Restricted');
  });

  it('QC413-1: a credential this bank’s rule tags would complete is never brought in', async () => {
    const a = deps();
    const r = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'cr1', type: 'conversation', title: 'Setup', bodyMd: 'The service settings follow.\nDB_PASSWORD =' }).recordId;
    const file = await packageOf(a);
    const b = deps();
    insertRecord(b.db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'My own note.', originKind: 'owner', reviewState: 'confirmed' });
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    b.db.prepare("INSERT INTO source_rules (source, mode, tags, updated_at) VALUES ('claude-code', 'collect', ?, ?)").run(JSON.stringify([`"${secret}"`]), new Date().toISOString());
    await importPackage(b.db, b.config, file);
    expect(getRecord(b.db, r)).toBeUndefined();
  });

  it('QC412-3: a credential split between a record’s text and its labels is never brought in', () => {
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    const r = { id: 'rec_01m6zz0000000000000000000a', kind: 'source', type: 'note', title: 'Settings', body_md: 'The database settings follow.\nDB_PASSWORD =', project: `"${secret}"` } as never;
    const out = cleanRecord({ ...(r as object), tags: [], tag_exclusions: [], lineage_pending: [], reading_tasks: [], source: 'manual', source_ref: null, source_project: null, written_by: null } as never);
    expect('withheld' in out).toBe(true);
  });

  it('QC411-1: a new person whose mentions together hold a credential is left out', async () => {
    const a = deps();
    const chatgpt = createPrincipal(a.db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK);
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    const one = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'm1', type: 'conversation', title: 'One', bodyMd: `## You\nMet Zed Quill, whose DB_PASSWORD = notes.\n\n${'Padding about the call. '.repeat(6)}` }).recordId;
    const two = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'm2', type: 'conversation', title: 'Two', bodyMd: `## You\nZed Quill said "${secret}" twice.\n\n${'Padding about the call. '.repeat(6)}` }).recordId;
    scheduleCommitments(a.db);
    for (let batch = nextWork(a.db, pb, 3).items; batch.length; batch = nextWork(a.db, pb, 3).items) {
      for (const w of batch) {
        const rid = w.records[0]!.record_id;
        const quote = rid === one ? 'Met Zed Quill, whose DB_PASSWORD =' : `Zed Quill said "${secret}"`;
        submitResult(a.db, pb, chatgpt, { work_id: w.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Read', summary_md: `Read. [${rid}]`, items: [], people: [{ kind: 'person', name: 'Zed Quill', quote }] });
      }
    }
    void two;
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    // Whichever way the first bank kept them, the second never shows the two together.
    const ent = b.db.prepare("SELECT id FROM entities WHERE name = 'Zed Quill'").get() as { id: string } | undefined;
    if (ent) expect((b.db.prepare('SELECT COUNT(*) AS n FROM entity_mentions WHERE entity_id = ?').get(ent.id) as { n: number }).n).toBeLessThan(2);
  });

  it('QC410-5: a record whose version id this bank already holds is left out, never renumbered', async () => {
    const a = deps();
    const r = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Theirs', source: 'manual', bodyMd: 'Their note.', originKind: 'owner', reviewState: 'confirmed' });
    const rev = (a.db.prepare('SELECT id FROM revisions WHERE record_id = ?').get(r) as { id: string }).id;
    const file = await packageOf(a);
    const b = deps();
    const mine = insertRecord(b.db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'My note.', originKind: 'owner', reviewState: 'confirmed' });
    b.db.prepare('UPDATE revisions SET id = ? WHERE record_id = ?').run(rev, mine);
    const preview = await previewPackage(b.db, file);
    expect(preview.conflicts.join(' ')).toMatch(/version this bank already holds/);
    expect(preview.counts.records).toBe(0);
  });

  it('merging: links to records already here are kept, and a person this bank knows gets the new mentions', async () => {
    const a = deps();
    const chatgpt = createPrincipal(a.db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK);
    const body = (p: string) => `## You\nMet Ana López from Acme Corp about ${p}.\n\n${'More notes about the renewal. '.repeat(6)}`;
    const old = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'old', type: 'conversation', title: 'Old call', bodyMd: body('the renewal') }).recordId;
    const read = () => {
      scheduleCommitments(a.db);
      for (let batch = nextWork(a.db, pb, 3).items; batch.length; batch = nextWork(a.db, pb, 3).items) {
        for (const w of batch) {
          const rid = w.records[0]!.record_id;
          submitResult(a.db, pb, chatgpt, { work_id: w.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Read', summary_md: `Read. [${rid}]`, items: [], people: [{ kind: 'person', name: 'Ana López', quote: 'Met Ana López from Acme Corp' }] });
        }
      }
    };
    read();
    // The second bank starts as a copy of the first.
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(a));
    const anaHere = (b.db.prepare("SELECT id FROM entities WHERE name = 'Ana López'").get() as { id: string }).id;
    // The first bank moves on: a new call naming Ana, and a note citing the old call.
    const next = ingestSourceItem(a.db, { source: 'claude-code', sourceRef: 'new', type: 'conversation', title: 'New call', bodyMd: body('the contract') }).recordId;
    read();
    const note = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Follow-up', source: 'manual', bodyMd: `Follow up on the old call [${old}].`, originKind: 'owner', reviewState: 'confirmed' });
    addEdge(a.db, note, old, 'relates_to', { origin: 'owner' });
    await importPackage(b.db, b.config, await packageOf(a));
    expect(getRecord(b.db, next)).toBeTruthy();
    expect(b.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE name = 'Ana López'").get()).toEqual({ n: 1 });
    expect(b.db.prepare('SELECT 1 AS x FROM entity_mentions WHERE entity_id = ? AND record_id = ?').get(anaHere, next)).toEqual({ x: 1 });
    expect(b.db.prepare("SELECT rel FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'relates_to'").get(note, old)).toEqual({ rel: 'relates_to' });
  });

  it('round 401: notes with a version’s text, original names and ids never carry a credential through (QC401-1/2/3)', async () => {
    const a = deps();
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const art = storeArtifact(a.db, a.config.artifactsDir, Buffer.from('Plain words.'), { mime: 'text/plain', filename: 'notes.txt' });
    const r = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Config', source: 'manual', bodyMd: 'Nothing secret.', originKind: 'owner', reviewState: 'confirmed', originalSha256: art.sha256 });
    a.db.prepare("UPDATE revisions SET body_md = 'DB_PASSWORD =', note = '\"Zq8vLm2pXr7tNw4k\"' WHERE record_id = ?").run(r);
    const file = await packageOf(a);
    for (const [name, text] of await entries(file)) expect(text, name).not.toContain('Zq8vLm2pXr7tNw4k');
    // By hand: a credential in an original's name, and two commitments with one id that is a credential.
    const named = await rewritten(file, { 'data/originals.jsonl': (t) => asLines(lines(t).map((o) => ({ ...o, filename: `${key}.txt` }))) });
    const b = deps();
    await importPackage(b.db, b.config, named);
    expect(JSON.stringify(b.db.prepare('SELECT filename FROM artifacts').all())).not.toContain(key);
    const dup = await rewritten(file, {
      'data/commitments.jsonl': () =>
        asLines([1, 2].map(() => ({ id: key, kind: 'decision', text: 'x', quote: 'x', source_record_id: r, status: 'open', owner_set: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), cites: [], extracted_known: 0, private: 0, held: 0 }))),
    });
    const c = deps();
    expect(JSON.stringify(await previewPackage(c.db, dup))).not.toContain(key);
  });

  it('round 401: what a record says it rests on, the tags the owner removed and its version times come with it (QC401-4/5/9/10)', async () => {
    const a = deps();
    const hidden = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Hidden', source: 'manual', bodyMd: 'Owner only.', originKind: 'owner', reviewState: 'confirmed', tags: ['owner-only'] });
    const quoting = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Quoting', source: 'manual', bodyMd: `As [${hidden}] says.`, originKind: 'owner', reviewState: 'confirmed' });
    const shared = ingestSourceItem(a.db, { source: 'files', sourceRef: 'f9', type: 'note', title: 'Shared', bodyMd: 'Shared text.', tags: ['team'] }).recordId;
    a.db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'team'").run(shared);
    a.db.prepare("INSERT INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, 'team', ?)").run(shared, new Date().toISOString());
    const file = await packageOf(a);
    const handMade = await rewritten(file, {
      // No link from the quoting record (a package made by hand), an offset time, and text its versions don't end at.
      'data/edges.jsonl': (t) => asLines(lines(t).filter((e) => e.src_id !== quoting)),
      'data/records.jsonl': (t) => asLines(lines(t).map((x) => (x.id === shared ? { ...x, source_modified_at: '2026-11-03T10:00:00-05:00', body_md: 'Shown text.' } : x))),
    });
    const b = deps();
    await importPackage(b.db, b.config, handMade);
    expect(b.db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(quoting, hidden)).toBeTruthy();
    const s = getRecord(b.db, shared)!;
    expect(s.source_modified_at).toBe('2026-11-03T15:00:00.000000000Z');
    expect(s.revision_count).toBe(2);
    expect(b.db.prepare('SELECT body_md FROM revisions WHERE id = ?').get(s.current_revision_id)).toEqual({ body_md: 'Shown text.' });
    ingestSourceItem(b.db, { source: 'files', sourceRef: 'f9', type: 'note', title: 'Shared', bodyMd: 'Shared text, later.', tags: ['team'] });
    expect(b.db.prepare("SELECT 1 FROM record_tags WHERE record_id = ? AND tag = 'team'").get(shared)).toBeUndefined();
  });

  it('round 401: an earlier reading stays known as one, every name a record used comes, and many holds fit (QC401-8/11/12)', async () => {
    const a = deps();
    const now = new Date().toISOString();
    const src = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Meeting', source: 'manual', bodyMd: 'We agreed.', originKind: 'owner', reviewState: 'confirmed' });
    const r1 = insertRecord(a.db, { kind: 'derived', type: 'commitments', title: 'Reading 1', source: 'tensorbank', bodyMd: 'Items.', originKind: 'ai', reviewState: 'unreviewed' });
    a.db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, cites, created_at, updated_at) VALUES ('cmt_2', 'commitment', 'Send it', 'We agreed', ?, 'open', 1, ?, ?, ?, ?)").run(src, 'e'.repeat(64), JSON.stringify([r1]), now, now);
    a.db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_2', 'person', 'Ann', NULL, 0, ?, ?)").run(now, now);
    a.db.prepare("INSERT INTO entity_mentions (entity_id, record_id, quote, created_at, name) VALUES ('ent_2', ?, 'Ann said', ?, 'Ann')").run(src, now);
    a.db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_2', ?, 'Annie', 'Annie said')").run(src);
    const hold = a.db.prepare("INSERT INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, ?)");
    for (let i = 0; i < 150; i++) hold.run(src, `rec_${String(i).padStart(26, '0')}`, now);
    const file = await packageOf(a);
    const marked = await rewritten(file, { 'data/records.jsonl': (t) => asLines(lines(t).map((x) => (x.id === r1 ? { ...x, reading_tasks: ['commitments'] } : x))) });
    const b = deps();
    await importPackage(b.db, b.config, marked);
    expect(b.db.prepare("SELECT name FROM entity_mention_names WHERE entity_id = 'ent_2'").all()).toEqual([{ name: 'Annie' }]);
    expect((b.db.prepare('SELECT COUNT(*) AS n FROM lineage_pending WHERE record_id = ?').get(src) as { n: number }).n).toBeGreaterThanOrEqual(150);
    const live = () => (b.db.prepare(`SELECT COUNT(*) AS n FROM commitments c WHERE c.id = 'cmt_2' AND ${PRIOR_READINGS_LIVE}`).get() as { n: number }).n;
    expect(live()).toBe(1);
    setReviewState(b.db, r1, 'rejected');
    expect(live()).toBe(0);
  });
});
