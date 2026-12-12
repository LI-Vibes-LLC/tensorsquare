import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { storeArtifact } from '../src/artifacts.js';
import { writeExport, ZipWriter } from '../src/exporter.js';
import { createPrincipal } from '../src/principals.js';
import { addEdge, ingestSourceItem, insertRecord } from '../src/records.js';
import { todayData } from '../src/today.js';
import { openZipBuffer } from '../src/uploads/zip.js';
import { makeDeps } from './helpers.js';

function deps() {
  const d = makeDeps();
  d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-export-'));
  return d;
}

async function collect(fn: (out: PassThrough) => Promise<unknown>): Promise<Buffer> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  await fn(out);
  out.end();
  return Buffer.concat(chunks);
}

describe('export', () => {
  it('writes every live record as Markdown and JSON with links and originals; nothing being deleted, no credentials', async () => {
    const { db, config } = deps();
    const art = storeArtifact(db, config.artifactsDir, Buffer.from('raw original text'), { mime: 'text/plain' });
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Acme: renewal / plan?', project: 'Acme Corp', source: 'claude-code', bodyMd: 'Renewal at 12k.', originKind: 'owner', tags: ['clients'], originalSha256: art.sha256 });
    const b = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'work', bodyMd: `About [${a}].`, originKind: 'ai' });
    addEdge(db, b, a, 'derived_from', { origin: 'system' });
    const gone = insertRecord(db, { kind: 'source', type: 'note', title: 'Being deleted', source: 'claude-code', bodyMd: 'x', originKind: 'owner' });
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(gone);
    createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });

    const buf = await collect((out) => writeExport(db, config, out, { originals: true }));
    const zip = await openZipBuffer(buf);
    const names = zip.entries.map((e) => e.name).sort();
    expect(names).toEqual(
      expect.arrayContaining(['README.md', `records/acme-corp/acme-renewal-plan--${a}.md`, `records/_no-project/summary--${b}.md`, 'data/records.jsonl', 'data/edges.jsonl', `originals/${art.sha256}.txt`]),
    );
    expect(names.some((n) => n.includes(gone))).toBe(false);
    const read = async (name: string) => (await zip.read(zip.entries.find((e) => e.name === name)!, 1 << 20)).toString('utf8');
    const md = await read(`records/acme-corp/acme-renewal-plan--${a}.md`);
    const [, front, body] = /^---\n([\s\S]*?)---\n\n([\s\S]*)$/.exec(md)!;
    expect(YAML.parse(front!)).toMatchObject({ id: a, title: 'Acme: renewal / plan?', project: 'Acme Corp', tags: ['clients'], written_by: 'owner' });
    expect(body).toBe('Renewal at 12k.\n');
    const lines = (await read('data/records.jsonl')).trim().split('\n').map((l) => JSON.parse(l) as { id: string });
    expect(lines.map((l) => l.id).sort()).toEqual([a, b].sort());
    expect(await read('data/edges.jsonl')).toContain('derived_from');
    expect(await read(`originals/${art.sha256}.txt`)).toBe('raw original text');
    expect(await read('data/connections.json')).toBe(JSON.stringify([{ name: 'ChatGPT', kind: 'chatgpt' }], null, 2));
    await zip.close();
    // Without originals.
    const lean = await openZipBuffer(await collect((out) => writeExport(db, config, out, { originals: false })));
    expect(lean.entries.some((e) => e.name.startsWith('originals/'))).toBe(false);
    await lean.close();
  });

  it('pages large banks and writes zip64 when there are more than 65,535 entries', async () => {
    const buf = await collect(async (out) => {
      const z = new ZipWriter(out);
      for (let i = 0; i < 66_000; i++) await z.add(`f/${i}.txt`, String(i));
      await z.finish();
    });
    const zip = await openZipBuffer(buf);
    expect(zip.entries.length).toBe(66_000);
    expect((await zip.read(zip.entries[65_999]!, 100)).toString()).toBe('65999');
    await zip.close();
  }, 60_000);
});

