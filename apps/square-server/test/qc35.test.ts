import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupsDir, createBackup } from '../src/backup/backups.js';
import { harness, type Harness } from './helpers.js';

// QC35: the third B10 round.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC35', () => {
  it('QC35-4: with the whole custody directory gone, a backup of shipped history fails rather than being kept', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Into custody', ask: true });
    await h.worker.maintain();
    h.clock.advance(15_000);
    await h.worker.maintain();
    const moved = `${h.sq.config.custodyDir}.away`;
    fs.renameSync(h.sq.config.custodyDir, moved);
    try {
      expect(() => createBackup(h.sq, 'test')).toThrow(/moved on/);
      expect(fs.readdirSync(backupsDir(h.sq)).filter((d) => d.startsWith('bak_'))).toHaveLength(0);
    } finally {
      fs.renameSync(moved, h.sq.config.custodyDir);
    }
    expect(createBackup(h.sq, 'test').files).toBeGreaterThan(0);
  });

  it('QC35-2: the write lock is let go after a backup, whatever happens', async () => {
    createBackup(h.sq, 'test');
    expect(h.sq.db.inTransaction).toBe(false);
    h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('qc35', '1', 'now')").run();
  });
});
