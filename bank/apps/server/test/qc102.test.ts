import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { changeOwnerPassword, createOwner, ownerGeneration } from '../src/auth/owner.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { buildContextPack, proposeMetadata } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { isTombstone, purgeDeletions, requestDeletion } from '../src/deletion.js';
import { authenticateDevice, createPairing, deviceDue, pairDevice, pairingStatus } from '../src/devices.js';
import { afterPeople } from '../src/people.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, ingestSourceItem, insertRecord, ownerEditRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { getSetting, SETTING_KEYS } from '../src/settings.js';
import { ingestUpload } from '../src/uploads/index.js';
import { writeVectors } from '../src/vectors/store.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const count = (db: ReturnType<typeof openDb>, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

async function stagedBank() {
  const root = tmp('tb-qc102-restore-');
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  const db = openDb(config.dbFile);
  storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
  return { config, db };
}

describe('QC102 restore', () => {
  it('reconciles credentials, every deletion (over 500, and tombstones the backup lacks) before serving', async () => {
    const { config, db: live } = await stagedBank();
    let db = live;
    const ids = db.transaction(() => Array.from({ length: 501 }, (_, i) => ingestSourceItem(db, { source: 'codex', sourceRef: `s${i}`, type: 'conversation', title: `Talk ${i}`, bodyMd: `Words ${i}.` }).recordId))();
    const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('c1', 'dcr', 'Codex', '[]', 'none', '{}', ?)").run(new Date().toISOString());
    const tok = db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES (?, 'refresh', 'c1', ?, 'memory', 'r', 'f', ?, ?)");
    tok.run('t1', app.id, 4_000_000_000, 1);
    const paired = pairDevice(db, createPairing(db, 'Office PC', 'windows').code, {});
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    // After the backup: a token revoked, the connection narrowed, the device revoked, a new token, deletions.
    db.prepare("UPDATE oauth_tokens SET revoked_at = 5 WHERE token_hash = 't1'").run();
    tok.run('t3', app.id, 4_000_000_000, 2);
    db.prepare('UPDATE principals SET read_limits = ? WHERE id = ?').run(JSON.stringify([{ field: 'project', value: 'Finance' }]), app.id);
    db.prepare("UPDATE devices SET status = 'revoked', token_hash = NULL WHERE id = ?").run(paired.device_id);
    requestDeletion(db, ids.slice(0, 500));
    requestDeletion(db, ids.slice(500));
    const later = ingestSourceItem(db, { source: 'codex', sourceRef: 'later', type: 'conversation', title: 'Later', bodyMd: 'Private later.' }).recordId;
    requestDeletion(db, [later]);
    purgeDeletions(db, { ...config, backupsDir: tmp('tb-qc102-b-') });
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    expect(stage.deletions_to_reapply).toBe(501);
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    const report = finishRestore(db, config, applied.journal);
    expect(report.deletions_reapplied).toBe(501);
    expect(count(db, "SELECT COUNT(*) AS n FROM records WHERE lifecycle_state = 'deletion_pending'")).toBe(501);
    expect(isTombstone(db, 'codex', 'later')).toBe(true);
    expect(getRecord(db, later)!.body_md).toBe('');
    expect((db.prepare("SELECT revoked_at FROM oauth_tokens WHERE token_hash = 't1'").get() as { revoked_at: number | null }).revoked_at).not.toBeNull();
    expect((db.prepare("SELECT revoked_at FROM oauth_tokens WHERE token_hash = 't3'").get() as { revoked_at: number | null }).revoked_at).toBeNull();
    expect((db.prepare('SELECT read_limits FROM principals WHERE id = ?').get(app.id) as { read_limits: string }).read_limits).toContain('Finance');
    expect(authenticateDevice(db, paired.token)).toBeNull();
    expect(getSetting(db, SETTING_KEYS.pauseCollection)).toBe('1');
    // Safe to run again (a crash before the journal went).
    expect(finishRestore(db, config, applied.journal).deletions_reapplied).toBe(0);
    db.close();
    expect(applyPendingRestore(config)).toBeNull();
  }, 60_000);

  it('a swap that fails part-way, and whose undo fails too, refuses to start; the next start puts the live bank back', async () => {
    const { config, db: live } = await stagedBank();
    let db = live;
    insertRecord(db, { kind: 'source', type: 'note', title: 'In backup', source: 'manual', bodyMd: 'B.', originKind: 'owner' });
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    insertRecord(db, { kind: 'source', type: 'note', title: 'Only live', source: 'manual', bodyMd: 'L.', originKind: 'owner' });
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const real = fs.renameSync;
    let failAll = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      if (String(b) === config.dbFile) failAll = true;
      if (failAll) throw new Error('disk trouble');
      return real(a, b);
    });
    expect(() => applyPendingRestore(config)).toThrow();
    vi.restoreAllMocks();
    expect(applyPendingRestore(config)).toMatchObject({ error: expect.stringMatching(/interrupted/) });
    db = openDb(config.dbFile);
    expect(count(db, 'SELECT COUNT(*) AS n FROM records')).toBe(2);
    expect(fs.readdirSync(config.artifactsDir).length).toBeGreaterThan(0);
    db.close();
  });
});

