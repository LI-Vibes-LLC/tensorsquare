import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { buildContextPack, decideProposal, packText, proposeMetadata } from '../src/context.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { clearDismissals, dismissHealth, fixHealth, graphHealth, stronglyConnected, withinOneEdit } from '../src/graphhealth.js';
import { appFetch, saveMemory } from '../src/memory.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { addEdge, appReviseRecord, getRecord, insertRecord, RecordError, resolveUnresolved, supersedeLink } from '../src/records.js';
import { RELATIONS } from '../src/relations.js';
import { makeDeps } from './helpers.js';

type DB = ReturnType<typeof makeDeps>['db'];

const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
const note = (db: DB, title: string, extra: Partial<Parameters<typeof insertRecord>[1]> = {}) =>
  insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed', ...extra });
const result = (db: DB, title: string) => insertRecord(db, { kind: 'derived', type: 'summary', title, source: 'assistant', bodyMd: `${title}.`, originKind: 'ai' });
const rawEdge = (db: DB, id: string, s: string, d: string, rel: string, at = '2026-01-01T00:00:00.000Z') =>
  db.prepare('INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, ?, ?)').run(id, s, d, rel, at);
const edgeOf = (db: DB, s: string, d: string, rel: string) =>
  db.prepare('SELECT origin, principal_id, confidence, evidence, resolved_at FROM edges WHERE src_id = ? AND dst_id = ? AND rel = ?').get(s, d, rel) as
    | { origin: string; principal_id: string | null; confidence: number | null; evidence: string | null; resolved_at: string | null }
    | undefined;
const refused = (fn: () => unknown, message: RegExp) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RecordError);
    expect((e as Error).message).toMatch(message);
    return;
  }
  throw new Error('not refused');
};

describe('relation registry', () => {
  it('describes every relation and refuses links it does not allow', () => {
    const { db } = makeDeps();
    expect(Object.keys(RELATIONS).sort()).toEqual(['cites', 'contradicts', 'derived_from', 'relates_to', 'supersedes']);
    const a = note(db, 'A');
    const b = note(db, 'B');
    refused(() => addEdge(db, a, b, 'related_to' as never, { origin: 'owner' }), /not a kind of link/);
    refused(() => addEdge(db, a, a, 'relates_to', { origin: 'owner' }), /itself/);
    // Only a result is derived from something.
    refused(() => addEdge(db, a, b, 'derived_from', { origin: 'system' }), /Only derived records/);
    refused(() => addEdge(db, a, 'rec_01k8z3abcdefghjkmnpqrstvwx', 'cites', { origin: 'source' }), /must exist/);
    // The database keeps the basic rules too.
    expect(() => rawEdge(db, 'edg_x', a, a, 'cites')).toThrow(/registry/);
    expect(() => rawEdge(db, 'edg_y', a, b, 'likes')).toThrow(/registry/);
  });

  it('stores a symmetric link once, either way round', () => {
    const { db } = makeDeps();
    const a = note(db, 'A');
    const b = note(db, 'B');
    expect(addEdge(db, a, b, 'contradicts', { origin: 'owner' })).toBe(true);
    expect(addEdge(db, b, a, 'contradicts', { origin: 'owner' })).toBe(false);
    expect(addEdge(db, a, b, 'contradicts', { origin: 'owner' })).toBe(false);
    // Directed relations may go both ways: two records can cite each other.
    expect(addEdge(db, a, b, 'cites', { origin: 'source' })).toBe(true);
    expect(addEdge(db, b, a, 'cites', { origin: 'source' })).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n).toBe(3);
  });

  it('refuses a replacement or derivation that would lead back to where it started', () => {
    const { db } = makeDeps();
    const [a, b, c] = [note(db, 'A'), note(db, 'B'), note(db, 'C')];
    addEdge(db, a, b, 'supersedes', { origin: 'owner' });
    addEdge(db, b, c, 'supersedes', { origin: 'owner' });
    refused(() => addEdge(db, c, a, 'supersedes', { origin: 'owner' }), /circle/);
    refused(() => addEdge(db, b, a, 'supersedes', { origin: 'owner' }), /circle/);
    const [r1, r2] = [result(db, 'R1'), result(db, 'R2')];
    addEdge(db, r1, r2, 'derived_from', { origin: 'system' });
    refused(() => addEdge(db, r2, r1, 'derived_from', { origin: 'system' }), /circle/);
    // Refused inside a transaction: nothing of it is stored.
    expect(() => db.transaction(() => {
      addEdge(db, c, b, 'relates_to', { origin: 'owner' });
      addEdge(db, c, a, 'supersedes', { origin: 'owner' });
    })()).toThrow(RecordError);
    expect(edgeOf(db, c, b, 'relates_to')).toBeUndefined();
  });

  it('refuses a link that bounds nothing to a record being deleted, never one that bounds who may read', () => {
    const { db } = makeDeps();
    const a = note(db, 'A');
    const b = note(db, 'B');
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(b);
    refused(() => addEdge(db, a, b, 'relates_to', { origin: 'owner' }), /being deleted/);
    expect(addEdge(db, a, b, 'cites', { origin: 'source' })).toBe(true);
  });
});

