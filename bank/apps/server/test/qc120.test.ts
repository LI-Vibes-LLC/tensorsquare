import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allowReimport, purgeDeletions, releasedFor, requestDeletion } from '../src/deletion.js';
import { ingestSourceItem, ownerEditRecord } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

describe('QC120', () => {
  it('a session allowed back in is listed for its collector until the source sends it again', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc120-a-');
    config.backupsDir = tmp('tb-qc120-b-');
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 's1', type: 'conversation', title: 'Talk', bodyMd: 'Talk.' }).recordId;
    requestDeletion(db, [id]);
    purgeDeletions(db, config);
    allowReimport(db, id);
    expect(releasedFor(db, 'codex')).toEqual([id]);
    ingestSourceItem(db, { source: 'codex', sourceRef: 's1', type: 'conversation', title: 'Talk', bodyMd: 'Talk.' });
    expect(releasedFor(db, 'codex')).toEqual([]);
  });

  it("as-of freshness doesn't take a calendar event's start as its creation", () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/e2', type: 'event', title: 'Offsite', bodyMd: 'Offsite.', sourceCreatedAt: ahead(10) }).recordId;
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(20), id);
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(20), id);
    ownerEditRecord(db, id, { bodyMd: 'Offsite, my notes.' });
    const hit = searchRecords(db, { q: 'offsite', asOf: ago(5).slice(0, 10) }).items[0]!;
    expect(hit.freshness_uncertain).toBe(true);
  });
});