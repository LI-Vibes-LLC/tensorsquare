import { describe, expect, it } from 'vitest';
import { listCommitments } from '../src/commitments.js';
import { createPairing, listDevices, pairDevice, touchDevice } from '../src/devices.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC127', () => {
  it('a credential sent as the collector version is never stored or shown', () => {
    const { db } = makeDeps();
    const key = `AIza${'Sy0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, 35)}`;
    const d = pairDevice(db, createPairing(db, 'PC', 'windows').code, { version: key });
    expect(listDevices(db)[0]!.collector_version).toBeNull();
    touchDevice(db, d.device_id, { version: key });
    expect((db.prepare('SELECT collector_version FROM devices WHERE id = ?').get(d.device_id) as { collector_version: string | null }).collector_version).toBeNull();
    touchDevice(db, d.device_id, { version: '1.3.8' });
    expect(listDevices(db)[0]!.collector_version).toBe('1.3.8');
  });

  it('done and dropped commitments are listed however many are open', () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Meeting', source: 'manual', bodyMd: 'Meeting.', originKind: 'owner' });
    const ins = db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES (?, 'commitment', ?, 'q', ?, ?, 0, ?, ?, ?)");
    const now = new Date().toISOString();
    for (let i = 0; i < 510; i++) ins.run(`cmt_o${i}`, `Open ${i}`, src, 'open', `fo${i}`, now, now);
    ins.run('cmt_done', 'Done one', src, 'done', 'fd', now, now);
    const closed = listCommitments(db, { status: 'closed', kind: 'commitment', limit: 500 }, 'owner');
    expect(closed.map((c) => c.id)).toEqual(['cmt_done']);
  });
});