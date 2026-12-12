import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderIssue } from '../src/github.js';
import { ingestBatch } from '../src/ingest.js';
import { recordIdsIn } from '../src/records.js';
import { redactSecrets } from '../src/secrets.js';
import { makeDeps } from './helpers.js';

const ID = 'rec_01k8z3abcdefghjkmnpqrstvwx';

describe('QC round 101', () => {
  it('a quoted password goes whole even when a narrower rule matches its start', () => {
    for (const s of [String.raw`DB_PASSWORD='Abc123456789\privateTail'`, `DB_PASSWORD="Abc123456789 private tail"`, `token: "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 tail"`]) {
      const out = redactSecrets(s).text;
      expect(out, s).not.toMatch(/privateTail|private tail| tail"/);
    }
  });

  it('a JSON-escaped shell password with an escaped quote inside goes whole', () => {
    const raw = String.raw`{"cmd":"DB_PASSWORD=\"p\\\"ass\" ./run"}`;
    const out = redactSecrets(raw).text;
    expect(out).toContain('[REDACTED:');
    expect(out).not.toContain('ass\\');
    expect(out).not.toMatch(/p\\\\\\"ass/);
  });

  it('GitHub cites what the thread names before redaction', () => {
    const doc = renderIssue('a/b', { number: 1, title: 'T', body: `{"password":"x ${ID}"} then the copied text` }, []);
    expect(recordIdsIn(doc.full)).toContain(ID);
  });

  it('only a complete manifest from the collector clears an overflow', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc101-'));
    try {
      const item = (extra: Record<string, unknown>) =>
        JSON.stringify({ source: 'claude-code', source_ref: 's1', type: 'conversation', title: 'S', body_md: 'Text.', tags: ['lineage-incomplete'], source_modified_at: new Date().toISOString(), original_b64: Buffer.from('{"a":1}\n').toString('base64'), original_mime: 'application/x-ndjson', ...extra });
      const [r] = ingestBatch(db, config, item({}), 'claude-code');
      const id = (r as { record_id: string }).record_id;
      expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ?").all(id)).toEqual([{ reason: 'overflow' }]);
      ingestBatch(db, config, item({ tags: [], refs: [], refs_complete: false, source_modified_at: new Date(Date.now() + 1000).toISOString() }), 'claude-code');
      expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ?").all(id)).toEqual([{ reason: 'overflow' }]);
      ingestBatch(db, config, item({ tags: [], refs: [ID], refs_complete: true, source_modified_at: new Date(Date.now() + 2000).toISOString() }), 'claude-code');
      expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ? AND reason = 'overflow'").all(id)).toEqual([]);
    } finally {
      fs.rmSync(config.artifactsDir, { recursive: true, force: true });
    }
  });
});