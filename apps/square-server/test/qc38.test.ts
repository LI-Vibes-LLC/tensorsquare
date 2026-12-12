import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackup } from '../src/backup/backups.js';
import { UPLOADS } from '../src/uploads.js';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC38: B11's last round.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

function hangingUpload(p: string, key: string): http.ClientRequest {
  const req = http.request(`${h.base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'transfer-encoding': 'chunked' } });
  req.on('error', () => undefined);
  req.write('{"jsonrpc":"2.0",');
  return req;
}

describe('QC38', () => {
  it('QC38-1: no body is read without a valid key, and one caller can hold only so many unfinished uploads', async () => {
    const bad = await fetch(`${h.base}/a2a/agents/x`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tsak_made_up_key_000000000000000000' }, body: 'x'.repeat(900_000) });
    expect(bad.status).toBe(401);
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const hung = Array.from({ length: UPLOADS.perCaller }, () => hangingUpload(`/a2a/agents/${fable.id}`, fable.key));
    // Waited on, not slept on (H8: a fixed 200 ms flaked under load): the next upload is refused once the hanging ones
    // hold every slot, and accepted again once they are gone. A probe that gets through holds nothing afterwards.
    const probe = async () => (await fetch(`${h.base}/a2a/agents/${fable.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fable.key}` }, body: '{}' })).status;
    await expect.poll(probe, { timeout: 15_000, interval: 100 }).toBe(503);
    for (const r of hung) r.destroy();
    await expect.poll(probe, { timeout: 15_000, interval: 100 }).toBe(200);
  });

  it('QC38-2: no backup without the keys its databases need', () => {
    const key = path.join(h.sq.config.secretsDir, 'seal.key');
    fs.renameSync(key, `${key}.away`);
    try {
      expect(() => createBackup(h.sq, 'test')).toThrow(/seal\.key is missing/);
    } finally {
      fs.renameSync(`${key}.away`, key);
    }
    expect(createBackup(h.sq, 'test').files).toBeGreaterThan(0);
  });

  it('QC38-5: owner_edits takes effect even while history is behind (it only restricts)', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    const spy = vi.spyOn(h.sq, 'assertMayExpand').mockImplementation(() => {
      throw new Error('history is behind');
    });
    try {
      h.sq.setRelationship(getPrincipal(h.sq.db, h.sq.ownerId())!, builder.id, checker.id, 'owner_edits');
      expect(h.sq.effectiveMediation(builder.id, checker.id)?.mode).toBe('owner_edits');
      expect(() => h.sq.setRelationship(getPrincipal(h.sq.db, h.sq.ownerId())!, builder.id, checker.id, 'pass_through')).toThrow(/behind/);
    } finally {
      spy.mockRestore();
    }
  });
});
