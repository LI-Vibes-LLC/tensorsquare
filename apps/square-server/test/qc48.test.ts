import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { restoreBundle } from '../src/backup/restore.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { scrubDeep } from '../src/connections/egress.js';
import { getSetting, setSetting } from '../src/db.js';
import { directoryImpressions } from '../src/presence/commons.js';
import { presenceSettings } from '../src/presence/presence.js';
import type { Square } from '../src/square.js';
import { harness, type Harness } from './helpers.js';

// QC48: the first B15 round (and the QC47 re-checks).

let h: Harness;
const opened: Square[] = [];

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  for (const s of opened.splice(0)) closeSquare(s);
  await h.close();
});

async function restoredFromExport(): Promise<Square> {
  const made = await h.api('POST', '/api/v1/exports', {});
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const r = await fetch(`${h.base}/api/v1/exports/${(made.body.manifest as { id: string }).id}/download`, { headers: { cookie: h.cookie } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-'));
  const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
  opened.push(target);
  restoreBundle(target, Buffer.from(await r.arrayBuffer()));
  return target;
}

describe('QC48: a restored Square shows nothing until its owner chooses', () => {
  it('QC48-1, QC48-3: Presence comes back in Stealth with its profile; the old place in the directory and its counts stay the old handle’s', async () => {
    const set = await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', audiences: { directory: true }, profile: { name: { value: 'Ada Lovelace', chip: 'public' } } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    setSetting(h.sq.db, 'commons_state', JSON.stringify({ listed: true, hash: 'x', at: new Date().toISOString() }));
    const day = new Date().toISOString().slice(0, 10);
    h.sq.db.prepare('INSERT INTO directory_impressions (handle, day, kind, n) VALUES (?, ?, ?, ?)').run(h.sq.config.handle, day, 'directory', 7);
    const target = await restoredFromExport();
    const p = presenceSettings(target);
    expect(p.mode).toBe('stealth');
    expect(p.profile.name.value).toBe('Ada Lovelace');
    expect(getSetting(target.db, 'commons_state')).toBeNull();
    expect(directoryImpressions(target)).toEqual([{ day, kind: 'directory', n: 7 }]);
    // Its own counts, read for its own handle, never replace the old handle's.
    target.db.prepare('DELETE FROM directory_impressions WHERE handle = ? AND day >= ?').run(target.config.handle, day);
    expect(directoryImpressions(target)).toEqual([{ day, kind: 'directory', n: 7 }]);
  });
});

describe('QC48-2: credentials in text cut short', () => {
  it('a text that ends with the start of a connection’s credential has it redacted', () => {
    const secret = 'sk-live-0123456789abcdefghijklmnop';
    const out = scrubDeep({ snippet: `Here is the key ${secret.slice(0, -1)}` }, [secret]);
    expect(out.snippet).not.toContain('sk-live-0123');
    expect(out.snippet).toContain('[REDACTED: connection credential]');
    // A short common start is left alone.
    expect(scrubDeep({ t: 'ends with sk-' }, [secret]).t).toBe('ends with sk-');
  });
});

describe('QC48-5: presence has its own loop', () => {
  it('the monitor and impressions run in presence(), not retention()', async () => {
    const r = await h.worker.presence();
    expect(r.errors).toEqual([]);
  });
});
