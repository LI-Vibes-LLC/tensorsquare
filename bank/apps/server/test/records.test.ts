import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readArtifact, storeArtifact } from '../src/artifacts.js';
import { clearFixtures, seedFixtures } from '../src/fixtures.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { presetPolicy } from '../src/agents.js';
import { readable } from '../src/memory.js';
import { addEdge, applySourceProjectTo, getRecord, ingestSourceItem, insertRecord, ownerEditRecord, setReviewState, supersedeRecord } from '../src/records.js';
import { toIndexText } from '../src/search/index-text.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const item = (body: string, extra: Record<string, unknown> = {}) => ({
  source: 'claude-code',
  sourceRef: 'session-1/msg-1',
  type: 'conversation',
  title: 'Deploy notes',
  bodyMd: body,
  ...extra,
});

describe('three-layer records', () => {
  it('creates revision 1 and an index entry on insert', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Hello', source: 'manual', bodyMd: '# Heading\nBody text', originKind: 'owner' });
    const r = getRecord(db, id)!;
    expect(r).toMatchObject({ revision_count: 1, processing_state: 'ready', lifecycle_state: 'active' });
    const rev = db.prepare('SELECT * FROM revisions WHERE id = ?').get(r.current_revision_id) as { seq: number; origin_kind: string };
    expect(rev).toMatchObject({ seq: 1, origin_kind: 'owner' });
    const doc = db.prepare('SELECT indexed_sha256 FROM search_docs WHERE record_id = ?').get(id) as { indexed_sha256: string };
    expect(doc.indexed_sha256).toBe(r.body_sha256);
  });

  it('ingests idempotently and turns changes into revisions', () => {
    const { db } = makeDeps();
    const a = ingestSourceItem(db, item('first version'));
    expect(a.status).toBe('created');
    expect(ingestSourceItem(db, item('first version')).status).toBe('unchanged');
    const b = ingestSourceItem(db, item('second version'));
    expect(b.status).toBe('updated');
    const r = getRecord(db, a.recordId)!;
    expect(r).toMatchObject({ body_md: 'second version', revision_count: 2 });
    expect((db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE record_id = ?').get(r.id) as { n: number }).n).toBe(2);
  });

  it('never lets a source update overwrite an owner edit', () => {
    const { db } = makeDeps();
    const { recordId } = ingestSourceItem(db, item('source text'));
    ownerEditRecord(db, recordId, { bodyMd: 'owner corrected text', note: 'fixed a typo' });
    const held = ingestSourceItem(db, item('source text v2'));
    expect(held.status).toBe('held');
    const r = getRecord(db, recordId)!;
    expect(r.body_md).toBe('owner corrected text');
    expect(r.owner_override).toBe(1);
    const revs = db.prepare('SELECT seq, origin_kind, applied FROM revisions WHERE record_id = ? ORDER BY seq').all(recordId);
    expect(revs).toEqual([
      { seq: 1, origin_kind: 'source', applied: 1 },
      { seq: 2, origin_kind: 'owner', applied: 1 },
      { seq: 3, origin_kind: 'source', applied: 0 },
    ]);
    // The same held text again is not a new revision.
    expect(ingestSourceItem(db, item('source text v2')).status).toBe('unchanged');
  });

  it('marks derived results stale when a source changes', () => {
    const { db } = makeDeps();
    const principal = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    seedFixtures(db);
    const wi = nextWork(db, pb, 1).items[0]!;
    const src = wi.records[0]!;
    const out = submitResult(db, pb, principal, {
      work_id: wi.work_id,
      playbook_version: pb.version,
      model: 'm',
      title: 'Summary',
      summary_md: `- Point. [${src.record_id}]`,
    }) as { record_id: string };
    expect(getRecord(db, out.record_id)).toMatchObject({ stale: 0, origin_kind: 'ai', review_state: 'unreviewed' });
    // A topic built on the summary goes stale with it (transitively).
    const t = '2026-01-01T00:00:00.000Z';
    db.prepare("INSERT INTO nodes (id, title, created_at, updated_at) VALUES ('nod_1', 'Topic', ?, ?)").run(t, t);
    db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES ('nod_1', ?, 'owner', ?)").run(out.record_id, t);
    // The summary's own updated_at is old: the node must be stamped with when it went stale, not that.
    db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(t, out.record_id);
    const before = new Date(Date.now() - 1000).toISOString();
    ownerEditRecord(db, src.record_id, { bodyMd: `${src.body}\n\nAn added line.` });
    expect(getRecord(db, out.record_id)!.stale).toBe(1);
    const node = db.prepare("SELECT stale, updated_at FROM nodes WHERE id = 'nod_1'").get() as { stale: number; updated_at: string };
    expect(node.stale).toBe(1);
    expect(node.updated_at >= before).toBe(true);
  });

  it('keeps tags the owner removed off, even when the source sends them again', () => {
    const { db } = makeDeps();
    const { recordId } = ingestSourceItem(db, item('text', { tags: ['public', 'deploy'] }));
    ownerEditRecord(db, recordId, { tags: ['deploy'] }); // owner removes "public"
    ingestSourceItem(db, item('text', { tags: ['public', 'deploy', 'new'] })); // unchanged text
    const tags = () => (db.prepare('SELECT tag FROM record_tags WHERE record_id = ? ORDER BY tag').all(recordId) as { tag: string }[]).map((t) => t.tag);
    expect(tags()).toEqual(['deploy', 'new']);
    ingestSourceItem(db, item('changed text', { tags: ['public'] }));
    expect(tags()).not.toContain('public');
    ownerEditRecord(db, recordId, { tags: ['deploy', 'public'] }); // re-adding lifts the exclusion
    expect(tags()).toContain('public');
  });

  it('a change of review state makes results built on the record stale', () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Owner note', source: 'manual', bodyMd: 'Launch in May.', originKind: 'owner' });
    const der = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Answer', source: 'chatgpt', bodyMd: `May. [${src}]`, originKind: 'ai' });
    addEdge(db, der, src, 'derived_from', { origin: 'system' });
    setReviewState(db, src, 'disputed');
    expect(getRecord(db, der)!.stale).toBe(1);
  });

  it('project and type corrections, and removed evidence, make results stale', () => {
    const { db } = makeDeps();
    const mk = () => {
      const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Launch in May.', originKind: 'owner', project: 'A' });
      const der = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Answer', source: 'chatgpt', bodyMd: `May. [${src}]`, originKind: 'ai' });
      addEdge(db, der, src, 'derived_from', { origin: 'system' });
      return { src, der };
    };
    const a = mk();
    ownerEditRecord(db, a.src, { project: 'B' });
    expect(getRecord(db, a.der)!.stale).toBe(1);
    const b = mk();
    ownerEditRecord(db, b.src, { type: 'decision' });
    expect(getRecord(db, b.der)!.stale).toBe(1);
    const c = mk();
    db.prepare('DELETE FROM records WHERE id = ?').run(c.src); // e.g. clearing fixtures
    expect(getRecord(db, c.der)!.stale).toBe(1);
  });

  it('records review and supersession', () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'decision', title: 'Old', source: 'manual', bodyMd: 'a', originKind: 'owner' });
    const b = insertRecord(db, { kind: 'source', type: 'decision', title: 'New', source: 'manual', bodyMd: 'b', originKind: 'owner' });
    expect(setReviewState(db, a, 'confirmed').verified_at).not.toBeNull();
    supersedeRecord(db, a, b);
    expect(getRecord(db, a)!.lifecycle_state).toBe('superseded');
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'supersedes'").get(b, a)).toEqual({ n: 1 });
  });

  it('cleans index rows when fixtures are cleared', () => {
    const { db } = makeDeps();
    seedFixtures(db);
    expect((db.prepare('SELECT COUNT(*) AS n FROM search_fts').get() as { n: number }).n).toBe(6);
    clearFixtures(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM search_fts').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM revisions').get()).toEqual({ n: 0 });
  });

  it('cascades edges when records are removed', () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'a', originKind: 'owner' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'b', originKind: 'owner' });
    addEdge(db, a, b, 'relates_to', { origin: 'owner' });
    db.prepare('DELETE FROM records WHERE id = ?').run(b);
    expect(db.prepare('SELECT COUNT(*) AS n FROM edges').get()).toEqual({ n: 0 });
  });
});

