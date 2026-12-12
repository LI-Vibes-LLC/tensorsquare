import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appSearch } from '../src/memory.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { configureSearch, DEFAULT_TUNING, searchRecords } from '../src/search/search.js';

// The stand-in embedder's similarities (a hashed bag of words) are lower than a real model's, so
// these tests use a tuning that suits it; search/eval.ts calibrates the real one.
beforeAll(() => configureSearch({ minSim: 0.3, meaningOnlyMin: 0.3, relDrop: 1 }));
afterAll(() => configureSearch(DEFAULT_TUNING));
import { VectorIndex } from '../src/vectors/index.js';
import { CHUNK, chunkText, ensureVecTable, nearestRecords } from '../src/vectors/store.js';
import { fakeEmbedder, makeDeps } from './helpers.js';

async function indexed() {
  const deps = makeDeps();
  const embedder = fakeEmbedder();
  const vectors = new VectorIndex(deps.db, { vectorMinSim: 0.3 });
  await vectors.start(async () => embedder, { background: false });
  const add = (title: string, body: string) => insertRecord(deps.db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner' });
  return { ...deps, vectors, embedder, add };
}

const count = (db: ReturnType<typeof makeDeps>['db'], sql: string) => (db.prepare(sql).get() as { n: number }).n;

describe('chunking', () => {
  it('keeps short text whole and splits long text into overlapping, bounded chunks', () => {
    expect(chunkText('short')).toEqual([{ start: 0, end: 5 }]);
    expect(chunkText('')).toEqual([]);
    const long = Array.from({ length: 400 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0]!.start).toBe(0);
    expect(chunks.at(-1)!.end).toBe(long.length);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i]!.start).toBeLessThan(chunks[i - 1]!.end); // overlap
      expect(chunks[i]!.end - chunks[i]!.start).toBeLessThanOrEqual(CHUNK.size);
    }
    const huge = 'word '.repeat(CHUNK.size * 60);
    const sampled = chunkText(huge);
    expect(sampled.length).toBe(CHUNK.maxPerRecord);
    expect(sampled[0]!.start).toBe(0);
    expect(sampled.at(-1)!.end).toBe(huge.length); // spread to the very end, not just the start
  });
});