describe('edge provenance', () => {
  it('records who asserted each link: a saved memory is its bot\'s inference, an accepted proposal the owner\'s', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const a = note(db, 'Launch plan');
    const b = note(db, 'Launch budget');
    const saved = saveMemory(db, app, { title: 'Launch risk', content_md: `The launch may slip [${a}].`, related_record_ids: [b] });
    expect(saved.status).toBe('saved');
    const id = (saved as { record_id: string }).record_id;
    expect(edgeOf(db, id, b, 'relates_to')).toMatchObject({ origin: 'ai', principal_id: app.id });
    expect(edgeOf(db, id, a, 'cites')).toMatchObject({ origin: 'ai', principal_id: app.id });
    // A proposal with how sure and why: accepted, it is confirmed by the owner, keeping both.
    const p = proposeMetadata(db, app, a, { related: [{ record_id: b, relation: 'contradicts', confidence: 0.8, why: 'The plan says June; the budget says May.' }] });
    expect(p.status).toBe('proposed');
    decideProposal(db, (p as { proposal_id: string }).proposal_id, true);
    expect(edgeOf(db, a, b, 'contradicts')).toMatchObject({ origin: 'owner', principal_id: app.id, confidence: 0.8, evidence: 'The plan says June; the budget says May.' });
    // A credential in the why is refused at the proposal.
    const bad = proposeMetadata(db, app, a, { related: [{ record_id: b, relation: 'relates_to', why: 'key sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789' }] });
    expect(bad.status).toBe('rejected');
  });

  it('tells apps how far each link can be relied on, in a fetch and in a context pack, never why', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const a = note(db, 'Launch plan');
    const b = note(db, 'Launch budget');
    const c = note(db, 'Launch memo');
    addEdge(db, a, b, 'contradicts', { origin: 'owner', evidence: 'June against May.' });
    addEdge(db, c, a, 'relates_to', { origin: 'agent', principalId: app.id, confidence: 0.4 });
    const doc = appFetch(db, app, a, 'http://127.0.0.1:7411')!;
    const links = doc.metadata.links as { rel: string; id: string; asserted_by: string; basis: string; confidence?: number }[];
    expect(links).toContainEqual(expect.objectContaining({ rel: 'contradicts', id: b, asserted_by: 'owner', basis: 'confirmed' }));
    expect(links).toContainEqual(expect.objectContaining({ rel: 'related_from', id: c, asserted_by: 'agent', basis: 'inferred', confidence: 0.4 }));
    expect(JSON.stringify(doc)).not.toContain('June against May');
    const pack = await buildContextPack(db, app, { task: 'Plan the launch', query: 'launch' });
    const item = pack.items.find((i) => i.record_id === a)!;
    expect(item.links[0]).toMatchObject({ relation: 'contradicts', record_id: b, basis: 'confirmed' });
    const text = packText(pack);
    expect(text).toContain(`contradicts [${b}] (confirmed)`);
    expect(text).toContain(`related to [${c}] (inferred by a bot, not confirmed)`);
    expect(text).not.toContain('June against May');
    expect(pack.used_chars).toBeLessThanOrEqual(pack.budget_chars);
  });

  it('forgets links to a deleted record that bound nothing, and why any link to it was asserted', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = '/nonexistent/artifacts';
    const a = note(db, 'A');
    const b = note(db, 'B');
    const c = note(db, 'C');
    addEdge(db, a, b, 'relates_to', { origin: 'owner', evidence: 'Both about B.' });
    addEdge(db, a, b, 'cites', { origin: 'source' });
    addEdge(db, a, c, 'relates_to', { origin: 'owner', evidence: `Like ${b}.` });
    requestDeletion(db, [b]);
    purgeDeletions(db, config);
    expect(edgeOf(db, a, b, 'relates_to')).toBeUndefined();
    expect(edgeOf(db, a, b, 'cites')).toBeDefined(); // what a depends on stays
    expect(edgeOf(db, a, c, 'relates_to')).toMatchObject({ evidence: null });
  });

  it('gives links from before provenance their likeliest origin', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const a = note(db, 'A');
    const b = note(db, 'B');
    const r = result(db, 'R');
    const m = insertRecord(db, { kind: 'source', type: 'memory', title: 'M', source: 'assistant', bodyMd: 'M.', originKind: 'ai', originPrincipalId: app.id });
    rawEdge(db, 'edg_1', r, a, 'derived_from');
    rawEdge(db, 'edg_2', r, b, 'cites');
    rawEdge(db, 'edg_3', a, b, 'cites');
    rawEdge(db, 'edg_4', m, a, 'relates_to');
    rawEdge(db, 'edg_5', a, b, 'contradicts');
    rawEdge(db, 'edg_6', b, a, 'relates_to');
    db.prepare("INSERT INTO metadata_proposals (id, record_id, principal_id, payload, status, created_at) VALUES ('mdp_1', ?, ?, ?, 'accepted', 'x')").run(
      b,
      app.id,
      JSON.stringify({ related: [{ record_id: a, relation: 'relates_to' }], note: 'Same launch.' }),
    );
    const sql = MIGRATIONS.find((x) => x.version === 147)!.sql;
    db.exec(sql.slice(sql.indexOf('CREATE TEMP TABLE'), sql.indexOf('DROP TABLE accepted_links;') + 'DROP TABLE accepted_links;'.length));
    expect(edgeOf(db, r, a, 'derived_from')).toMatchObject({ origin: 'system' });
    expect(edgeOf(db, r, b, 'cites')).toMatchObject({ origin: 'ai' });
    expect(edgeOf(db, a, b, 'cites')).toMatchObject({ origin: 'source' });
    expect(edgeOf(db, m, a, 'relates_to')).toMatchObject({ origin: 'ai', principal_id: app.id });
    expect(edgeOf(db, a, b, 'contradicts')).toMatchObject({ origin: 'owner' });
    expect(edgeOf(db, b, a, 'relates_to')).toMatchObject({ origin: 'owner', principal_id: app.id, evidence: 'Same launch.' });
  });
});

