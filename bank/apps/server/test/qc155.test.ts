import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { proposeMetadata } from '../src/context.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps } from './helpers.js';

function setup() {
  const { db, config } = makeDeps();
  config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q155-'));
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', reviewState: 'confirmed' });
  return { db, config, note };
}

describe('QC155', () => {
  it('purging a record removes proposals that relate another record to it', () => {
    const { db, config, note } = setup();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const a = note('Roadmap', 'The roadmap.');
    const b = note('Zebracorp deal', 'Zebracorp pays 2m.');
    const out = proposeMetadata(db, app, a, { related: [{ record_id: b, relation: 'relates_to' }], note: 'Zebracorp pays 2m, see the deal.' });
    expect(out.status).toBe('proposed');
    requestDeletion(db, [b]);
    purgeDeletions(db, config);
    expect(db.prepare('SELECT COUNT(*) AS n FROM metadata_proposals').get()).toEqual({ n: 0 });
  });

  it("an old index request with no list of its catalog's records loses its catalog when anything is purged", () => {
    const { db, config, note } = setup();
    const a = note('Secret project note', 'x');
    const w = createWorkItem(db, 'bot-index', [], false, { principal_id: 'prn_x', catalog: { projects: [{ name: 'Secret project', n: 1 }] } });
    requestDeletion(db, [a]);
    purgeDeletions(db, config);
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params).catalog).toBeNull();
  });
});
