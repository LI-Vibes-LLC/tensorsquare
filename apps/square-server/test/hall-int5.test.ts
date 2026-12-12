import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// Integration 5 (the feed dispatcher into the Hall): the feed dispatcher's settings and the Hall's share the settings table and
// one export. Each side keeps what it keeps out (the dispatcher its sealed token and progress, the Hall its own place in
// its record), the Hall's marker goes, and the keys never meet ('feed_dispatch…' and 'hall_…').

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('Integration 5: the Hall’s export and the feed dispatcher’s settings', () => {
  it('an export carries the Hall’s marker and none of either side’s local keys; it restores', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const iso = new Date(h.sq.now()).toISOString();
    const put = h.sq.db.prepare('INSERT INTO settings (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    put.run('feed_dispatch_token:fed_x', 'sealed-bytes', iso);
    put.run('feed_dispatch_state:fed_x', '{"seq":3}', iso);
    const keys = (h.sq.db.prepare('SELECT k FROM settings').all() as { k: string }[]).map((r) => r.k);
    expect(keys.filter((k) => k.startsWith('feed_dispatch') && k.startsWith('hall_'))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining(['hall_since_rowid', 'hall_since_message']));
    const made = await h.api('POST', '/api/v1/exports');
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const exported = ((JSON.parse(gunzipSync(bytes).toString('utf8')) as { tables: { settings: { k: string }[] } }).tables.settings ?? []).map((r) => r.k);
    expect(exported).toContain('hall_since_message');
    expect(exported.filter((k) => k.startsWith('feed_dispatch_token:') || k.startsWith('feed_dispatch_state:'))).toEqual([]);
    expect(exported).not.toContain('hall_since_rowid');
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-int5-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7994', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      restoreBundle(target, bytes);
      expect(target.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE k LIKE 'feed_dispatch_token:%' OR k LIKE 'feed_dispatch_state:%'").get()).toEqual({ n: 0 });
      expect(target.db.prepare("SELECT v FROM settings WHERE k = 'hall_since_message'").get()).toEqual(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'hall_since_message'").get());
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