describe('round 297 fixes', () => {
  it('QC297-1: TensorBank replacing its result over a deleted one stores the result, without the link', () => {
    const { db } = makeDeps();
    const [r1, r2] = [result(db, 'Old digest'), result(db, 'New digest')];
    db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(r1);
    expect(supersedeLink(db, r2, r1)).toBe(false);
    expect(edgeOf(db, r2, r1, 'supersedes')).toBeUndefined();
    const r3 = result(db, 'Newer digest');
    expect(supersedeLink(db, r3, r2)).toBe(true);
    expect(edgeOf(db, r3, r2, 'supersedes')).toMatchObject({ origin: 'system' });
  });

  it('QC297-3: accepting a link a bot already made makes it the owner\'s, with how sure and why', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const b = note(db, 'Budget');
    const saved = saveMemory(db, app, { title: 'Launch risk', content_md: 'The launch may slip.', related_record_ids: [b] });
    const a = (saved as { record_id: string }).record_id;
    expect(edgeOf(db, a, b, 'relates_to')).toMatchObject({ origin: 'ai' });
    // Proposed the other way round (the same symmetric link), then accepted.
    const p = proposeMetadata(db, app, b, { related: [{ record_id: a, relation: 'relates_to', confidence: 0.7, why: 'Both about the launch budget.' }] });
    decideProposal(db, (p as { proposal_id: string }).proposal_id, true);
    expect(edgeOf(db, a, b, 'relates_to')).toMatchObject({ origin: 'owner', principal_id: app.id, confidence: 0.7, evidence: 'Both about the launch budget.' });
    expect(edgeOf(db, b, a, 'relates_to')).toBeUndefined();
    // A later, weaker assertion doesn't take it back.
    addEdge(db, b, a, 'relates_to', { origin: 'agent', principalId: app.id });
    expect(edgeOf(db, a, b, 'relates_to')).toMatchObject({ origin: 'owner' });
  });

  it('QC297-4: a citation an app adds when revising its memory is its own; migration 148 repairs older ones', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'agent', name: 'Scout' }).id)!;
    const b = note(db, 'Budget');
    const c = note(db, 'Plan');
    const m = insertRecord(db, { kind: 'source', type: 'memory', title: 'M', source: 'mcp', bodyMd: 'M.', originKind: 'agent', originPrincipalId: app.id });
    db.transaction(() => appReviseRecord(db, m, { title: 'M', bodyMd: `M, see [${b}].`, originKind: 'agent', actor: app.id, note: 'Revised' }))();
    expect(edgeOf(db, m, b, 'cites')).toMatchObject({ origin: 'agent', principal_id: app.id });
    rawEdge(db, 'edg_old', m, c, 'cites');
    db.prepare("UPDATE edges SET origin = 'source' WHERE id = 'edg_old'").run();
    const sql = MIGRATIONS.find((x) => x.version === 148)!.sql;
    db.exec(sql.slice(sql.indexOf('UPDATE edges SET origin')));
    expect(edgeOf(db, m, c, 'cites')).toMatchObject({ origin: 'agent', principal_id: app.id });
  });

  it('QC297-5: a topic is aged from when it went stale, however often its records change after', () => {
    const { db } = makeDeps();
    const [a, b] = [note(db, 'A'), note(db, 'B')];
    db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES ('nod_t', 'Launch', 'topic', 0, 'x', 'x')").run();
    for (const r of [a, b]) db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES ('nod_t', ?, 'owner', 'x')").run(r);
    const since = () => (db.prepare("SELECT stale_since FROM nodes WHERE id = 'nod_t'").get() as { stale_since: string | null }).stale_since;
    db.prepare("UPDATE nodes SET stale = 1, updated_at = ? WHERE id = 'nod_t'").run(new Date().toISOString());
    const first = since();
    expect(first).not.toBeNull();
    db.prepare("UPDATE nodes SET stale = 1, updated_at = ? WHERE id = 'nod_t'").run(new Date(Date.now() + 1000).toISOString());
    expect(since()).toBe(first);
    // Stale for two weeks, its records changing daily: reported.
    db.prepare("UPDATE nodes SET stale_since = ?, updated_at = ? WHERE id = 'nod_t'").run(new Date(Date.now() - 14 * 86_400_000).toISOString(), new Date().toISOString());
    expect(graphHealth(db).topics.map((x) => [x.id, x.why])).toEqual([['nod_t', 'stale']]);
    db.prepare("UPDATE nodes SET stale = 0 WHERE id = 'nod_t'").run();
    expect(since()).toBeNull();
  });
});