describe('QC102 deletion', () => {
  it('purging removes the names and quotes a record gave People, and entities only it mentioned', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc102-a-');
    config.backupsDir = tmp('tb-qc102-b-');
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'A.', originKind: 'owner' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'B.', originKind: 'owner' });
    afterPeople(db, a, a, [
      { name: 'Jane Doe', kind: 'person', quote: 'A-private-quote' },
      { name: 'Bob Only', kind: 'person', quote: 'A-bob-quote' },
    ]);
    afterPeople(db, b, b, [{ name: 'Jane Doe', kind: 'person', quote: 'B-quote' }]);
    requestDeletion(db, [a]);
    purgeDeletions(db, config);
    expect(count(db, "SELECT COUNT(*) AS n FROM entity_mention_names WHERE quote LIKE 'A-%'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM entities WHERE name = 'Bob Only'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM entities WHERE name = 'Jane Doe'")).toBe(1);
  });

  it('a deleted upload sent again is refused before anything is written', async () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc102-u-');
    config.backupsDir = tmp('tb-qc102-b-');
    const bytes = Buffer.from('# Notes\n\nPrivate notes.\n');
    const up = await ingestUpload(db, config, bytes, { name: 'notes.md' });
    if (up.status !== 'created') throw new Error(up.status);
    requestDeletion(db, [up.record_id]);
    purgeDeletions(db, config);
    expect(count(db, 'SELECT COUNT(*) AS n FROM artifacts')).toBe(0);
    expect(await ingestUpload(db, config, bytes, { name: 'notes.md' })).toMatchObject({ status: 'rejected' });
    expect(count(db, 'SELECT COUNT(*) AS n FROM artifacts')).toBe(0);
  });

  it('vectors made while a record was deleted or edited are not stored', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'T', source: 'manual', bodyMd: 'Body.', originKind: 'owner' });
    expect(writeVectors(db, id, 'm', 'stale text', [], [], new Date().toISOString())).toBe(false);
    requestDeletion(db, [id]);
    const r = getRecord(db, id)!;
    expect(writeVectors(db, id, 'm', `${r.title}\n\n${r.body_md}`, [], [], new Date().toISOString())).toBe(false);
  });
});

describe('QC102 apps', () => {
  it('a proposal with a credential in a tag is refused', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'manual', bodyMd: 'Notes.', originKind: 'owner', reviewState: 'confirmed' });
    expect(proposeMetadata(db, app, rec, { tags: ["password='example-secret-42'"] })).toMatchObject({ status: 'rejected' });
    expect(count(db, 'SELECT COUNT(*) AS n FROM metadata_proposals')).toBe(0);
  });

  it("a context pack's collection times come only from records the connection may read", async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    // Read limits hide what they name.
    db.prepare('UPDATE principals SET read_limits = ? WHERE id = ?').run(JSON.stringify([{ field: 'project', value: 'Finance' }]), app.id);
    const ok = ingestSourceItem(db, { source: 'codex', sourceRef: 'l', type: 'conversation', title: 'Launch talk', bodyMd: 'Launch plan.', project: 'Launch' }).recordId;
    const hidden = ingestSourceItem(db, { source: 'codex', sourceRef: 'f', type: 'conversation', title: 'Finance talk', bodyMd: 'Launch budget.', project: 'Finance' }).recordId;
    db.prepare("UPDATE records SET observed_at = '2026-01-01T00:00:00.000Z', review_state = 'confirmed' WHERE id = ?").run(ok);
    db.prepare("UPDATE records SET observed_at = '2026-06-01T00:00:00.000Z', review_state = 'confirmed' WHERE id = ?").run(hidden);
    const pack = await buildContextPack(db, getPrincipal(db, app.id)!, { task: 'launch' });
    expect(pack.items.map((i) => i.record_id)).toEqual([ok]);
    expect(pack.collection).toEqual([{ source: 'codex', last_received_at: '2026-01-01T00:00:00.000Z' }]);
  });

  it('as-of searches match and show the text of that date', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'Launch plan alpha.', originKind: 'owner', sourceCreatedAt: ago(10) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(10), id);
    ownerEditRecord(db, id, { bodyMd: 'Launch plan beta.' });
    const then = ago(5).slice(0, 10);
    expect(searchRecords(db, { q: 'beta', asOf: then }).total).toBe(0);
    const hit = searchRecords(db, { q: 'launch', asOf: then }).items[0]!;
    expect(hit.snippet).toContain('alpha');
    expect(hit.snippet).not.toContain('beta');
    expect(searchRecords(db, { q: 'beta' }).total).toBe(1);
  });
});

