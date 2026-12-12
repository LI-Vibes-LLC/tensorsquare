import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupsDir, dailyBackup, KEEP, listBackups } from '../src/backup/backups.js';
import { harness, type Harness } from './helpers.js';

// B10 (local parts): backups.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('B10: backups', () => {
  it('a backup is a whole, consistent, checkable copy, keys included, owner-only on disk', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Back me up', ask: true });
    const made = await h.api('POST', '/api/v1/backups');
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const id = (made.body.backup as { id: string }).id;
    const dir = path.join(backupsDir(h.sq), id);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const copy = new Database(path.join(dir, 'square.db'), { readonly: true });
    expect((copy.prepare('SELECT COUNT(*) AS n FROM principals WHERE id = ?').get(fable.id) as { n: number }).n).toBe(1);
    copy.close();
    expect(fs.existsSync(path.join(dir, 'history.db'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'secrets', 'history-keys.json'))).toBe(true);
    expect((await h.api('POST', `/api/v1/backups/${id}/verify`)).body.ok).toBe(true);
    fs.appendFileSync(path.join(dir, 'history.db'), 'x');
    const bad = (await h.api('POST', `/api/v1/backups/${id}/verify`)).body as { ok: boolean; problems: string[] };
    expect(bad.ok).toBe(false);
    expect(bad.problems[0]).toMatch(/history\.db: changed/);
  });

  it('one a day from the worker, and only the newest seven are kept', async () => {
    expect(await dailyBackup(h.sq)).not.toBeNull();
    expect(await dailyBackup(h.sq)).toBeNull();
    for (let i = 0; i < KEEP + 2; i++) {
      h.clock.advance(86_400_000 + 1000);
      await h.worker.maintain();
      await dailyBackup(h.sq);
    }
    expect(listBackups(h.sq)).toHaveLength(KEEP);
    // Eleven backups, each synced to disk: past the default 5 s when the whole suite loads the machine.
  }, 20_000);

  it('is the owner’s only', async () => {
    expect((await h.api('GET', '/api/v1/backups', undefined, { cookie: null })).status).toBe(401);
    expect((await h.api('POST', '/api/v1/backups/bak_20261029T000000Z_000000/verify')).status).toBe(404);
  });
});
