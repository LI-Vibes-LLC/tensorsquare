import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DETECTOR_VERSION } from '../src/backup/export.js';
import { setSetting } from '../src/db.js';
import { presenceSettings } from '../src/presence/presence.js';
import { harness, type Harness } from './helpers.js';

// QC54: the first B17 round (and the QC53 re-checks). QC54-3 is in b16.test.ts.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC54', () => {
  it('QC54-1: an inbox of long non-ASCII messages fits one MCP answer, and none are lost', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const text = '界'.repeat(21_800);
    for (let i = 0; i < 50; i++) {
      const r = await h.api('POST', '/api/v1/threads', { to: [fable.id], text });
      expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBeLessThan(300);
    }
    const f = await h.mcp(fable.key);
    let seen = 0;
    for (let i = 0; i < 10 && seen < 50; i++) {
      const out = await h.tool(f, 'square_inbox', { limit: 50 });
      expect(out.error, out.message).toBeUndefined();
      seen += (out.items as unknown[]).length;
    }
    expect(seen).toBe(50);
  }, 120_000);

  it('QC54-4: a profile saved before the detector grew never blocks a switch to Stealth', async () => {
    const set = await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', profile: { who: { value: 'Builds engines', chip: 'public' } } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const stored = presenceSettings(h.sq);
    stored.profile.who.value = 'Builds engines; db at postgres://admin:Sup3rS3cretPassw0rd@db.example.com/app';
    setSetting(h.sq.db, 'presence', JSON.stringify(stored));
    const stealth = await h.api('PUT', '/api/v1/presence', { ...stored, mode: 'stealth' });
    expect(stealth.status, JSON.stringify(stealth.body)).toBe(200);
    expect(presenceSettings(h.sq).mode).toBe('stealth');
    // Showing it more is refused.
    expect((await h.api('PUT', '/api/v1/presence', { ...stored, mode: 'discoverable' })).status).toBe(400);
  });

  it('QC54-5: history restored before the detector grew is screened again when exported', async () => {
    const dir = path.join(h.sq.config.dataDir, 'restored');
    fs.mkdirSync(dir, { recursive: true });
    const cookie = 'Cookie: session=4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c';
    fs.writeFileSync(path.join(dir, `inst_${'a'.repeat(32)}.json`), JSON.stringify({ manifest: { id: 'old' }, events: [{ seq: 1, type: 'message.sent', payload: { text: cookie } }], verify: { ok: true, problems: 0 }, anchors: [] }));
    const made = await h.api('POST', '/api/v1/exports', {});
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const r = await fetch(`${h.base}/api/v1/exports/${(made.body.manifest as { id: string }).id}/download`, { headers: { cookie: h.cookie } });
    const text = gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8');
    expect(text).not.toContain('4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c');
    expect(text).toContain(`"screened":${DETECTOR_VERSION}`);
  });
});