describe('round 299 fixes', () => {
  it('QC299-3: a citation in the owner\'s note that resolves later is the owner\'s; migration 150 repairs others', () => {
    const { db } = makeDeps();
    const a = note(db, 'Plan');
    const b = note(db, 'Budget');
    db.prepare("INSERT INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, 'x')").run(a, b);
    resolveUnresolved(db);
    expect(edgeOf(db, a, b, 'cites')).toMatchObject({ origin: 'owner' });
    db.prepare("UPDATE edges SET origin = 'source' WHERE src_id = ?").run(a);
    db.exec(MIGRATIONS.find((x) => x.version === 150)!.sql);
    expect(edgeOf(db, a, b, 'cites')).toMatchObject({ origin: 'owner' });
  });

  it('QC299-4: demo-only topics and people are left out unless demo records are asked for', () => {
    const { db } = makeDeps();
    const [f1, f2] = [note(db, 'Demo A', { isFixture: true }), note(db, 'Demo B', { isFixture: true })];
    db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES ('nod_demo', 'Demo', 'topic', 1, 'x', '2020-01-01T00:00:00.000Z')").run();
    for (const r of [f1, f2]) db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES ('nod_demo', ?, 'owner', 'x')").run(r);
    for (const [id, name] of [['ent_s1', 'Sam Rivera'], ['ent_s2', 'Samuel Rivera']] as const) {
      db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES (?, 'person', ?, 0, 'x', 'x')").run(id, name);
      db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', tb_namekey(?), ?, ?)").run(name, name, id);
      db.prepare("INSERT INTO entity_mentions (entity_id, record_id, quote, created_at) VALUES (?, ?, ?, 'x')").run(id, f1, name);
    }
    expect(graphHealth(db).topics).toEqual([]);
    expect(graphHealth(db).duplicates.entities).toEqual([]);
    expect(graphHealth(db, { fixtures: true }).topics.map((x) => x.id)).toEqual(['nod_demo']);
    expect(graphHealth(db, { fixtures: true }).duplicates.entities).toHaveLength(1);
  });
});
describe('round 301 fixes', () => {
  it('QC301-5: a circle of many records has a short key that dismisses it', () => {
    const { db } = makeDeps();
    const ids = Array.from({ length: 70 }, (_, i) => note(db, `R${i}`));
    ids.forEach((id, i) => rawEdge(db, `edg_c${i}`, id, ids[(i + 1) % ids.length]!, 'supersedes'));
    const [c] = graphHealth(db).cycles;
    expect(c!.key.length).toBeLessThan(100);
    expect(c!.records).toHaveLength(10);
    dismissHealth(db, 'cycle', c!.key);
    expect(graphHealth(db).cycles).toEqual([]);
  });
});
describe('round 308 fixes', () => {
  it('QC308-3: an as-of pack keeps links made during its day', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const a = note(db, 'Launch plan', { sourceCreatedAt: '2026-10-01T00:00:00.000Z' });
    const b = note(db, 'Launch budget', { sourceCreatedAt: '2026-10-01T00:00:00.000Z' });
    db.prepare("UPDATE records SET created_at = '2026-10-01T00:00:00.000Z' WHERE id IN (?, ?)").run(a, b);
    db.prepare("UPDATE revisions SET created_at = '2026-10-01T00:00:00.000Z' WHERE record_id IN (?, ?)").run(a, b);
    rawEdge(db, 'edg_day', a, b, 'contradicts', '2026-10-20T12:00:00.000Z');
    rawEdge(db, 'edg_after', b, a, 'cites', '2026-10-21T00:00:00.001Z');
    const pack = await buildContextPack(db, app, { task: 'Plan the launch', query: 'launch', as_of: '2026-10-20' });
    const links = pack.items.flatMap((i) => i.links.map((l) => `${i.record_id}:${l.relation}:${l.record_id}`));
    expect(links).toContain(`${a}:contradicts:${b}`);
    expect(links.some((l) => l.includes('cite'))).toBe(false);
  });

  it('QC308-2: stored-credential cleanup reaches saved searches and proposals', () => {
    const { db } = makeDeps();
    const key = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    db.prepare("INSERT INTO saved_filters (id, name, params, created_at) VALUES ('sf_1', ?, ?, 'x')").run(`Find ${key}`, JSON.stringify({ q: key }));
    const a = note(db, 'A');
    const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    db.prepare("INSERT INTO metadata_proposals (id, record_id, principal_id, payload, status, created_at) VALUES ('mdp_k', ?, ?, ?, 'pending', 'x')").run(a, app.id, JSON.stringify({ tags: [], note: `uses ${key}` }));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-graph-redact-'));
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(JSON.stringify(db.prepare('SELECT name, params FROM saved_filters').all())).not.toMatch(/ghp_/);
    expect(JSON.stringify(db.prepare('SELECT payload FROM metadata_proposals').all())).not.toMatch(/ghp_/);
  });
});
describe('graph health', () => {
  it('finds orphans a day old and archives or dismisses them', () => {
    const { db } = makeDeps();
    const lone = note(db, 'Lone');
    const young = note(db, 'Young');
    const [a, b] = [note(db, 'A'), note(db, 'B')];
    addEdge(db, a, b, 'relates_to', { origin: 'owner' });
    db.prepare('UPDATE records SET created_at = ? WHERE id <> ?').run(old, young);
    const fx = note(db, 'Fixture', { isFixture: true });
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(old, fx);
    expect(graphHealth(db).orphans.items.map((o) => o.id)).toEqual([lone]);
    expect(graphHealth(db, { fixtures: true }).orphans.items.map((o) => o.id).sort()).toEqual([fx, lone].sort());
    dismissHealth(db, 'orphan', lone);
    expect(graphHealth(db).orphans.total).toBe(0);
    expect(clearDismissals(db)).toBe(1);
    fixHealth(db, { kind: 'orphan', record_id: lone, action: 'archive' });
    expect(getRecord(db, lone)!.lifecycle_state).toBe('archived');
    expect(graphHealth(db).orphans.total).toBe(0);
  });

  it('lists unsettled contradictions and settles them by keeping one or both', () => {
    const { db } = makeDeps();
    const [a, b, c, d] = [note(db, 'Plan'), note(db, 'Budget'), note(db, 'Memo'), note(db, 'Draft')];
    addEdge(db, a, b, 'contradicts', { origin: 'owner', confidence: 0.9, evidence: 'June against May.' });
    addEdge(db, c, d, 'contradicts', { origin: 'owner' });
    const h = graphHealth(db).contradictions;
    expect(h.total).toBe(2);
    const ab = h.items.find((i) => i.a.id === a)!;
    expect(ab).toMatchObject({ b: { id: b, title: 'Budget' }, confidence: 0.9, evidence: 'June against May.' });
    // Decided about the versions shown: one with new text since is refused.
    refused(() => fixHealth(db, { kind: 'contradiction', edge_id: ab.edge_id, action: 'keep_b', a_rev: ab.a_rev, b_rev: 'rev_older' }), /new text/);
    fixHealth(db, { kind: 'contradiction', edge_id: ab.edge_id, action: 'keep_b', a_rev: ab.a_rev, b_rev: ab.b_rev });
    expect(getRecord(db, a)!.lifecycle_state).toBe('superseded');
    expect(edgeOf(db, b, a, 'supersedes')).toMatchObject({ origin: 'owner' });
    const cd = graphHealth(db).contradictions.items[0]!;
    fixHealth(db, { kind: 'contradiction', edge_id: cd.edge_id, action: 'both_stand', a_rev: cd.a_rev, b_rev: cd.b_rev });
    expect(edgeOf(db, c, d, 'contradicts')!.resolved_at).not.toBeNull();
    expect(graphHealth(db).contradictions.total).toBe(0);
    refused(() => fixHealth(db, { kind: 'contradiction', edge_id: cd.edge_id, action: 'keep_a', a_rev: cd.a_rev, b_rev: cd.b_rev }), /settled/);
  });

  it('finds likely duplicate people and projects and merges them', () => {
    const { db } = makeDeps();
    const ent = db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES (?, ?, ?, 0, 'x', 'x')");
    const alias = db.prepare('INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES (?, tb_namekey(?), ?, ?)');
    for (const [id, kind, name] of [
      ['ent_sam', 'person', 'Sam Barker'],
      ['ent_samuel', 'person', 'Samuel Barker'],
      ['ent_ana', 'person', 'Ana Ruiz'],
      ['ent_anna', 'person', 'Anna Ruiz'],
      ['ent_bob', 'person', 'Bob Stone'],
      ['ent_acme', 'organization', 'Acme Robotics'],
      ['ent_acme2', 'organization', 'AcmeRobotics Inc'],
    ] as const) {
      ent.run(id, kind, name);
      alias.run(kind, name, name, id);
    }
    const r = note(db, 'Meeting');
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, quote, created_at) VALUES ('ent_samuel', ?, 'Samuel Barker said', 'x')").run(r);
    const dups = graphHealth(db).duplicates.entities;
    expect(dups.map((d) => [d.a.id, d.b.id].join('+')).sort()).toEqual(['ent_acme+ent_acme2', 'ent_ana+ent_anna', 'ent_samuel+ent_sam'].sort());
    const tom = dups.find((d) => d.a.id === 'ent_samuel')!;
    fixHealth(db, { kind: 'duplicate_entity', keep: tom.a.id, merge: tom.b.id, action: 'merge' });
    expect(db.prepare("SELECT 1 FROM entities WHERE id = 'ent_sam'").get()).toBeUndefined();
    const ana = graphHealth(db).duplicates.entities.find((d) => d.kind === 'person')!;
    dismissHealth(db, 'duplicate_entity', ana.key);
    expect(graphHealth(db).duplicates.entities.map((d) => d.kind)).toEqual(['organization']);

    note(db, 'One', { project: 'Tensor Bank' });
    note(db, 'Two', { project: 'Tensor Bank' });
    note(db, 'Three', { project: 'tensor-bank' });
    note(db, 'Four', { project: 'Fenna' });
    const projects = graphHealth(db).duplicates.projects;
    expect(projects).toEqual([expect.objectContaining({ a: { name: 'Tensor Bank', records: 2 }, b: { name: 'tensor-bank', records: 1 } })]);
    expect(fixHealth(db, { kind: 'duplicate_project', keep: 'Tensor Bank', merge: 'tensor-bank', action: 'merge' })).toMatch(/1 record moved/);
    expect(graphHealth(db).duplicates.projects).toEqual([]);
    refused(() => fixHealth(db, { kind: 'duplicate_project', keep: 'Tensor Bank', merge: 'tensor-bank', action: 'merge' }), /no records/);
  });

  it('finds circles from before the registry and breaks a replacement circle at its newest link', () => {
    const { db } = makeDeps();
    const [a, b, c] = [note(db, 'A'), note(db, 'B'), note(db, 'C')];
    rawEdge(db, 'edg_ab', a, b, 'supersedes', '2026-01-01T00:00:00.000Z');
    rawEdge(db, 'edg_bc', b, c, 'supersedes', '2026-01-02T00:00:00.000Z');
    rawEdge(db, 'edg_ca', c, a, 'supersedes', '2026-01-03T00:00:00.000Z');
    db.prepare("UPDATE records SET lifecycle_state = 'superseded' WHERE id IN (?, ?, ?)").run(a, b, c);
    const [r1, r2] = [result(db, 'R1'), result(db, 'R2')];
    rawEdge(db, 'edg_r12', r1, r2, 'derived_from');
    rawEdge(db, 'edg_r21', r2, r1, 'derived_from');
    const found = graphHealth(db).cycles;
    expect(found.map((c) => [c.rel, c.records.length, c.newest_edge_id, c.fixable])).toEqual([
      ['supersedes', 3, 'edg_ca', true],
      ['derived_from', 2, expect.any(String), false],
    ]);
    expect(fixHealth(db, { kind: 'cycle', edge_id: 'edg_ca', action: 'break' })).toMatch(/current again/);
    expect(getRecord(db, a)!.lifecycle_state).toBe('active');
    expect(graphHealth(db).cycles.map((c) => c.rel)).toEqual(['derived_from']);
    refused(() => fixHealth(db, { kind: 'cycle', edge_id: 'edg_ab', action: 'break' }), /no longer part of a circle/);
  });

  it('lists links the registry would not allow, removing only those that bound nothing', () => {
    const { db } = makeDeps();
    const [a, b] = [note(db, 'A'), note(db, 'B')];
    db.exec('DROP TRIGGER edges_registry');
    rawEdge(db, 'edg_self', a, a, 'relates_to');
    rawEdge(db, 'edg_odd', a, b, 'likes');
    rawEdge(db, 'edg_src', a, b, 'derived_from');
    const bad = graphHealth(db).invalid_links;
    expect(Object.fromEntries(bad.map((l) => [l.edge_id, l.removable]))).toEqual({ edg_self: true, edg_odd: true, edg_src: false });
    fixHealth(db, { kind: 'invalid_link', edge_id: 'edg_odd', action: 'remove' });
    refused(() => fixHealth(db, { kind: 'invalid_link', edge_id: 'edg_src', action: 'remove' }), /depends on this link/);
    expect(graphHealth(db).invalid_links.map((l) => l.edge_id).sort()).toEqual(['edg_self', 'edg_src']);
  });

  it('finds topics stale for a week or left thin, and refreshes or removes them', () => {
    const { db } = makeDeps();
    const [a, b, c] = [note(db, 'A'), note(db, 'B'), note(db, 'C')];
    const node = db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES (?, ?, 'topic', ?, 'x', ?)");
    const member = db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES (?, ?, 'owner', 'x')");
    node.run('nod_stale', 'Launch', 1, old.replace(/^\d{4}/, '2025'));
    node.run('nod_fresh', 'Budget', 1, new Date().toISOString());
    node.run('nod_thin', 'Memo', 0, new Date().toISOString());
    for (const [n, r] of [['nod_stale', a], ['nod_stale', b], ['nod_fresh', a], ['nod_fresh', b], ['nod_thin', c]] as const) member.run(n, r);
    // Triggers mark topics stale as members change; set as the test needs.
    db.prepare("UPDATE nodes SET stale = 1, updated_at = ? WHERE id = 'nod_stale'").run(old.replace(/^\d{4}/, '2025'));
    db.prepare("UPDATE nodes SET stale = 0 WHERE id = 'nod_thin'").run();
    const t = graphHealth(db).topics;
    expect(t.map((x) => [x.id, x.why])).toEqual([
      ['nod_stale', 'stale'],
      ['nod_thin', 'thin'],
    ]);
    expect(fixHealth(db, { kind: 'topic', node_id: 'nod_stale', action: 'refresh' })).toMatch(/queued/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'summarize' AND json_extract(params, '$.node_id') = 'nod_stale'").get()).toEqual({ n: 1 });
    expect(graphHealth(db).topics.map((x) => x.id)).toEqual(['nod_thin']);
    refused(() => fixHealth(db, { kind: 'topic', node_id: 'nod_thin', action: 'refresh' }), /Fewer than two/);
    fixHealth(db, { kind: 'topic', node_id: 'nod_thin', action: 'remove' });
    expect(graphHealth(db).topics).toEqual([]);
    expect(getRecord(db, c)).toBeDefined();
  });

  it('compares names within one edit and finds strongly connected groups', () => {
    expect(withinOneEdit('robotics', 'robotcs')).toBe(true);
    expect(withinOneEdit('robotics', 'rbootics')).toBe(true);
    expect(withinOneEdit('robotics', 'robotixs')).toBe(true);
    expect(withinOneEdit('robotics', 'rbootisc')).toBe(false);
    const next = new Map<string, string[]>([['a', ['b']], ['b', ['c']], ['c', ['a', 'd']], ['d', []]]);
    expect(stronglyConnected(next).map((s) => s.sort().join('')).sort()).toEqual(['abc', 'd']);
    // A long chain doesn't overflow the stack.
    const chain = new Map<string, string[]>(Array.from({ length: 100_000 }, (_, i) => [`n${i}`, [`n${i + 1}`]]));
    expect(stronglyConnected(chain).length).toBe(100_001);
  });
});
