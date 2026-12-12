import { describe, expect, it } from 'vitest';
import { listCommitments } from '../src/commitments.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { authenticateDevice, createPairing, deviceIngest, pairDevice } from '../src/devices.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('QC117', () => {
  it("deleting a commitments reading removes the items drawn from it", () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc117-a-'));
    config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc117-b-'));
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Meeting', source: 'manual', bodyMd: 'We will ship Friday.', originKind: 'owner' });
    const res = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Commitments', source: 'ai', bodyMd: 'Ship Friday.', originKind: 'ai' });
    const now = new Date().toISOString();
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_1', 'commitment', 'Ship Friday', 'We will ship Friday.', ?, ?, 'open', 0, 'fp1', ?, ?)").run(src, res, now, now);
    requestDeletion(db, [res]);
    expect(listCommitments(db, { status: 'all' }, 'owner')).toHaveLength(0);
    purgeDeletions(db, config);
    expect((db.prepare('SELECT COUNT(*) AS n FROM commitments').get() as { n: number }).n).toBe(0);
    fs.rmSync(config.artifactsDir, { recursive: true, force: true });
    fs.rmSync(config.backupsDir, { recursive: true, force: true });
  });

  it('a device delivering sessions the bank already has counts as received', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc117-d-'));
    const line = JSON.stringify({ source: 'codex', source_ref: 'same', type: 'conversation', title: 'Talk', body_md: 'Already here.' });
    const first = authenticateDevice(db, pairDevice(db, createPairing(db, 'PC', 'windows').code, {}).token)!;
    deviceIngest(db, config, first, 'codex', line);
    const second = pairDevice(db, createPairing(db, 'Laptop', 'windows').code, {});
    expect(deviceIngest(db, config, authenticateDevice(db, second.token)!, 'codex', line)[0]!.status).toBe('unchanged');
    expect(db.prepare('SELECT records_sent, records_received FROM devices WHERE id = ?').get(second.device_id)).toEqual({ records_sent: 0, records_received: 1 });
    fs.rmSync(config.artifactsDir, { recursive: true, force: true });
  });
});