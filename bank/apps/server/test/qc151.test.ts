import { describe, expect, it } from 'vitest';
import { BRIEFING_TASK, scheduleBriefings } from '../src/briefings.js';
import { buildContextPack, packText } from '../src/context.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { ingestSourceItem, insertRecord } from '../src/records.js';
import { checkWatches, createWatch } from '../src/watches.js';
import { makeDeps } from './helpers.js';

describe('QC151', () => {
  it("a long record's stale digest gives way to the changed record in the briefing", () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Long notes', source: 'manual', bodyMd: 'Long. '.repeat(4000), originKind: 'owner', reviewState: 'confirmed' });
    const dig = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `Short [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, dig);
    db.prepare("UPDATE records SET stale = 1 WHERE id = ?").run(dig);
    db.prepare("UPDATE records SET updated_at = '2026-10-20T08:00:00.000Z' WHERE id = ?").run(src);
    scheduleBriefings(db, new Date('2026-10-20T11:00:00Z'));
    const row = db.prepare("SELECT input_record_ids FROM work_items WHERE task = ? AND json_extract(params, '$.kind') = 'morning'").get(BRIEFING_TASK) as { input_record_ids: string };
    expect(JSON.parse(row.input_record_ids)).toEqual([src]);
  });

  it('a context pack says when a derived record is stale', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const fact = insertRecord(db, { kind: 'derived', type: 'fact', title: 'Launch date', source: 'chatgpt', bodyMd: 'The launch is on 3 November.', originKind: 'ai', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(fact);
    const pack = await buildContextPack(db, app, { task: 'launch' });
    expect(pack.items.find((i) => i.record_id === fact)?.stale).toBe(true);
    expect(packText(pack)).toContain('STALE: its sources changed since it was written');
  });

  it('a watch counts a title-only correction as new', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal' });
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 't1', type: 'note', title: 'Acme renewal due November 1', bodyMd: 'Acme renewal terms.' }).recordId;
    expect(await checkWatches(db)).toBe(1);
    db.prepare("UPDATE watch_hits SET found_at = '2026-01-01T00:00:00.000Z'").run();
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 't1', type: 'note', title: 'Acme renewal due November 5', bodyMd: 'Acme renewal terms.' });
    expect(await checkWatches(db)).toBe(1);
    expect(db.prepare("SELECT record_id FROM watch_hits WHERE watch_id = ? AND found_at > '2026-02-01'").all(w.id)).toEqual([{ record_id: id }]);
  });
});
