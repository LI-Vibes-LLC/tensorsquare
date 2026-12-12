import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RECOVERY_KEEP, RECOVERY_KEY_DOWNLOADED, RECOVERY_KEY_ONCE } from '../src/backup/recovery.js';
import { getSetting } from '../src/db.js';
import { harness, type Harness } from './helpers.js';

// A3 (backup/recovery.ts, Settings → Recovery points): in a container, the owner lists the sealed recovery points,
// downloads one by its exact name, and downloads the recovery key once; each after a recent proof.

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function points() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a3-points-'));
  fs.writeFileSync(path.join(dir, '20261122T030000Z.tar.gpg'), Buffer.from('sealed-older'));
  fs.writeFileSync(path.join(dir, '20261122T033000Z.tar.gpg'), Buffer.from('sealed-newer'));
  fs.writeFileSync(path.join(dir, 'lineage.json'), '{}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a point');
  return dir;
}

describe('recovery points in Settings', () => {
  it('without a recovery folder (the systemd install): shown as kept by the host, nothing downloadable', async () => {
    h = await harness();
    const r = await h.api('GET', '/api/v1/recovery');
    expect(r.body).toMatchObject({ enabled: false, points: [] });
    expect((await h.api('GET', '/api/v1/recovery/points/20261122T030000Z.tar.gpg')).status).toBe(404);
  });

  it('lists only sealed points, newest first; streams one by its exact name; never anything else', async () => {
    const dir = points();
    h = await harness({ env: { TS_RECOVERY_DIR: dir } });
    const r = await h.api('GET', '/api/v1/recovery');
    expect(r.body.enabled).toBe(true);
    expect((r.body.points as { name: string; made_at: string; bytes: number }[]).map((p) => [p.name, p.made_at, p.bytes])).toEqual([
      ['20261122T033000Z.tar.gpg', '2026-11-22T03:30:00Z', 12],
      ['20261122T030000Z.tar.gpg', '2026-11-22T03:00:00Z', 12],
    ]);
    const one = await h.api('GET', '/api/v1/recovery/points/20261122T033000Z.tar.gpg');
    expect(one.status).toBe(200);
    expect(one.body.raw).toBe('sealed-newer');
    expect(one.headers.get('content-disposition')).toMatch(/attachment; filename="tensorsquare-test-20261122T033000Z\.tar\.gpg"/);
    for (const bad of ['notes.txt', 'lineage.json', '..%2Fnotes.txt', '20261122T033000Z.tar.gpg.partial']) expect((await h.api('GET', `/api/v1/recovery/points/${bad}`)).status, bad).toBe(404);
    expect((await h.api('GET', '/api/v1/recovery', undefined, { cookie: null })).status).toBe(401);
  });

  it('QC-j1-r2-25: the card is told how often points are made and how many are kept, as the container keeps them', async () => {
    h = await harness({ env: { TS_RECOVERY_DIR: points() } });
    expect((await h.api('GET', '/api/v1/recovery')).body).toMatchObject({ every_minutes: 30, keep: 48 });
    await h.close();
    h = await harness({ env: { TS_RECOVERY_DIR: points(), TS_RECOVERY_EVERY: '60' } });
    expect((await h.api('GET', '/api/v1/recovery')).body).toMatchObject({ every_minutes: 60, keep: 48 });
    const kept = /export const KEEP = (\d+);/.exec(fs.readFileSync(path.join(import.meta.dirname, '../../../deploy/container/recovery.mjs'), 'utf8'))?.[1];
    expect(String(RECOVERY_KEEP)).toBe(kept);
  });

  it('J1: a pinned point (kept before an upgrade) is listed as pinned and downloads by its exact name', async () => {
    const dir = points();
    fs.writeFileSync(path.join(dir, '20261121T020000Z.pinned.tar.gpg'), Buffer.from('sealed-pinned'));
    h = await harness({ env: { TS_RECOVERY_DIR: dir } });
    const r = await h.api('GET', '/api/v1/recovery');
    expect((r.body.points as { name: string; made_at: string; pinned: boolean }[]).map((p) => [p.name, p.made_at, p.pinned])).toEqual([
      ['20261122T033000Z.tar.gpg', '2026-11-22T03:30:00Z', false],
      ['20261122T030000Z.tar.gpg', '2026-11-22T03:00:00Z', false],
      ['20261121T020000Z.pinned.tar.gpg', '2026-11-21T02:00:00Z', true],
    ]);
    const one = await h.api('GET', '/api/v1/recovery/points/20261121T020000Z.pinned.tar.gpg');
    expect(one.status).toBe(200);
    expect(one.body.raw).toBe('sealed-pinned');
    for (const bad of ['20261121T020000Z.pinned.tar.gpg.partial', 'x.pinned.tar.gpg', '20261121T020000Z.pinned.pinned.tar.gpg']) expect((await h.api('GET', `/api/v1/recovery/points/${bad}`)).status, bad).toBe(404);
  });

  it('the recovery key: once, recorded, then this Square no longer holds it', async () => {
    h = await harness({ env: { TS_RECOVERY_DIR: points() } });
    const once = path.join(h.sq.config.secretsDir, RECOVERY_KEY_ONCE);
    fs.writeFileSync(once, 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=\n', { mode: 0o400 });
    expect((await h.api('GET', '/api/v1/recovery')).body.key).toEqual({ state: 'available', downloaded_at: null });
    const first = await h.api('POST', '/api/v1/recovery/key');
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ key: 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=', file: 'tensorsquare-test-recovery-key.txt' });
    expect(fs.existsSync(once)).toBe(false);
    expect(getSetting(h.sq.db, RECOVERY_KEY_DOWNLOADED)).not.toBeNull();
    const again = await h.api('POST', '/api/v1/recovery/key');
    expect(again.status).toBe(409);
    expect(String(again.body.message)).toMatch(/already downloaded here, once/);
    expect((await h.api('GET', '/api/v1/recovery')).body.key).toMatchObject({ state: 'downloaded' });
    // Its copy back after a power loss (QC-a3-5): shown as downloaded, removed, never handed over twice.
    fs.writeFileSync(once, 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=\n', { mode: 0o400 });
    expect((await h.api('GET', '/api/v1/recovery')).body.key).toMatchObject({ state: 'downloaded' });
    expect((await h.api('POST', '/api/v1/recovery/key')).status).toBe(409);
    expect(fs.existsSync(once)).toBe(false);
  });

  it('no recovery folder yet is no point yet; a folder that cannot be read is said, not shown as empty (QC-a3-36)', async () => {
    h = await harness({ env: { TS_RECOVERY_DIR: path.join(os.tmpdir(), `ts-a3-none-${process.pid}-${Date.now()}`) } });
    expect((await h.api('GET', '/api/v1/recovery')).body).toMatchObject({ enabled: true, points: [] });
    await h.close();
    const notDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a3-file-')), 'recovery');
    fs.writeFileSync(notDir, 'x');
    h = await harness({ env: { TS_RECOVERY_DIR: notDir } });
    const r = await h.api('GET', '/api/v1/recovery');
    expect([r.status, String(r.body.message)]).toEqual([500, expect.stringMatching(/could not be read/)]);
  });

  it('a session that has not proved itself recently is asked to (nothing leaves)', async () => {
    h = await harness({ env: { TS_RECOVERY_DIR: points() } });
    fs.writeFileSync(path.join(h.sq.config.secretsDir, RECOVERY_KEY_ONCE), 'QUJD\n', { mode: 0o400 });
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const point = await h.api('GET', '/api/v1/recovery/points/20261122T033000Z.tar.gpg');
    const key = await h.api('POST', '/api/v1/recovery/key');
    expect([point.status, point.body.error, key.status, key.body.error]).toEqual([403, 'CONFIRM_REQUIRED', 403, 'CONFIRM_REQUIRED']);
    expect(fs.existsSync(path.join(h.sq.config.secretsDir, RECOVERY_KEY_ONCE))).toBe(true);
  });
});
