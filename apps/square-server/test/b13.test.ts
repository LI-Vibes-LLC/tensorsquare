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
import { commonsLookup, commonsStatus, syncCommons } from '../src/presence/commons.js';
import { setPresence } from '../src/presence/presence.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import type { Square } from '../src/square.js';

// B13: the TensorSquare directory. A Square lists itself in the host's Commons only while its owner has it
// Discoverable with the directory on, shows there only what is Public, and unlists when that changes.

let dir: string;
let commons: http.Server;
let base = '';
let sq: Square;
let owner: Principal;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-b13-'));
  commons = createCommons(openStore(path.join(dir, 'commons.db')));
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

const directory = async (q = '') => ((await (await fetch(`${base}/directory?q=${encodeURIComponent(q)}`)).json()) as { squares: { handle: string; name: string; fields: Record<string, unknown>; tags: string[] }[] }).squares;

describe('B13: the TensorSquare directory', () => {
  it('Stealth sends nothing; Discoverable with the directory lists only what is Public; a change re-lists; Stealth unlists', async () => {
    expect(await syncCommons(sq)).toBe('unchanged');
    expect(await directory()).toEqual([]);
    setPresence(sq, owner, {
      mode: 'discoverable',
      audiences: { directory: true },
      profile: {
        name: { value: 'Ada Lovelace', chip: 'public' },
        who: { value: 'Builds analytical engines', chip: 'public' },
        why: { value: 'A private reason', chip: 'roads' },
        looking_for: { value: { tags: ['engines'], text: 'Collaborators' }, chip: 'public' },
      },
    });
    expect(await syncCommons(sq)).toBe('listed');
    const listed = await directory('engines');
    expect(listed.map((s) => s.handle)).toEqual(['ada']);
    expect(listed[0]!.name).toBe('Ada Lovelace');
    expect(listed[0]!.fields).toMatchObject({ who: 'Builds analytical engines', looking_for: 'Collaborators' });
    expect(JSON.stringify(listed[0])).not.toContain('A private reason');
    expect(commonsStatus(sq)).toMatchObject({ configured: true, eligible: true, listed: true });
    // Nothing new to say: nothing sent.
    expect(await syncCommons(sq)).toBe('unchanged');
    // A change is listed again.
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada L.', chip: 'public' } } });
    expect(await syncCommons(sq)).toBe('listed');
    expect((await directory())[0]!.name).toBe('Ada L.');
    // Rendezvous.
    expect(await commonsLookup(sq, 'ada')).toMatchObject({ handle: 'ada', url: 'https://ada.example.com', did: sq.identity.did, key: sq.identity.publicKey });
    // Back to Stealth: unlisted.
    setPresence(sq, owner, { mode: 'stealth' });
    expect(await syncCommons(sq)).toBe('unlisted');
    expect(await directory()).toEqual([]);
    await expect(commonsLookup(sq, 'ada')).rejects.toThrow(/No Square is listed/);
  });

  it('the directory audience off means nothing is listed, even Discoverable', async () => {
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: false }, profile: { name: { value: 'Ada', chip: 'public' } } });
    expect(await syncCommons(sq)).toBe('unchanged');
    expect(await directory()).toEqual([]);
  });
});

describe('QC42', () => {
  it('QC42-3: a publication whose outcome was lost is withdrawn when the owner goes back to Stealth', async () => {
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' } } });
    expect(await syncCommons(sq)).toBe('listed');
    // As if the answer had been lost: the Commons has it, this Square only knows it was sent.
    sq.db.prepare("UPDATE settings SET v = ? WHERE k = 'commons_state'").run(JSON.stringify({ listed: false, pending: true, hash: null, at: null }));
    setPresence(sq, owner, { mode: 'stealth' });
    expect(await syncCommons(sq)).toBe('unlisted');
    expect(await directory()).toEqual([]);
  });

  it('QC42-4: nothing is published unless history has taken it first', async () => {
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' } } });
    const admit = sq.journal.admitExternal.bind(sq.journal);
    sq.journal.admitExternal = async () => {
      throw new Error('custody unreachable');
    };
    try {
      await expect(syncCommons(sq)).rejects.toThrow(/custody unreachable/);
      expect(await directory()).toEqual([]);
    } finally {
      sq.journal.admitExternal = admit;
    }
    expect(await syncCommons(sq)).toBe('listed');
  });
});

describe('QC43', () => {
  it('QC43-2: a field hidden while listed is withdrawn at once, even while publishing waits', async () => {
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' }, who: { value: 'Shown for now', chip: 'public' } } });
    expect(await syncCommons(sq)).toBe('listed');
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' }, who: { value: 'Shown for now', chip: 'only_me' } } });
    expect(await syncCommons(sq, { publish: false })).toBe('unlisted');
    expect(JSON.stringify(await directory())).not.toContain('Shown for now');
    expect(await syncCommons(sq)).toBe('listed');
    expect(JSON.stringify(await directory())).not.toContain('Shown for now');
  });

  it('QC43-1: a listing changed while history takes it is not sent as it was', async () => {
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' }, who: { value: 'About to be hidden', chip: 'public' } } });
    const admit = sq.journal.admitExternal.bind(sq.journal);
    sq.journal.admitExternal = async (e) => {
      const r = await admit(e);
      setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' }, who: { value: 'About to be hidden', chip: 'only_me' } } });
      return r;
    };
    try {
      expect(await syncCommons(sq)).toBe('skipped');
    } finally {
      sq.journal.admitExternal = admit;
    }
    expect(await directory()).toEqual([]);
    expect(await syncCommons(sq)).toBe('listed');
    expect(JSON.stringify(await directory())).not.toContain('About to be hidden');
  });
});

describe('QC44-4', () => {
  it('a Square whose handle the directory holds refuses to start without its identity key', async () => {
    setPresence(sq, owner, { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada', chip: 'public' } } });
    expect(await syncCommons(sq)).toBe('listed');
    const config = sq.config;
    closeSquare(sq);
    fs.renameSync(path.join(config.secretsDir, 'square-identity.pem'), path.join(dir, 'identity.away'));
    expect(() => openSquare(config)).toThrow(/TensorSquare directory/);
    fs.renameSync(path.join(dir, 'identity.away'), path.join(config.secretsDir, 'square-identity.pem'));
    sq = openSquare(config);
  });
});
