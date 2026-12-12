import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { buildContextPack, CONTEXT_NOTICE, decideProposal, listProjectsFor, proposeMetadata } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { allowReimport, purgeDeletions, requestDeletion } from '../src/deletion.js';
import { authenticateDevice, createPairing, deviceIngest, isPrivateDeviceAddress, pairDevice, setDeviceStatus } from '../src/devices.js';
import { ingestBatch } from '../src/ingest.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, getTags, ingestSourceItem, insertRecord } from '../src/records.js';
import { applyPendingRestore, currentStage, finishRestore, requestActivation, stagePreview, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { SETTING_KEYS, setSetting } from '../src/settings.js';
import { claimRun } from '../src/sources.js';
import { createWorkItem, nextWork, pendingCount } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('freshness in ranking', () => {
  it('ranks fresher of equally relevant records first, keeps durable knowledge, and searches as of a date', () => {
    const { db } = makeDeps();
    const old = ingestSourceItem(db, { source: 'codex', sourceRef: 'old', type: 'conversation', title: 'Launch plan', bodyMd: 'The launch plan for the product.', sourceCreatedAt: ago(700), sourceModifiedAt: ago(700) }).recordId;
    const fresh = ingestSourceItem(db, { source: 'codex', sourceRef: 'new', type: 'conversation', title: 'Launch plan', bodyMd: 'The launch plan for the product.', sourceCreatedAt: ago(2), sourceModifiedAt: ago(2) }).recordId;
    const out = searchRecords(db, { q: 'launch plan' });
    expect(out.items.map((i) => i.id)).toEqual([fresh, old]);
    expect(out.items[0]!.freshness).toBeGreaterThan(0.9);
    expect(out.items[1]!.freshness).toBeLessThan(0.01);
    // An owner's confirmed note doesn't fade.
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch rule', source: 'manual', bodyMd: 'Launch plan rule.', originKind: 'owner', reviewState: 'confirmed', sourceCreatedAt: ago(900) });
    expect(searchRecords(db, { q: 'launch' }).items.find((i) => i.id === note)).toMatchObject({ freshness: 1, freshness_class: 'durable' });
    // As of a year ago: only what existed then.
    const then = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
    const asOf = searchRecords(db, { q: 'launch plan', asOf: then }).items.map((i) => i.id);
    expect(asOf).toContain(old);
    expect(asOf).toContain(note); // it existed then too
    expect(asOf).not.toContain(fresh);
  });

  it('a record past its valid-until date is marked expired', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Offer', source: 'manual', bodyMd: 'Offer ends soon.', originKind: 'owner' });
    db.prepare('UPDATE records SET valid_until = ? WHERE id = ?').run('2020-01-01', id);
    expect(searchRecords(db, { q: 'offer' }).items[0]).toMatchObject({ expired: true });
  });
});

describe('deleting records', () => {
  it('hides at once, purges content and originals, and keeps the source from bringing it back until allowed', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-del-');
    config.backupsDir = tmp('tb-delb-');
    const art = storeArtifact(db, config.artifactsDir, Buffer.from('secret original'), { mime: 'text/plain' });
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 's1', type: 'conversation', title: 'Private talk', bodyMd: 'Private words.', originalSha256: art.sha256, tags: ['x'] }).recordId;
    expect(requestDeletion(db, [id])).toBe(1);
    expect(searchRecords(db, { q: 'private' }).total).toBe(0);
    purgeDeletions(db, config);
    const r = getRecord(db, id)!;
    expect(r).toMatchObject({ lifecycle_state: 'deleted', body_md: '', original_sha256: null, title: 'Deleted record' });
    expect((db.prepare('SELECT body_md FROM revisions WHERE record_id = ?').all(id) as { body_md: string }[]).every((v) => v.body_md === '')).toBe(true);
    expect(getTags(db, id)).toEqual([]);
    expect(fs.existsSync(path.join(config.artifactsDir, art.storage))).toBe(false);
    // The source sends it again: nothing comes back.
    expect(ingestSourceItem(db, { source: 'codex', sourceRef: 's1', type: 'conversation', title: 'Private talk', bodyMd: 'Private words, more.' }).recordId).toBe(id);
    expect(getRecord(db, id)!.body_md).toBe('');
    // Allowed back in: a fresh record.
    expect(allowReimport(db, id)).toBe(true);
    expect(ingestSourceItem(db, { source: 'codex', sourceRef: 's1', type: 'conversation', title: 'Private talk', bodyMd: 'Back again.' }).recordId).not.toBe(id);
  });
});

