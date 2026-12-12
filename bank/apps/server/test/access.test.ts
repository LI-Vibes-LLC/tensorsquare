import { describe, expect, it } from 'vitest';
import { accessReport, recordReaders } from '../src/access.js';
import { audit } from '../src/audit.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('access report', () => {
  it('counts each connection\'s searches and reads, finds unusual activity, and lists who read a record', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Wren' });
    const app = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const s = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary bands', source: 'manual', bodyMd: 'Private.', originKind: 'owner', tags: ['sensitive'] });
    const o = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch.', originKind: 'owner' });
    audit(db, { actor: bot.id, action: 'memory.search', outcome: 'ok', detail: { query: 'salary', results: 1 } });
    audit(db, { actor: bot.id, action: 'memory.fetch', target: s, outcome: 'ok' });
    for (let i = 0; i < 3; i++) audit(db, { actor: bot.id, action: 'memory.fetch', target: 'rec_00000000000000000000000000', outcome: 'denied' });
    for (let i = 0; i < 25; i++) audit(db, { actor: app.id, action: 'memory.fetch', target: o, outcome: 'ok' });
    const r = accessReport(db, 7);
    const wren = r.connections.find((c) => c.name === 'Wren')!;
    expect(wren).toMatchObject({ searches: 1, reads: 1, denied: 3, sensitive_reads: 1, distinct_records: 1 });
    expect(wren.recent_queries[0]).toMatchObject({ query: 'salary', results: 1 });
    expect(r.alerts.map((a) => a.title)).toEqual(expect.arrayContaining(['Wren was refused 3 reads', 'Wren read 1 record tagged sensitive', 'ChatGPT read 25 records today']));
    expect(recordReaders(db, o)).toEqual([expect.objectContaining({ name: 'ChatGPT', reads: 25 })]);
  });
});