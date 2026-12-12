import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupsDir, createBackup } from '../src/backup/backups.js';
import { harness, type Harness } from './helpers.js';

// QC34: the second B10 round.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

async function shipSome(): Promise<void> {
  const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
  await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Into custody', ask: true });
  await h.worker.maintain();
  h.clock.advance(15_000);
  await h.worker.maintain();
}

describe('QC34', () => {
  it('QC34-1: a backup’s custody agrees with its own history: later segments are left out', async () => {
    await shipSome();
    const fake = 'seg_00000000000000000000000000';
    // Shipped after history.db was copied (as the worker may, meanwhile): it lands in custody just as the backup starts
    // copying custody. (One custody held before the copy is kept, end-to-end QC M2-18: qc34 covers only what came later.)
    const real = fs.mkdirSync;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
      if (String(p).endsWith(`${path.sep}custody`)) fs.writeFileSync(path.join(h.sq.config.custodyDir, 'segments', `${fake}.json`), '{}');
      return real(p, o);
    }) as typeof fs.mkdirSync);
    const b = (() => {
      try {
        return createBackup(h.sq, 'test');
      } finally {
        spy.mockRestore();
      }
    })();
    expect(fs.existsSync(path.join(h.sq.config.custodyDir, 'segments', `${fake}.json`))).toBe(true);
    const dir = path.join(backupsDir(h.sq), b.id, 'custody', 'segments');
    const names = fs.readdirSync(dir);
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain(`${fake}.json`);
  });

  it('QC34-1: a backup whose history names a segment custody no longer has fails, rather than being kept', async () => {
    await shipSome();
    const segDir = path.join(h.sq.config.custodyDir, 'segments');
    const one = fs.readdirSync(segDir)[0]!;
    fs.renameSync(path.join(segDir, one), path.join(h.sq.config.custodyDir, one));
    try {
      expect(() => createBackup(h.sq, 'test')).toThrow(/moved on/);
      expect(fs.readdirSync(backupsDir(h.sq)).filter((d) => d.startsWith('bak_'))).toHaveLength(0);
    } finally {
      fs.renameSync(path.join(h.sq.config.custodyDir, one), path.join(segDir, one));
    }
  });

  it('QC34-5: an agent proposes an edit to a message with only what it was given, and is shown no version ids', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: checker.id, mode: 'pass_through' });
    const b = await h.mcp(builder.key);
    const c = await h.mcp(checker.key);
    const sent = await h.tool(b, 'square_ask', { to: ['Checker'], text: 'We shipped on Tusday' });
    const items = (await h.tool(c, 'square_inbox')).items as { message_id: string }[];
    const mid = items[0]!.message_id;
    const p = (await h.tool(c, 'square_propose_edit', { message_id: mid, text: 'We shipped on Tuesday' })).proposal as Record<string, unknown>;
    expect(p.id).toMatch(/^prp_/);
    expect(p).not.toHaveProperty('base_version_id');
    // The sender too, against its own words.
    expect(((await h.tool(b, 'square_propose_edit', { message_id: (sent.message_id ?? mid) as string, text: 'We shipped Tuesday' })).proposal as { id: string }).id).toMatch(/^prp_/);
    const listed = (await h.tool(c, 'square_proposals', {})).proposals as Record<string, unknown>[];
    expect(listed.every((x) => !('base_version_id' in x))).toBe(true);
    // Still nothing for a message it was never given.
    const other = await h.api('POST', '/api/v1/threads', { to: [builder.id], text: 'not for Checker', ask: false });
    const hidden = ((await h.api('GET', `/api/v1/threads/${other.body.thread_id as string}`)).body.messages as { id: string }[])[0]!.id;
    expect((await h.tool(c, 'square_propose_edit', { message_id: hidden, text: 'x' })).error).toBe('NOT_FOUND');
  });
});