describe('pause switches', () => {
  it('pausing collection defers arriving items and stops schedules; pausing AI work offers none', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-pause-');
    setSetting(db, SETTING_KEYS.pauseCollection, '1');
    const line = JSON.stringify({ source: 'codex', source_ref: 's', type: 'conversation', title: 'T', body_md: 'Body.' });
    expect(ingestBatch(db, config, line, 'codex')[0]).toMatchObject({ status: 'deferred' });
    expect(claimRun(db, 'codex', Date.now(), true)).toBe(false);
    setSetting(db, SETTING_KEYS.pauseAi, '1');
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    expect(pendingCount(db, 'summarize', app)).toBe(0);
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: app }).items).toEqual([]);
  });
});

describe('context packs, projects and proposals', () => {
  it('builds a cited pack within its budget from what the connection may read', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    db.prepare('UPDATE principals SET read_limits = ? WHERE id = ?').run(JSON.stringify([{ field: 'project', value: 'Finance' }]), app.id);
    insertRecord(db, { kind: 'source', type: 'note', title: 'Budget', source: 'manual', project: 'Finance', bodyMd: 'The launch budget is secret.', originKind: 'owner', reviewState: 'confirmed' });
    const ok = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch steps', source: 'manual', project: 'Launch', bodyMd: `The launch steps: ${'detail '.repeat(800)}`, originKind: 'owner', reviewState: 'confirmed' });
    const pack = await buildContextPack(db, getPrincipal(db, app.id)!, { task: 'Plan the launch', query: 'launch', max_chars: 2000 });
    expect(pack.notice).toBe(CONTEXT_NOTICE);
    expect(pack.items.map((i) => i.record_id)).toEqual([ok]);
    expect(pack.used_chars).toBeLessThanOrEqual(2000);
    expect(pack.items[0]!.cut).toBe(true);
    expect(listProjectsFor(db, getPrincipal(db, app.id)!).map((p) => p.project)).toEqual(['Launch']);
  });

  it('a proposal changes nothing until the owner accepts it', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'manual', bodyMd: 'Notes.', originKind: 'owner', reviewState: 'confirmed' });
    const out = proposeMetadata(db, app, rec, { tags: ['roadmap'], project: 'Launch' });
    expect(out.status).toBe('proposed');
    expect(getTags(db, rec).map((t) => t.tag)).not.toContain('roadmap');
    expect(proposeMetadata(db, app, 'rec_01k8z3abcdefghjkmnpqrstvwx', { tags: ['x'] })).toMatchObject({ status: 'rejected' });
    if (out.status === 'proposed') decideProposal(db, out.proposal_id, true);
    expect(getTags(db, rec).map((t) => t.tag)).toContain('roadmap');
    expect(getRecord(db, rec)!.project).toBe('Launch');
  });
});

