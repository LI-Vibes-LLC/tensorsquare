import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeExport } from '../src/exporter.js';
import { readable, saveMemory } from '../src/memory.js';
import { importPackage } from '../src/packages.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { addEdge, insertRecord } from '../src/records.js';
import { setSquareMode } from '../src/square/mode.js';
import { makeDeps } from './helpers.js';

// TensorSquare fork (docs/fork-ledger.md): in Square mode a bot never reads what one of the owner's assistants saved as
// a memory, nor what cites it, and that holds after a package import, which keeps a record's origin but not its author
// (broad QC2-1). The owner's AI work stays readable under the bot's policy. Plain TensorBank is unchanged.

afterEach(() => setSquareMode(undefined));

function deps() {
  const d = makeDeps();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-sqr-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  d.config.artifactsDir = dir;
  return d;
}

async function packageOf(d: ReturnType<typeof deps>): Promise<string> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  await writeExport(d.db, d.config, out, { originals: true });
  out.end();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-sqrfile-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'package.zip');
  fs.writeFileSync(file, Buffer.concat(chunks));
  return file;
}

function bot(d: ReturnType<typeof deps>) {
  const b = createPrincipal(d.db, { kind: 'agent', name: 'Scout' });
  setPrincipalPolicy(d.db, b.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Scout inbox', perHour: 60 } }));
  return getPrincipal(d.db, b.id)!;
}

/** A bank with an assistant's saved memory, an owner note citing it, an owner note, and the assistant's AI work. */
function seeded() {
  const a = deps();
  const assistant = createPrincipal(a.db, { kind: 'chatgpt', name: 'ChatGPT' });
  const saved = saveMemory(a.db, assistant, { title: 'Private plan', content_md: 'The assistant remembers the private plan.', type: 'memory' }) as { status: string; record_id: string };
  expect(saved.status).toBe('saved');
  const citing = insertRecord(a.db, { kind: 'source', type: 'note', title: 'About the plan', source: 'manual', bodyMd: 'My note on the plan.', originKind: 'owner', reviewState: 'confirmed' });
  addEdge(a.db, citing, saved.record_id, 'cites', { origin: 'owner' });
  const note = insertRecord(a.db, { kind: 'source', type: 'note', title: 'Owner note', source: 'manual', bodyMd: 'An ordinary note.', originKind: 'owner', reviewState: 'confirmed' });
  const work = insertRecord(a.db, { kind: 'derived', type: 'summary', title: 'Weekly digest', source: 'tensorbank', bodyMd: 'A digest of the week.', originKind: 'ai', originPrincipalId: assistant.id, reviewState: 'confirmed' });
  return { a, memory: saved.record_id, citing, note, work };
}

describe('Square mode: an assistant’s saved memory stays closed to bots across a package import (broad QC2-1)', () => {
  it('a bot reads neither the imported memory nor what cites it; the owner’s note and AI work stay readable', async () => {
    setSquareMode(randomBytes(32));
    const s = seeded();
    const before = bot(s.a);
    expect(readable(s.a.db, before, s.memory)).toBe(false);
    expect(readable(s.a.db, before, s.citing)).toBe(false);

    const b = deps();
    await importPackage(b.db, b.config, await packageOf(s.a));
    const row = b.db.prepare('SELECT kind, origin_kind, origin_principal_id FROM records WHERE id = ?').get(s.memory);
    expect(row).toEqual({ kind: 'source', origin_kind: 'ai', origin_principal_id: null });
    const scout = bot(b);
    expect(readable(b.db, scout, s.memory)).toBe(false);
    expect(readable(b.db, scout, s.citing)).toBe(false);
    expect(readable(b.db, scout, s.note)).toBe(true);
    if (b.db.prepare('SELECT 1 FROM records WHERE id = ?').get(s.work)) expect(readable(b.db, scout, s.work)).toBe(readable(s.a.db, before, s.work));
  });

  it('plain TensorBank: a bot whose policy covers it reads the imported memory, as before', async () => {
    setSquareMode(null);
    const s = seeded();
    const b = deps();
    await importPackage(b.db, b.config, await packageOf(s.a));
    const scout = bot(b);
    expect(readable(b.db, scout, s.memory)).toBe(true);
    expect(readable(b.db, scout, s.citing)).toBe(true);
  });
});
