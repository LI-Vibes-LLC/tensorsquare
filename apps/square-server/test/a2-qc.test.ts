import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateHistoryKeys } from '@tensorsquare/history';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBankKey } from '../src/bank/tokens.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { loadIdentity } from '../src/roads/identity.js';
import { loadSealer } from '../src/sealed.js';
import type { Square } from '../src/square.js';
import { loadVaultKey } from '../src/vault/vault.js';

// A2: a malformed history key file gives a fixed error with no content (QC-a2-10); in container mode (TS_KEYS=prepared)
// every key loader refuses to make a key, whoever calls it (QC-a2-rc-4); after the first start, databases must exist
// (QC-a2-rc2-3). The worker's stop is the live release's (A2 close).

let sq: Square | undefined;
const saved = process.env.TS_KEYS;
afterEach(() => {
  if (sq) closeSquare(sq);
  sq = undefined;
  if (saved === undefined) delete process.env.TS_KEYS;
  else process.env.TS_KEYS = saved;
});

describe('history key file', () => {
  it('a file that is not a key file is refused with a fixed message, never its contents', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-hk-'));
    const file = path.join(dir, 'history-keys.json');
    for (const body of ['{"v":1,"payload_key":"SECRET-KEY-MATERIAL-abcdef', 'SECRET-KEY-MATERIAL-abcdef', '{"v":1,"signing_key_pem":"-----BEGIN PRIVATE KEY-----\\nSECRET-KEY-MATERIAL\\n"}']) {
      fs.writeFileSync(file, body);
      let message = '';
      try {
        loadOrCreateHistoryKeys(file);
      } catch (e) {
        message = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? '')}` : String(e);
      }
      expect(message).toMatch(/^history-keys\.json is not a valid history key file/);
      expect(message).not.toContain('SECRET');
      expect(fs.readFileSync(file, 'utf8')).toBe(body); // and never replaced
    }
  });

  it('each field in its exact form, as the container checks it: a wrapped, non-canonical or wrong-kind field is refused (QC-a2-verify-14)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-hk-'));
    const file = path.join(dir, 'history-keys.json');
    loadOrCreateHistoryKeys(file);
    const good = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
    // The last character's lowest bit is padding: setting it gives the same bytes in a non-canonical text.
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const flip = (s: string) => `${s.slice(0, 42)}${B64[B64.indexOf(s[42]!) ^ 1]}=`;
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    for (const change of [{ payload_key: [good.payload_key] }, { mac_key: flip(good.mac_key!) }, { key_id: 'hk_short' }, { key_id: [good.key_id] }, { signing_key_pem: rsa }]) {
      fs.chmodSync(file, 0o600);
      fs.writeFileSync(file, JSON.stringify({ ...good, ...change }));
      expect(() => loadOrCreateHistoryKeys(file), JSON.stringify(Object.keys(change))).toThrow(/^history-keys\.json is not a valid history key file/);
    }
  });
});

describe('container mode: no loader makes a key (QC-a2-rc-4)', () => {
  it('each key loader refuses to create, names the file, and leaves the folder as it was', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-prepared-'));
    const db = openDb(path.join(dir, 'square.db'));
    const prepared = { ...process.env, TS_KEYS: 'prepared' };
    process.env.TS_KEYS = 'prepared';
    const refusals: [string, () => unknown][] = [
      ['seal.key', () => loadSealer(dir)],
      ['square-identity.pem', () => loadIdentity(dir, 'https://ada.example.com')],
      ['history-keys.json', () => loadOrCreateHistoryKeys(path.join(dir, 'history-keys.json'))],
      ['vault.key', () => loadVaultKey(dir, db, { ...prepared, CREDENTIALS_DIRECTORY: '' })],
      ['bank.key', () => loadBankKey(dir, { ...prepared, CREDENTIALS_DIRECTORY: '' })],
    ];
    for (const [file, load] of refusals) {
      expect(load, file).toThrow(new RegExp(`^A key this Square needs is missing \\(${file.replace('.', '\\.')}\\)`));
    }
    expect(fs.readdirSync(dir).filter((f) => !f.startsWith('square.db'))).toEqual([]);
    db.close();
    // Outside container mode they make their keys as before (the systemd install and development).
    delete process.env.TS_KEYS;
    loadSealer(dir);
    loadIdentity(dir, 'https://ada.example.com');
    expect(fs.existsSync(path.join(dir, 'seal.key')) && fs.existsSync(path.join(dir, 'square-identity.pem'))).toBe(true);
  });
});

describe('container mode at boot', () => {
  it('refuses before opening any database, naming the key; with the keys there it opens', () => {
    const base = { TS_HANDLE: 'ada', TS_PUBLIC_URL: 'https://ada.example.com', TS_CUSTODY: 'dev' };
    const creds = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-creds-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-boot-'));
    const prepared = { ...base, TS_DATA_DIR: dir, TS_KEYS: 'prepared', CREDENTIALS_DIRECTORY: creds };
    process.env.TS_KEYS = 'prepared';
    expect(() => openSquare(loadConfig(prepared))).toThrow(/^A key this Square needs is missing \(secrets\/seal\.key\)/);
    expect(fs.existsSync(path.join(dir, 'square.db'))).toBe(false);
    delete process.env.TS_KEYS;
    closeSquare(openSquare(loadConfig({ ...base, TS_DATA_DIR: dir }))); // the keys made the ordinary way once
    process.env.TS_KEYS = 'prepared';
    sq = openSquare(loadConfig(prepared));
  });
});

describe('container mode: databases must exist after the first start (QC-a2-rc2-3)', () => {
  it('with TS_DATABASES=existing, a missing square.db or history.db is refused, never created', () => {
    const base = { TS_HANDLE: 'ada', TS_PUBLIC_URL: 'https://ada.example.com', TS_CUSTODY: 'dev' };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-mustexist-'));
    closeSquare(openSquare(loadConfig({ ...base, TS_DATA_DIR: dir }))); // the first start made them
    for (const f of ['square.db', 'history.db']) {
      const kept = fs.readFileSync(path.join(dir, f));
      for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(dir, f + s), { force: true });
      expect(() => openSquare(loadConfig({ ...base, TS_DATA_DIR: dir, TS_DATABASES: 'existing' })), f).toThrow();
      expect(fs.existsSync(path.join(dir, f)), f).toBe(false);
      fs.writeFileSync(path.join(dir, f), kept);
    }
    sq = openSquare(loadConfig({ ...base, TS_DATA_DIR: dir, TS_DATABASES: 'existing' }));
  });
});
