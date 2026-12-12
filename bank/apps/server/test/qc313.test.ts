import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, ingestSourceItem, insertRecord } from '../src/records.js';
import { createWorkItem, nextWork } from '../src/work.js';
import { backfillEscapedReferences } from '../src/db/migrations.js';
import { saveMemory } from '../src/memory.js';
import { findSecrets, redactSecrets } from '../src/secrets.js';
import { callsUncitedTool, recordIdsIn } from '../src/textrefs.js';
import { createProfile, recordDrafts, recordPosted } from '../src/voice.js';
import { nulFreeJson } from '../src/util.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('QC313-2: text holding a NUL character', () => {
  it('is stored without it, so work is given all of it', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch\u0000 plan', source: 'manual', bodyMd: 'before\u0000after the launch.', originKind: 'owner', reviewState: 'confirmed' });
    expect(getRecord(db, id)).toMatchObject({ title: 'Launch plan', body_md: 'beforeafter the launch.' });
    expect(db.prepare('SELECT length(body_md) AS n FROM records WHERE id = ?').get(id)).toEqual({ n: 'beforeafter the launch.'.length });
    const ingested = ingestSourceItem(db, { source: 'codex', sourceRef: 'n1', type: 'conversation', title: 'Chat', bodyMd: 'one\u0000two' }).recordId;
    expect(getRecord(db, ingested)!.body_md).toBe('onetwo');
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE instr(CAST(body_md AS BLOB), x'00') > 0").get()).toEqual({ n: 0 });
    const app = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    createWorkItem(db, 'summarize', [id]);
    const items = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: app }).items;
    expect(JSON.stringify(items)).toContain('beforeafter the launch.');
  });

  it('QC314-1: is checked as it will be stored, so a NUL can hide neither a credential nor a citation', () => {
    const { db } = makeDeps();
    const token = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const split = `gh\u0000${token.slice(2)}`;
    expect(findSecrets(`key ${split}`).length).toBeGreaterThan(0);
    expect(redactSecrets(`key ${split}`).text).not.toContain('\u0000');
    expect(redactSecrets(`key ${split}`).count).toBe(1);
    const target = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary bands', source: 'manual', bodyMd: 'Private.', originKind: 'owner', tags: ['sensitive'] });
    const hidden = `[rec_\u0000${target.slice(4)}]`;
    expect(recordIdsIn(hidden)).toContain(target);
    expect(JSON.parse(JSON.stringify({ t: `a\u0000b` }), nulFreeJson)).toEqual({ t: 'ab' });
    const app = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    expect(saveMemory(db, app, { title: 'Keys', content_md: `The key is ${split}.` })).toMatchObject({ status: 'rejected' });
    // A bot that may not read the sensitive record can't cite it by splitting its id.
    const bot = getPrincipal(db, createPrincipal(db, { kind: 'agent', name: 'Fenna' }).id)!;
    const out = saveMemory(db, bot, { title: 'Bands', content_md: `See ${hidden}.` });
    if (out.status === 'saved') {
      expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(out.record_id, target)).toBeTruthy();
    } else {
      expect(out.status).toBe('rejected');
    }
  });

  it('QC314-2: text read again after the repair gains the citations it names', () => {
    const { db } = makeDeps();
    const target = insertRecord(db, { kind: 'source', type: 'note', title: 'Target', source: 'manual', bodyMd: 'Target.', originKind: 'owner' });
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'codex', bodyMd: `It cites [${target}].`, originKind: 'owner' });
    db.prepare("DELETE FROM edges WHERE src_id = ? AND rel = 'cites'").run(src); // as if a NUL had hidden it
    backfillEscapedReferences(db, { everything: true });
    expect(db.prepare("SELECT origin FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(src, target)).toEqual({ origin: 'source' });
  });

  it('QC315-1: a NUL written as an escape splits no reference', () => {
    const id = 'rec_0123456789abcdefghjkmnpqrs';
    expect(recordIdsIn(`{"x":"rec_\\u0000${id.slice(4)}"}`)).toContain(id);
    expect(recordIdsIn(`{"m":"{\\"t\\":\\"rec_\\\\u0000${id.slice(4)}\\"}"}`)).toContain(id);
    expect(callsUncitedTool('{"name":"tensorbank_\\u0000people"}')).toBe(true);
  });

  it('QC315-2: posted text and drafts are checked as stored, links dropped', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    const joined = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8https://example.invalid';
    const out = recordPosted(db, app, tom, { items: [{ channel: 'x-post', text: `My key ${joined}` }] });
    expect(out.items[0]).toMatchObject({ status: 'error' });
    expect(recordDrafts(db, app, tom, { drafts: [{ draft_key: 'D-1', channel: 'x-post', text: `My key ${joined}` }] })[0]).toMatchObject({ status: 'error' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_items').get()).toEqual({ n: 0 });
  });
});