describe('artifacts (layer 1)', () => {
  it('stores originals once by content hash and verifies them on read', () => {
    const { db } = makeDeps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
    const bytes = Buffer.from('%PDF-1.7 fake');
    const a = storeArtifact(db, dir, bytes, { mime: 'application/pdf', filename: 'plan.pdf' });
    const again = storeArtifact(db, dir, bytes, { mime: 'application/pdf', filename: 'other.pdf' });
    expect(again.sha256).toBe(a.sha256);
    expect(readArtifact(dir, a).equals(bytes)).toBe(true);
    fs.chmodSync(path.join(dir, a.storage), 0o640);
    fs.writeFileSync(path.join(dir, a.storage), 'tampered');
    expect(() => readArtifact(dir, a)).toThrow(/integrity/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('citations', () => {
  it('a change to a cited record makes what cites it stale, and what is derived from that', () => {
    const { db } = makeDeps();
    const src = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'note', title: 'Pricing', bodyMd: 'Renewal is 12k.' }).recordId;
    const memo = ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: `It renews at 12k [${src}] and [rec_00000000000000000000000000].` }).recordId;
    expect(db.prepare("SELECT dst_id FROM edges WHERE src_id = ? AND rel = 'cites'").all(memo)).toEqual([{ dst_id: src }]); // unknown ids skipped
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Answer', source: 'ask', bodyMd: `12k [${memo}]`, originKind: 'ai' });
    addEdge(db, answer, memo, 'derived_from', { origin: 'system' });
    db.prepare("UPDATE records SET body_md = 'Renewal is 14k.', body_sha256 = 'x' WHERE id = ?").run(src);
    // The citing conversation is a source: never rebuilt, so not marked; the change passes through it.
    expect(getRecord(db, memo)).toMatchObject({ stale: 0, cites_changed: 0 });
    expect(getRecord(db, answer)!.stale).toBe(1);
    // Citations are add-only: a version without one keeps it (what was written from the earlier text,
    // such as a summary, still depends on it).
    ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: 'No citation now.' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND rel = 'cites'").get(memo)).toEqual({ n: 1 });
  });
});
describe('staleness through citations, on upgrade', () => {
  it('marks results depending on an already-stale record through cites (state left by the old triggers)', () => {
    const { db } = makeDeps();
    const s = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'u1', type: 'note', title: 'S', bodyMd: 'Source.' }).recordId;
    const a = insertRecord(db, { kind: 'derived', type: 'summary', title: 'A', source: 'work', bodyMd: 'Summary of S.', originKind: 'ai' });
    addEdge(db, a, s, 'derived_from', { origin: 'system' });
    const b = ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: 'u2', type: 'conversation', title: 'B', bodyMd: `Per [${a}].` }).recordId;
    const c = insertRecord(db, { kind: 'derived', type: 'answer', title: 'C', source: 'ask', bodyMd: 'From B.', originKind: 'ai' });
    addEdge(db, c, b, 'derived_from', { origin: 'system' });
    // As the old triggers left it: A stale, what depends on it through the citation still fresh.
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(a);
    db.prepare('UPDATE records SET stale = 0 WHERE id IN (?, ?)').run(b, c);
    MIGRATIONS.find((m) => m.version === 33)!.run!(db);
    expect(getRecord(db, c)!.stale).toBe(0); // migration 33 only adds edges (its triggers would revisit paths)
    MIGRATIONS.find((m) => m.version === 34)!.run!(db);
    expect(getRecord(db, c)!.stale).toBe(1);
    expect(getRecord(db, b)!.stale).toBe(0); // a source: passed through
  });
});
describe('staleness through converging citations', () => {
  it('each record is visited once: a change spreads through a dense citation graph quickly', () => {
    const { db } = makeDeps();
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      // Each record cites every earlier one: exponentially many paths from the first to the last.
      ids.push(ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: `g${i}`, type: 'conversation', title: `G${i}`, bodyMd: `Note ${i} ${ids.map((x) => `[${x}]`).join(' ')}` }).recordId);
    }
    const d = insertRecord(db, { kind: 'derived', type: 'answer', title: 'D', source: 'ask', bodyMd: 'From the last.', originKind: 'ai' });
    addEdge(db, d, ids.at(-1)!, 'derived_from', { origin: 'system' });
    const t0 = Date.now();
    db.prepare("UPDATE records SET body_md = 'Changed.', body_sha256 = 'changed' WHERE id = ?").run(ids[0]);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(getRecord(db, d)!.stale).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE kind = 'source' AND stale = 1").get()).toEqual({ n: 0 });
  });
});
describe('upgrade staleness pass over a dense mixed graph', () => {
  it('runs once with the one-pass triggers in place', () => {
    const { db } = makeDeps();
    const s = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'm0', type: 'note', title: 'S', bodyMd: 'Source.' }).recordId;
    const a = insertRecord(db, { kind: 'derived', type: 'summary', title: 'A', source: 'work', bodyMd: 'A.', originKind: 'ai' });
    addEdge(db, a, s, 'derived_from', { origin: 'system' });
    const b = ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: 'm1', type: 'conversation', title: 'B', bodyMd: `[${a}]` }).recordId;
    const f = insertRecord(db, { kind: 'derived', type: 'summary', title: 'F', source: 'work', bodyMd: 'F.', originKind: 'ai' });
    addEdge(db, f, b, 'derived_from', { origin: 'system' });
    const dense: string[] = [];
    for (let i = 0; i < 40; i++) {
      dense.push(ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: `m${i + 2}`, type: 'conversation', title: `C${i}`, bodyMd: [f, ...dense].map((x) => `[${x}]`).join(' ') }).recordId);
    }
    const last = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Z', source: 'ask', bodyMd: 'Z.', originKind: 'ai' });
    addEdge(db, last, dense.at(-1)!, 'derived_from', { origin: 'system' });
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(a);
    db.prepare('UPDATE records SET stale = 0 WHERE id <> ?').run(a); // the state before migration 32
    const t0 = Date.now();
    MIGRATIONS.find((m) => m.version === 34)!.run!(db);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(getRecord(db, f)!.stale).toBe(1);
    expect(getRecord(db, last)!.stale).toBe(1);
  });
});
describe('owner edits and citations', () => {
  it('an edit that cites a record a bot may not read hides the edited record from it at once', () => {
    const { db } = makeDeps();
    const created = createPrincipal(db, { kind: 'agent', name: 'Wren' });
    setPrincipalPolicy(db, created.id, null, JSON.stringify(presetPolicy('personal', 'Wren inbox', true, ['sensitive'])));
    const bot = getPrincipal(db, created.id)!;
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary bands', source: 'manual', bodyMd: 'Private.', originKind: 'owner', tags: ['sensitive'] });
    const open1 = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'The launch plan.', originKind: 'owner', reviewState: 'confirmed' });
    expect(readable(db, bot, open1)).toBe(true);
    ownerEditRecord(db, open1, { bodyMd: `The launch plan. Bands: private [${secret}].` });
    expect(readable(db, bot, open1)).toBe(false);
    // Removing the id but keeping the quote doesn't lift it.
    ownerEditRecord(db, open1, { bodyMd: 'The launch plan. Bands: private.' });
    expect(readable(db, bot, open1)).toBe(false);
  });
});
describe('owner edits and source projects', () => {
  it('a source update held behind an owner edit does not move the record to another project', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'p1', type: 'note', title: 'Notes', bodyMd: 'Draft.', project: 'Private' }).recordId;
    ownerEditRecord(db, id, { bodyMd: 'Owner correction with private detail.' });
    const out = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'p1', type: 'note', title: 'Notes', bodyMd: 'Replacement.', project: 'Public' });
    expect(out.status).toBe('held');
    expect(getRecord(db, id)!.project).toBe('Private');
    expect(applySourceProjectTo(db, id, 'Public')).toBe(false);
    expect(getRecord(db, id)!.project).toBe('Private');
  });
});
describe('index text (layer 3)', () => {
  it('strips markup, keeps link text, drops URLs and separates headings', () => {
    const md = [
      '# Launch plan',
      'See [the runbook](https://example.com/runbook) and <https://example.com/x>.',
      '- **Bold** item with `code_name` and snake_case_word',
      '> quoted line',
      '| a | b |',
      '|---|---|',
      '```bash',
      'deploy --prod',
      '```',
      'Cited [rec_0123456789abcdefghjkmnpqrs].',
      'Visit https://secret.example.com/path?token=abc now',
    ].join('\n');
    const t = toIndexText('**Plan** v2', md);
    expect(t.title).toBe('Plan v2');
    expect(t.headings).toBe('Launch plan');
    expect(t.body).toContain('See the runbook and');
    expect(t.body).toContain('Bold item with code_name and snake_case_word');
    expect(t.body).toContain('quoted line');
    expect(t.body).toContain('deploy --prod');
    expect(t.body).not.toMatch(/https?:|example\.com|token=abc|rec_|\*\*|\|/);
  });

  it('keeps image alt text, reference-link text and heading text; drops tags and closing #s', () => {
    const t = toIndexText('T', '## Notes on C# ##\nAn ![diagram](d.png), a [ref][1], [x] alone, [] and <b>bold</b> <i');
    expect(t.headings).toBe('Notes on C#');
    expect(t.body).toBe('An diagram, a ref, [x] alone, [] and bold <i');
  });

  it('stays linear on long lines of unclosed brackets, tags and spaces', () => {
    const t0 = Date.now();
    const spaces = ' '.repeat(400_000);
    for (const s of [
      '['.repeat(400_000),
      '[a]('.repeat(100_000),
      '![x]['.repeat(80_000),
      '<a'.repeat(200_000),
      `# x${spaces}y`,
      `# x${spaces}`,
      `intro\n${spaces}x`, // an indented line that isn't a table row
      `intro\n${spaces}`, // whitespace only
      `${spaces}|${spaces}x`,
      `|${'---|'.repeat(100_000)}x`,
      `-${spaces}x`,
      `${'- '.repeat(200_000)}x`,
      `>${' >'.repeat(200_000)}x`,
      `${'_ '.repeat(200_000)}`,
      `x${'#'.repeat(200_000)}x ${'#'.repeat(200_000)}y`,
    ]) {
      toIndexText('t', s);
    }
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('still drops table separator rows', () => {
    const t = toIndexText('t', '| a | b |\n|---|:---:|\n| 1 | 2 |').body;
    expect(t).not.toMatch(/-|:/);
    expect(t).toMatch(/^a b\n+1 2$/);
    expect(toIndexText('t', '---|---\nx').body).toBe('x');
  });
});