describe('vector index', () => {
  it('embeds pending records, re-embeds on text edits only, and drops vectors with the record', async () => {
    const { db, vectors, embedder, add } = await indexed();
    const a = add('Launch note', 'The release was late because of DNS.');
    add('Pricing', 'We chose a one-time fee.');
    expect(vectors.status().pending).toBe(2);
    expect(await vectors.tick()).toBe(2);
    expect(vectors.status()).toMatchObject({ state: 'ready', records: 2, pending: 0 });
    const calls = embedder.calls;

    ownerEditRecord(db, a, { tags: ['dns'] }); // layer 3 re-indexed, embed text unchanged
    expect(vectors.status().pending).toBe(1);
    await vectors.tick();
    expect(embedder.calls).toBe(calls);
    ownerEditRecord(db, a, { bodyMd: 'The release was late because of certificates.' });
    await vectors.tick();
    expect(embedder.calls).toBe(calls + 1);

    db.prepare('DELETE FROM records WHERE id = ?').run(a);
    expect(count(db, 'SELECT COUNT(*) AS n FROM vector_chunks')).toBe(1);
    expect(count(db, 'SELECT COUNT(*) AS n FROM vec_chunks')).toBe(1);
  });

  it('finds every chunk above the threshold even when the KNN cap is full', async () => {
    const { db, vectors, embedder, add } = await indexed();
    const a = add('Launch note', 'The release was late because of DNS.');
    const b = add('Launch retro', 'The release was late because of DNS records.');
    await vectors.tick();
    const q = await embedder.embedQuery('release late DNS');
    // A cap of one chunk would hide the second record; the exact scan takes over.
    const hits = nearestRecords(db, q, { k: 1, minSim: 0.3 }).map((h) => h.record_id);
    expect(hits).toEqual(expect.arrayContaining([a, b]));
  });

  it("ignores another model's vectors while a re-index is under way", async () => {
    const { db, vectors, add } = await indexed();
    const late = add('Launch note', 'The release was late because of DNS.');
    await vectors.tick();
    expect((await vectors.nearest('delayed')).map((h) => h.record_id)).toContain(late);
    db.prepare("UPDATE vector_chunks SET model = 'old-model#c1'").run();
    db.prepare("UPDATE vector_state SET model = 'old-model#c1', indexed_sha256 = 'built-by-old-model'").run();
    expect(await vectors.nearest('delayed')).toEqual([]);
    // On start, another model's vectors are dropped (they'd crowd the KNN candidates) and re-embedded.
    const again = new VectorIndex(db, { vectorMinSim: 0.3 });
    await again.start(async () => fakeEmbedder(), { background: false });
    expect(count(db, 'SELECT COUNT(*) AS n FROM vec_chunks')).toBe(0);
    expect(again.status().pending).toBe(1);
    await again.tick();
    expect((await again.nearest('delayed')).map((h) => h.record_id)).toContain(late);

    // Back to a model whose vectors an earlier switch dropped: a state without chunks is rebuilt.
    db.prepare('DELETE FROM vector_chunks').run();
    expect(again.status().pending).toBe(0); // the state alone still claims the record is indexed
    const third = new VectorIndex(db, { vectorMinSim: 0.3 });
    await third.start(async () => fakeEmbedder(), { background: false });
    expect(third.status().pending).toBe(1);
  });

  it('finds records by meaning that keywords miss, and fuses both rankings', async () => {
    const { db, vectors, add } = await indexed();
    const late = add('Launch note', 'The release was late because of DNS.');
    const kw = add('Postponed items', 'A list of things we postponed and the reasons for them.');
    add('Pricing', 'We chose a one-time fee.');
    await vectors.tick();

    expect(searchRecords(db, { q: 'delayed' }).total).toBe(0); // no keyword match
    const hits = await vectors.nearest('delayed');
    const out = searchRecords(db, { q: 'delayed', semantic: hits });
    expect(out.query.mode).toBe('hybrid');
    const hit = out.items.find((i) => i.id === late)!;
    expect(hit).toMatchObject({ matched: ['meaning'], rank: null });
    expect(hit.similarity).toBeGreaterThan(0.3);
    expect(hit.snippet).toContain('late');
    expect(out.items.map((i) => i.title)).not.toContain('Pricing');

    const both = searchRecords(db, { q: 'postponed', semantic: await vectors.nearest('postponed') });
    expect(both.items.map((i) => i.id)).toEqual(expect.arrayContaining([late, kw]));
    expect(both.items.find((i) => i.id === kw)!.matched).toContain('title');
    expect(both.facets.project.reduce((n, f) => n + f.count, 0)).toBe(both.total);
    // Filters and -exclusions still apply to meaning-based matches.
    expect(searchRecords(db, { q: 'delayed', semantic: hits, project: 'elsewhere' }).total).toBe(0);
    const excluded = searchRecords(db, { q: 'delayed -reasons', semantic: hits });
    expect(excluded.items.map((i) => i.id)).toContain(late);
    expect(excluded.items.map((i) => i.id)).not.toContain(kw);
  });

  it('serves meaning-based matches to apps and records neighbours for the graph', async () => {
    const { db, vectors, add } = await indexed();
    const a = add('Launch note', 'The release was late because of DNS.');
    const b = add('Launch retro', 'The release was late because of DNS records.');
    add('Pricing', 'We chose a one-time fee.'); // unrelated: not a neighbour
    await vectors.tick();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const out = await appSearch(db, chatgpt, 'delayed', 'http://127.0.0.1:7411', vectors);
    expect(out.matched).toBe('meaning');
    expect(out.results[0]!.matched_by).toEqual(['meaning']);
    const n = db.prepare('SELECT neighbor_id FROM record_neighbors WHERE record_id = ?').all(a) as { neighbor_id: string }[];
    expect(n.map((x) => x.neighbor_id)).toEqual([b]);
  });

  it('drops similarity links in both directions when a record changes meaning', async () => {
    const { db, vectors, add } = await indexed();
    const a = add('Launch note', 'The release was late because of DNS.');
    const b = add('Launch retro', 'The release was late because of DNS records.');
    await vectors.tick();
    const links = () => db.prepare('SELECT record_id, neighbor_id FROM record_neighbors ORDER BY record_id').all();
    expect(links()).toHaveLength(2);
    ownerEditRecord(db, a, { title: 'Pricing', bodyMd: 'We chose a one-time fee for the app.' });
    await vectors.tick();
    expect(links()).toEqual([]);
    expect(b).toBeTruthy();
  });

  it('keeps keyword matches beyond the fusion window reachable', () => {
    const { db } = makeDeps();
    db.transaction(() => {
      for (let i = 0; i < 510; i++) insertRecord(db, { kind: 'source', type: 'note', title: `Alpha ${i}`, source: 'manual', bodyMd: 'alpha', originKind: 'owner' });
    })();
    const semantic = [{ record_id: (db.prepare('SELECT id FROM records LIMIT 1').get() as { id: string }).id, sim: 0.9, start: 0, end: 5 }];
    const first = searchRecords(db, { q: 'alpha', semantic, limit: 200 });
    expect(first.total).toBe(510);
    const last = searchRecords(db, { q: 'alpha', semantic, limit: 200, offset: 500 });
    expect(last.items).toHaveLength(10);
    const seen = new Set([...first.items, ...searchRecords(db, { q: 'alpha', semantic, limit: 200, offset: 200 }).items, ...searchRecords(db, { q: 'alpha', semantic, limit: 200, offset: 400 }).items].map((i) => i.id));
    expect(seen.size).toBe(510);
  });

  it('rebuilds the index when the model width changes', async () => {
    const { db, vectors, add } = await indexed();
    add('Launch note', 'The release was late.');
    await vectors.tick();
    ensureVecTable(db, 32);
    expect(count(db, 'SELECT COUNT(*) AS n FROM vector_state')).toBe(0);
    expect((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_chunks'").get() as { sql: string }).sql).toContain('float[32]');
  });

  it('reports an indexing failure instead of looking finished', async () => {
    const { db, add } = await indexed();
    add('Launch note', 'The release was late because of DNS.');
    const broken = new VectorIndex(db, { vectorMinSim: 0.3 });
    const base = fakeEmbedder();
    await broken.start(async () => ({ ...base, model: base.model, dims: base.dims, embedQuery: base.embedQuery, embedDocuments: async () => Promise.reject(new Error('disk full')) }), {
      background: false,
    });
    expect(await broken.tick()).toBe(0);
    expect(broken.lastTickError).toMatch(/disk full/);
    expect(broken.status().pending).toBe(1);
  });

  it('a failure while recording neighbours leaves the record pending, to be redone', async () => {
    const { db, vectors, add } = await indexed();
    add('Launch note', 'The release was late because of DNS.');
    db.exec('ALTER TABLE record_neighbors RENAME TO record_neighbors_hidden'); // neighbours fail
    expect(await vectors.tick()).toBe(0);
    expect(vectors.lastTickError).toBeTruthy();
    expect(vectors.status()).toMatchObject({ pending: 1, chunks: 0 }); // vectors rolled back too
    db.exec('ALTER TABLE record_neighbors_hidden RENAME TO record_neighbors');
    expect(await vectors.tick()).toBe(1);
    expect(vectors.status().pending).toBe(0);
  });

  it('stays keyword-only when the model fails to load', async () => {
    const { db } = makeDeps();
    const vectors = new VectorIndex(db, { vectorMinSim: 0.5 });
    await vectors.start(async () => {
      throw new Error('model missing');
    });
    expect(vectors.status()).toMatchObject({ state: 'error', error: 'Error: model missing' });
    expect(await vectors.nearest('anything')).toEqual([]);
  });
});
