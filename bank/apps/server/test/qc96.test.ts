import { describe, expect, it } from 'vitest';
import { readFilter } from '../src/agents.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { ingestSourceItem, insertRecord, resolveUnresolved } from '../src/records.js';
import { createWorkItem, nextWork, pendingCount, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('QC round 96', () => {
  it('a source naming a record that does not exist is restricted until it does', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const ghost = 'rec_01k8z3abcdefghjkmnpqrstvwx';
    const id = ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: `Fetched "id": "${ghost}": private numbers.` }).recordId;
    const f = readFilter(app);
    const visible = () => !!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${f.sql}`).get(id, ...f.args);
    expect(visible()).toBe(false);
    // The record appears (a backup restored, say): the reference resolves and becomes a dependency.
    db.prepare("INSERT INTO records (id, kind, type, title, source, body_md, body_sha256, origin_kind, review_state, created_at, updated_at, observed_at) VALUES (?, 'source', 'note', 'Finance', 'manual', 'Private numbers.', 'x', 'owner', 'confirmed', ?, ?, ?)").run(ghost, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    expect(resolveUnresolved(db)).toBe(1);
    expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(id, ghost)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM lineage_pending WHERE record_id = ?').get(id)).toBeUndefined();
  });

  it('a work result naming an outside record in a commitment or person field is refused', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'I will send the report by Friday.', originKind: 'owner', reviewState: 'confirmed' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Other.', originKind: 'owner', reviewState: 'confirmed' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'commitments');
    const w = createWorkItem(db, 'commitments', [rec]);
    const out = submitResult(db, pb, app, {
      work_id: w,
      playbook_version: pb.version,
      model: 'm',
      title: 'Commitments',
      summary_md: `- Report by Friday. [${rec}]`,
      items: [{ kind: 'commitment', text: `Send the report (see ${other})`, quote: 'I will send the report by Friday.' }],
      people: [],
    });
    expect(out).toMatchObject({ status: 'rejected', errors: expect.arrayContaining(["A record id in the result is not one of this work item's records."]) });
  });

  it('memory imports are for ChatGPT connections only', () => {
    const { db } = makeDeps();
    const claude = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Claude Code' }).id)!;
    const chat = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    createWorkItem(db, 'memory-import', [], false, { project: null });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'memory-import');
    expect(pendingCount(db, 'memory-import', claude)).toBe(0);
    expect(nextWork(db, pb, 1, { principal: claude }).items).toEqual([]);
    expect(pendingCount(db, 'memory-import', chat)).toBe(1);
  });
});