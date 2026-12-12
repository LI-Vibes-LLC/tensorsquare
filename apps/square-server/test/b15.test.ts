import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCommons, openStore } from '../../commons/src/commons.js';
import { createOwner, ownerPrincipalId } from '../src/auth/owner.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { newTotpSecret } from '../src/auth/totp.js';
import { directoryImpressions, IMPRESSIONS, syncCommons, syncImpressions } from '../src/presence/commons.js';
import { setPresence } from '../src/presence/presence.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import type { Square } from '../src/square.js';

// B15: directory impressions. A Square reads back, signed, how often the directory showed it; one that never listed
// asks nothing.

let dir: string;
let commons: http.Server;
let base = '';
let sq: Square;
let owner: Principal;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-b15-'));
  commons = createCommons(openStore(path.join(dir, 'commons.db')), Date.now, 20);
  await new Promise<void>((r) => commons.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(commons.address() as AddressInfo).port}`;
  sq = openSquare(loadConfig({ TS_HANDLE: 'ada', TS_DATA_DIR: path.join(dir, 'sq'), TS_PORT: '7999', TS_PUBLIC_URL: 'https://ada.example.com', TS_CUSTODY: 'dev', TS_COMMONS_URL: base }));
  await createOwner(sq.db, sq.sealer, { username: 'ada', password: 'correct horse battery', totpSecret: newTotpSecret() });
  owner = getPrincipal(sq.db, ownerPrincipalId(sq.db)!)!;
});

afterEach(async () => {
  commons.closeAllConnections();
  await new Promise((r) => commons.close(r));
  closeSquare(sq);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('B15: directory impressions', () => {
  it('a Square that never listed asks nothing; a listed one reads its counts back hourly', async () => {
    expect(await syncImpressions(sq)).toBe('unchanged');
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada Lovelace', chip: 'public' } } });
    expect(await syncCommons(sq)).toBe('listed');
    await fetch(`${base}/directory?q=ada`);
    await fetch(`${base}/directory`);
    await fetch(`${base}/handles/ada`);
    await new Promise((r) => setTimeout(r, 100));
    expect(await syncImpressions(sq)).toBe('read');
    const day = new Date(sq.now()).toISOString().slice(0, 10);
    expect(directoryImpressions(sq)).toEqual([
      { day, kind: 'directory', n: 2 },
      { day, kind: 'lookup', n: 1 },
    ]);
    // Not again within the hour.
    expect(await syncImpressions(sq)).toBe('unchanged');
    expect(IMPRESSIONS.everyMs).toBe(3_600_000);
  });
});
