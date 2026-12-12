import { describe, expect, it } from 'vitest';
import { ingestBatch } from '../src/ingest.js';
import { getRecord, ingestSourceItem } from '../src/records.js';
import { findSecrets, redactJoined } from '../src/secrets.js';
import { makeDeps } from './helpers.js';

describe('QC329: a credential split between the title and the text', () => {
  it('is redacted at ingest; the title kept where it can be', () => {
    const { db, config } = makeDeps();
    const [r] = ingestBatch(db, config, JSON.stringify({ source: 'claude-code', source_ref: 'split/1', type: 'note', title: 'DB_PASSWORD =', body_md: '"TestOnly42!AB"\n\nMore notes.' }), 'claude-code');
    const rec = getRecord(db, r!.record_id!)!;
    expect(`${rec.title}\n${rec.body_md}`).not.toContain('TestOnly42!AB');
    expect(findSecrets(`${rec.title}\n${rec.body_md}`)).toEqual([]);
    expect(rec.body_md).toContain('More notes.');
  });

  it('is redacted for any source (records.ts ingestSourceItem), and a clean pair is left as it is', () => {
    const { db } = makeDeps();
    const out = ingestSourceItem(db, { source: 'gdrive', sourceRef: 'f1', type: 'document', title: 'api_key:', bodyMd: '"sk_test_abcdefghijklmnop1234"\n\nThe doc.' });
    const rec = getRecord(db, out.recordId)!;
    expect(`${rec.title}\n${rec.body_md}`).not.toContain('sk_test_abcdefghijklmnop1234');
    expect(redactJoined('Launch plan', 'Launch is in May.')).toEqual({ title: 'Launch plan', body: 'Launch is in May.', count: 0 });
  });
});