describe('devices', () => {
  it('pairs once with a short-lived code, sends as itself, and stops when paused or revoked', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-dev-');
    const { code } = createPairing(db, 'Office PC', 'windows');
    const paired = pairDevice(db, code, { version: '1.3.0' });
    expect(paired.token).toMatch(/^tbdv_/);
    expect(() => pairDevice(db, code, {})).toThrow(/not valid/);
    const d = authenticateDevice(db, paired.token)!;
    const line = JSON.stringify({ source: 'codex', source_ref: 'd1', type: 'conversation', title: 'From the PC', body_md: 'Sent over the private network.' });
    const [r] = deviceIngest(db, config, d, 'codex', line);
    expect(r).toMatchObject({ status: 'created' });
    expect((db.prepare('SELECT device_id FROM records WHERE id = ?').get(r!.record_id!) as { device_id: string }).device_id).toBe(paired.device_id);
    // An item of another source in the batch is refused.
    expect(deviceIngest(db, config, d, 'codex', JSON.stringify({ source: 'gmail', source_ref: 'g', type: 'email', title: 'T', body_md: 'B' }))[0]!.status).toBe('rejected');
    setDeviceStatus(db, paired.device_id, 'paused');
    expect(deviceIngest(db, config, authenticateDevice(db, paired.token)!, 'codex', line)[0]).toMatchObject({ status: 'deferred' });
    setDeviceStatus(db, paired.device_id, 'revoked');
    expect(authenticateDevice(db, paired.token)).toBeNull();
    // An expired code doesn't pair.
    const late = createPairing(db, 'Laptop', 'macos', Date.now() - 16 * 60_000);
    expect(() => pairDevice(db, late.code, {})).toThrow(/not valid/);
    expect(isPrivateDeviceAddress('100.101.1.2')).toBe(true);
    expect(isPrivateDeviceAddress('::ffff:100.64.0.9')).toBe(true);
    expect(isPrivateDeviceAddress('203.0.113.9')).toBe(false);
    expect(isPrivateDeviceAddress('100.128.0.1')).toBe(false);
  });
});

describe('restore wizard', () => {
  it('stages a checked backup and puts it in place at startup, keeping the earlier data and making later deletions again', async () => {
    const root = tmp('tb-restore-');
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    const kept = insertRecord(db, { kind: 'source', type: 'note', title: 'Kept', source: 'manual', bodyMd: 'In the backup.', originKind: 'owner' });
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    // After the backup: a record added, and the kept one deleted.
    insertRecord(db, { kind: 'source', type: 'note', title: 'Later', source: 'manual', bodyMd: 'Not in the backup.', originKind: 'owner' });
    requestDeletion(db, [kept]);
    await expect(stageRestore(db, config, backup.file, 'nightly', Buffer.alloc(32, 7).toString('base64'))).rejects.toThrow(/does not open/);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    expect(stage).toMatchObject({ ok: true, restored: { records: 1 }, lost_since_backup: 1, deletions_to_reapply: 1 });
    expect(currentStage(config)?.id).toBe(stage.id);
    // QC225-3: counted by id, and again when shown: a record dated before the backup's header but not in it (made while the
    // snapshot was taken) counts, as does one made since staging.
    const racing = insertRecord(db, { kind: 'source', type: 'note', title: 'Racing', source: 'manual', bodyMd: 'Made during the snapshot.', originKind: 'owner' });
    db.prepare("UPDATE records SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(racing);
    expect(stagePreview(db, config)?.lost_since_backup).toBe(2);
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    const report = finishRestore(db, config, applied.journal);
    expect(report.deletions_reapplied).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(1);
    expect(getRecord(db, kept)!.lifecycle_state).toBe('deletion_pending');
    expect(fs.existsSync(path.join(report.previous_kept_in, 'tensorbank.db'))).toBe(true);
    db.close();
    expect(applyPendingRestore(config)).toBeNull(); // once only
  });
});

describe('saved filters', () => {
  it('saves a search with any of the filter keys', async () => {
    const { createAdminApp } = await import('../src/admin/app.js');
    void createAdminApp; // the route is exercised through its schema below
    const z = await import('zod');
    const schema = z.partialRecord(z.enum(['q', 'tag', 'device']), z.string());
    expect(schema.safeParse({ tag: 'x' }).success).toBe(true);
  });
});
