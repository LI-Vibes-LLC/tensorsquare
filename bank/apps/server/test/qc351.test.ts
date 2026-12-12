import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { audit } from '../src/audit.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { redactStored } from '../src/maintenance.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc351-'));
  dirs.push(d);
  return { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') };
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TOKEN = `ghp_${'Ab12'.repeat(9)}`; // a GitHub token's shape (made up)

describe('QC351-1: source patterns holding a credential', () => {
  it('are cleaned, and the source paused rather than collecting more', () => {
    const { db } = makeDeps();
    db.prepare("INSERT INTO source_rules (source, mode, include, exclude, tags, privacy, review, min_chars, updated_at) VALUES ('claude-code', 'collect', ?, ?, '[]', 'normal', 'unreviewed', 0, ?)").run(
      JSON.stringify(['work/**']),
      JSON.stringify([`secret-${TOKEN}/**`]),
      nowIso(),
    );
    redactStored(db, tmp(), { apply: true });
    const r = db.prepare("SELECT mode, include, exclude FROM source_rules WHERE source = 'claude-code'").get() as { mode: string; include: string; exclude: string };
    expect(r.exclude).not.toContain(TOKEN);
    expect(JSON.parse(r.include)).toEqual(['work/**']);
    expect(r.mode).toBe('paused');
  });
});

describe('QC351-2: logged searches quoting an earlier version of a deleted record', () => {
  it('lose their text too', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Deal', source: 'manual', bodyMd: 'The Brightwater acquisition closes on Friday.', originKind: 'owner' });
    audit(db, { actor: bot.id, action: 'memory.search', outcome: 'ok', detail: { query: 'brightwater acquisition closes', results: 1 } });
    ownerEditRecord(db, rec, { bodyMd: 'Nothing to report.', note: 'rewritten' });
    requestDeletion(db, [rec]);
    purgeDeletions(db, tmp());
    expect((db.prepare("SELECT json_extract(detail, '$.query') AS q FROM audit_log WHERE action = 'memory.search'").get() as { q: string }).q).toBe('[removed with a deleted record]');
  });
});