describe('today', () => {
  it('lists what changed since the last visit and what is waiting', () => {
    const { db } = deps();
    const since = new Date(Date.now() - 3600_000).toISOString();
    db.prepare('UPDATE records SET created_at = created_at').run();
    const old = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'old', type: 'note', title: 'Old note', bodyMd: 'Old.' }).recordId;
    db.prepare("UPDATE records SET created_at = '2026-01-01T00:00:00.000Z', updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(old);
    const fresh = ingestSourceItem(db, { source: 'gmail', sourceRef: 't1', type: 'email-thread', title: 'New thread', bodyMd: 'New.' }).recordId;
    const bot = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    const memo = insertRecord(db, { kind: 'source', type: 'note', title: 'Bot note', source: 'agent:juno', bodyMd: 'Saved.', originKind: 'agent', originPrincipalId: bot.id, reviewState: 'unreviewed' });
    db.prepare("INSERT INTO audit_log (at, actor, action, outcome) VALUES (?, ?, 'memory.search', 'ok')").run(new Date().toISOString(), bot.id);
    const t = todayData(db, since);
    expect(t.new.items.map((i) => i.id)).toEqual(expect.arrayContaining([fresh, memo]));
    expect(t.new.items.map((i) => i.id)).not.toContain(old);
    expect(t.new.by_source).toEqual(expect.arrayContaining([{ source: 'gmail', n: 1 }]));
    expect(t.review.items.map((i) => i.id)).toEqual([memo]);
    expect(t.bots).toEqual([expect.objectContaining({ name: 'Juno', searches: 1 })]);
  });
});

describe('QC213 export and readings being deleted', () => {
  it("leaves out people found by a reading being deleted, though its source stays", async () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q213-'));
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Call', source: 'manual', bodyMd: 'Ana Ruiz leads procurement.', originKind: 'owner' });
    const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Reading', source: 'chatgpt', bodyMd: `Read. [${src}]`, originKind: 'ai' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_q213', 'person', 'Ana Ruiz', 0, 'x', 'x')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_q213', ?, ?, 'Lead', 'Acme', 'Ana Ruiz leads procurement.', 'x', 'Ana Ruiz')").run(src, reading);
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(reading);
    const zip = await openZipBuffer(await collect((out) => writeExport(db, config, out, { originals: false })));
    const read = async (name: string) => {
      const e = zip.entries.find((x) => x.name === name);
      return e ? (await zip.read(e, 1 << 20)).toString('utf8') : '';
    };
    expect(await read('data/people/mentions.jsonl')).not.toContain('Ana Ruiz');
    expect(await read('data/people/entities.jsonl')).not.toContain('Ana Ruiz');
    await zip.close();
  });
});

describe('QC214 export and carried commitments', () => {
  it('leaves out a commitment carried from an earlier reading being deleted', async () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q214-'));
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Call', source: 'manual', bodyMd: 'Ana sends the contract.', originKind: 'owner' });
    const who = createPrincipal(db, { kind: 'chatgpt', name: 'Reader' }).id;
    const reading = (title: string) => {
      const id = insertRecord(db, { kind: 'derived', type: 'commitments', title, source: 'chatgpt', bodyMd: `Read. [${src}]`, originKind: 'ai' });
      db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES (?, 'commitments', 'done', '[]', 0, '{}', 'x', 'x')").run(`wrk_${title}`);
      db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'commitments', 1, 'x', 'm', ?, ?, 'x')").run(`enr_${title}`, id, who, `wrk_${title}`);
      return id;
    };
    const r1 = reading('r1');
    const r2 = reading('r2');
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, cites, created_at, updated_at) VALUES ('cmt_e', 'commitment', 'Ana sends the signed contract', 'Ana sends the contract.', ?, ?, 'open', 1, 'f', ?, 'x', 'x')").run(src, r2, JSON.stringify([r1]));
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(r1);
    const zip = await openZipBuffer(await collect((out) => writeExport(db, config, out, { originals: false })));
    const e = zip.entries.find((x) => x.name === 'data/commitments.jsonl');
    expect(e ? (await zip.read(e, 1 << 20)).toString('utf8') : '').not.toContain('signed contract');
    await zip.close();
  });
});

describe('QC215 export and rejected readings', () => {
  it("leaves out commitments and people from a reading the owner rejected", async () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q215-'));
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Call', source: 'manual', bodyMd: 'Ana Ruiz leads procurement.', originKind: 'owner' });
    const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Reading', source: 'chatgpt', bodyMd: `Read. [${src}]`, originKind: 'ai', reviewState: 'rejected' });
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_rj', 'commitment', 'Wrongly read obligation', 'x', ?, ?, 'open', 0, 'f', 'x', 'x')").run(src, reading);
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_rj', 'person', 'Ana Ruiz', 0, 'x', 'x')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_rj', ?, ?, 'Lead', 'Acme', 'Ana Ruiz leads procurement.', 'x', 'Ana Ruiz')").run(src, reading);
    const zip = await openZipBuffer(await collect((out) => writeExport(db, config, out, { originals: false })));
    const read = async (name: string) => {
      const x = zip.entries.find((y) => y.name === name);
      return x ? (await zip.read(x, 1 << 20)).toString('utf8') : '';
    };
    expect(await read('data/commitments.jsonl')).not.toContain('Wrongly read');
    expect(await read('data/people/mentions.jsonl')).not.toContain('Ana Ruiz');
    await zip.close();
  });
});