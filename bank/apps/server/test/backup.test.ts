import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { backupStatus, ensureBackupKey, keyFile, listBackups, markPulled, recordRunEnd, recordRunStart, restoreBackup, runBackup, verifyBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { insertRecord } from '../src/records.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-backup-test-'));
  dirs.push(root);
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: path.join(root, 'playbooks'), TB_BACKUP_KEEP: '2' });
  const db = openDb(config.dbFile);
  insertRecord(db, { kind: 'source', type: 'note', title: 'Kept safe', source: 'manual', bodyMd: 'Backed up text.', originKind: 'owner' });
  const art = storeArtifact(db, config.artifactsDir, Buffer.from('original bytes'), { mime: 'text/plain', filename: 'o.txt' });
  return { root, config, db, art, master: ensureBackupKey(config) };
}

describe('backups', () => {
  it('creates the key once, readable only by its owner', () => {
    const { config, master } = setup();
    expect(master.length).toBe(32);
    expect(fs.statSync(keyFile(config)).mode & 0o777).toBe(0o400);
    expect(ensureBackupKey(config).equals(master)).toBe(true);
  });

  it('round-trips the database and originals through an encrypted backup', async () => {
    const { root, config, db, art, master } = setup();
    // An ingestion's temporary file and an unreferenced file in the live folder are not archived
    // (only originals the snapshot refers to are); neither can break the backup.
    fs.writeFileSync(path.join(config.artifactsDir, art.storage.slice(0, 2), '.tmp_in_progress'), 'partial');
    fs.writeFileSync(path.join(config.artifactsDir, 'stray'), 'not an original');
    const out = await runBackup(db, config, 'test', master);
    expect(out.header).toMatchObject({ format: 1, records: 1, artifacts: 1, cipher: 'aes-256-cbc+hmac-sha256' });
    const file = path.join(config.backupsDir, 'nightly', out.file);
    expect(fs.readFileSync(file).includes(Buffer.from('Backed up text.'))).toBe(false); // encrypted
    expect((await verifyBackup(file, master)).header.records).toBe(1);

    const dest = path.join(root, 'restore');
    await restoreBackup(file, master, dest);
    expect(fs.readdirSync(dest).sort()).toEqual(['artifacts', 'tensorbank.db']); // staging folder gone
    const restored = openDb(path.join(dest, 'tensorbank.db'));
    expect(restored.prepare('SELECT title FROM records').all()).toEqual([{ title: 'Kept safe' }]);
    restored.close();
    expect(fs.readFileSync(path.join(dest, 'artifacts', art.storage), 'utf8')).toBe('original bytes');
    expect(fs.readdirSync(path.join(dest, 'artifacts')).sort()).toEqual([art.storage.slice(0, 2)]);
    expect(fs.readdirSync(path.join(dest, 'artifacts', art.storage.slice(0, 2)))).toEqual([art.storage.slice(3)]);
    await expect(restoreBackup(file, master, dest)).rejects.toThrow(/not empty/);
    expect(listBackups(config).map((b) => b.file)).toEqual([out.file]);
  });

  it('runs one backup at a time and never overwrites one', async () => {
    const { config, db, master } = setup();
    // Two at once: one wins, the other is refused (same second, same name).
    const both = await Promise.allSettled([runBackup(db, config, 'test', master), runBackup(db, config, 'test', master)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/already/);
    // Another process holding the lock blocks a backup; when that process dies, the OS frees it.
    const holder = spawn(
      process.execPath,
      ['-e', `const D=require('better-sqlite3');const d=new D(process.argv[1],{timeout:0});d.exec('BEGIN EXCLUSIVE');console.log('locked');setInterval(()=>{},1000);`, path.join(config.backupsDir, '.backup-lock.db')],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));
    await new Promise((r) => setTimeout(r, 1100)); // next second's name
    await expect(runBackup(db, config, 'test', master)).rejects.toThrow(/already running/);
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    await expect(runBackup(db, config, 'test', master)).resolves.toMatchObject({ header: { format: 1 } });
  });

  it('refuses altered, truncated or wrongly keyed backups before decrypting', async () => {
    const { root, config, db, master } = setup();
    const out = await runBackup(db, config, 'test', master);
    const file = path.join(config.backupsDir, 'nightly', out.file);
    const bytes = fs.readFileSync(file);
    const bad = path.join(root, 'bad.tbbk');
    const flipped = Buffer.from(bytes);
    flipped[Math.floor(bytes.length / 2)]! ^= 0x01;
    fs.writeFileSync(bad, flipped);
    await expect(verifyBackup(bad, master)).rejects.toThrow(/integrity/);
    await expect(restoreBackup(bad, master, path.join(root, 'r1'))).rejects.toThrow(/integrity/);
    expect(fs.readdirSync(path.join(root, 'r1'))).toEqual([]); // nothing unpacked, temp file removed
    fs.writeFileSync(bad, bytes.subarray(0, bytes.length - 40));
    await expect(verifyBackup(bad, master)).rejects.toThrow();
    await expect(verifyBackup(file, Buffer.alloc(32, 7))).rejects.toThrow(/integrity/);
  });

  it('reads the key from a systemd credential when one is given', () => {
    const { root, config, master } = setup();
    const cred = path.join(root, 'credential');
    fs.writeFileSync(cred, `${master.toString('base64')}\n`);
    expect(ensureBackupKey(config, { TB_BACKUP_KEY_FILE: cred }).equals(master)).toBe(true);
  });

  it('keeps only the newest backups and tracks runs and PC copies', async () => {
    const { config, db, master } = setup();
    const nightly = path.join(config.backupsDir, 'nightly');
    fs.mkdirSync(nightly, { recursive: true });
    for (const d of ['20260101T000000Z', '20260102T000000Z', '20260103T000000Z']) fs.writeFileSync(path.join(nightly, `tensorbank-${d}.tbbk`), 'old');
    const id = recordRunStart(db);
    const out = await runBackup(db, config, 'test', master);
    recordRunEnd(db, id, out);
    expect(listBackups(config).map((b) => b.file)).toEqual(['tensorbank-20260103T000000Z.tbbk', out.file]);
    expect(backupStatus(db).last_ok).toMatchObject({ file: out.file, pulled_at: null });
    expect(markPulled(db, out.file)).toBe(true);
    expect(backupStatus(db).last_pulled_at).not.toBeNull();
    recordRunEnd(db, recordRunStart(db), { error: 'disk full' });
    expect(backupStatus(db).last_error).toMatchObject({ error: 'disk full' });
  });
});
