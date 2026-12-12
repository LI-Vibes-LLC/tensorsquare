import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { scheduleBriefs } from '../src/digests.js';
import { ingestSourceItem, insertRecord } from '../src/records.js';
import { checkWatches, createWatch } from '../src/watches.js';
import { makeDeps } from './helpers.js';

describe('QC152', () => {
  it("a watch hit keeps no record title, and a deleted record's hits go", async () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q152-'));
    createWatch(db, { question: 'Acme renewal' });
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'w1', type: 'note', title: 'Acme renewal with Zebracorp', bodyMd: 'Acme renewal terms.' }).recordId;
    await checkWatches(db);
    const v = db.prepare('SELECT version FROM watch_hits WHERE record_id = ?').get(id) as { version: string };
    expect(v.version).toMatch(/^[0-9a-f]{64}$/);
    requestDeletion(db, [id]);
    purgeDeletions(db, config);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_hits WHERE record_id = ?').get(id)).toEqual({ n: 0 });
  });

  it("a project brief takes the changed record, not its stale digest", () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Orbit plan', source: 'manual', bodyMd: 'Plan v2.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Orbit pricing', source: 'manual', bodyMd: 'Pricing.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const dig = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest: Orbit plan', source: 'chatgpt', bodyMd: `Plan v1 [${src}]`, originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, dig);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(dig);
    expect(scheduleBriefs(db)).toHaveLength(1);
    const row = db.prepare("SELECT input_record_ids FROM work_items WHERE task = 'brief'").get() as { input_record_ids: string };
    expect((JSON.parse(row.input_record_ids) as string[]).sort()).toEqual([src, other].sort());
  });
});