describe('QC102 devices and owner', () => {
  it('each device keeps its own schedule for a source; a pairing tells its wizard which device it made', () => {
    const { db } = makeDeps();
    const p1 = createPairing(db, 'Office PC', 'windows');
    const p2 = createPairing(db, 'Laptop', 'windows');
    expect(pairingStatus(db, p1.pairing_id)).toMatchObject({ status: 'open' });
    const a = pairDevice(db, p1.code, {});
    const b = pairDevice(db, p2.code, {});
    expect(pairingStatus(db, p1.pairing_id)).toEqual({ status: 'paired', device_id: a.device_id });
    const da = authenticateDevice(db, a.token)!;
    const dbv = authenticateDevice(db, b.token)!;
    expect(deviceDue(db, da, 'codex')).toBe(true);
    expect(deviceDue(db, dbv, 'codex')).toBe(true);
    expect(deviceDue(db, da, 'codex')).toBe(false);
  });

  it('a password change authorised under an earlier owner generation changes nothing', async () => {
    const { db } = makeDeps();
    await createOwner(db, { username: 'tom', password: 'correct horse battery staple', totpSecret: 'JBSWY3DPEHPK3PXP' });
    const gen = ownerGeneration(db)!;
    await changeOwnerPassword(db, 'another long password here', gen);
    await expect(changeOwnerPassword(db, 'a third long password here', gen)).rejects.toThrow(/changed meanwhile/);
  });
});

describe('QC210 restore keeps release history', () => {
  it("a release the live bank recorded after the backup survives the restore, so a late upload is still held", async () => {
    const { config, db: live } = await stagedBank();
    let db = live;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'rel-a', type: 'conversation', title: 'A', bodyMd: 'A.' }).recordId;
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Excerpt.', originKind: 'owner' });
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_r', 'person', 'Ana', 'Excerpt.', 1, 'x', 'x')").run();
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_old', 'person', 'Bo', 'Sensitive.', 1, 'x', 'x')").run();
    const r1 = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'R1', source: 'chatgpt', bodyMd: 'Read.', originKind: 'ai' });
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_r', 'commitment', 'Send it', 'Send it', ?, ?, 'open', 1, 'f', 'x', 'x')").run(a, r1);
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    // After the backup (QC213-1): the note cites A and is held; a commitment is made private.
    db.prepare("UPDATE entities SET note_cites = ?, note_held = 1 WHERE id = 'ent_r'").run(JSON.stringify([a]));
    // QC214-1: a commitment the backup links to reading R1, moved since to R2 (which the backup lacks).
    const r2 = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'R2', source: 'chatgpt', bodyMd: 'Reread.', originKind: 'ai' });
    db.prepare("UPDATE commitments SET result_record_id = ? WHERE id = 'cmt_r'").run(r2);
    // After the backup: B's citation of A added, and of a record the backup doesn't have (QC212-2).
    // QC216-1: the live bank knows that person by another id (as migration 110 gives a pre-v110 backup new ones).
    db.prepare("UPDATE entities SET id = 'ent_new' WHERE id = 'ent_old'").run();
    const later = ingestSourceItem(db, { source: 'codex', sourceRef: 'rel-later', type: 'conversation', title: 'Later', bodyMd: 'Later.' }).recordId;
    db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES ('edg_x1', ?, ?, 'cites', 'x'), ('edg_x2', ?, ?, 'cites', 'x')").run(b, a, b, later);
    db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, '2099-01-01T00:00:00.000Z')").run(a); // only the live bank knows
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(count(db, "SELECT COUNT(*) AS n FROM lineage_releases WHERE record_id = ? AND released_at = '2099-01-01T00:00:00.000Z'", a)).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'", b, a)).toBe(1);
    expect(db.prepare("SELECT note_cites, note_held FROM entities WHERE id = 'ent_r'").get()).toEqual({ note_cites: JSON.stringify([a]), note_held: 1 });
    expect(JSON.parse((db.prepare("SELECT cites FROM commitments WHERE id = 'cmt_r'").get() as { cites: string }).cites)).toContain(r2);
    expect(db.prepare("SELECT note_held FROM entities WHERE id = 'ent_old'").get()).toEqual({ note_held: 1 }); // unmatched: held
    expect(count(db, "SELECT COUNT(*) AS n FROM lineage_pending WHERE record_id = ? AND reason = 'unresolved' AND sha256 = ?", b, later)).toBe(1);
    db.close();
  }, 60_000);
});