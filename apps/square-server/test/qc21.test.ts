import fs from 'node:fs';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateHistoryKeys, writeDurableOnce } from '@tensorsquare/history';
import { harness, type Harness } from './helpers.js';
import { loadSealer } from '../src/sealed.js';

// QC21: the third B7 round.

let h: Harness;
let builder: { id: string; key: string };
let checker: { id: string; key: string };
let other: { id: string; key: string };
let b: Client;
let c: Client;

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
  checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
  other = await h.addAgent({ name: 'Other', vendor: 'xai' });
  b = await h.mcp(builder.key);
  c = await h.mcp(checker.key);
});

afterEach(async () => {
  await h.close();
});

type W = { id: string; rev: number };
const CSV = 'Region,Sales\nNorth,10\nTotal,10\n';

async function item() {
  const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['Totals reconcile'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as W;
  await h.tool(b, 'square_work_start', { work_id: w.id });
  const v = (await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'a.csv', media_type: 'text/csv', text: CSV })).version as { id: string; artifact_id: string };
  return { w, v };
}
const rev = async (id: string) => ((await h.api('GET', `/api/v1/work/${id}`)).body.work as W).rev;

describe('QC21', () => {
  it('QC21-2: taking a part away works with history unwritable; giving one does not', async () => {
    const { w } = await item();
    const append = h.sq.journal.append;
    h.sq.journal.append = () => {
      throw new Error('history.db is read-only');
    };
    try {
      expect((await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: await rev(w.id), reviewer_id: null })).status).toBe(200);
      expect((await h.tool(c, 'square_work_get', { work_id: w.id })).error).toBe('NOT_FOUND');
      expect((await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: await rev(w.id), reviewer_id: other.id })).status).not.toBe(200);
    } finally {
      h.sq.journal.append = append;
    }
  });

  it('QC21-3: a controller reassigned away and back doesnâ€™t get its old token back', async () => {
    const { w } = await item();
    const s = (await h.tool(b, 'square_workbench_start', { work_id: w.id })).session as { id: string; fencing: number };
    await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: await rev(w.id), assignee_id: other.id });
    await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: await rev(w.id), assignee_id: builder.id });
    expect((await h.tool(b, 'square_workbench_act', { session_id: s.id, fencing: s.fencing, action: 'note', text: 'late' })).error).toBe('NOT_FOUND');
  });

  it('QC21-4: a disabled authorâ€™s pending proposal ends and canâ€™t be accepted', async () => {
    const { w, v } = await item();
    const p = (await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: CSV.replace('North', 'East') })).proposal as { id: string };
    await h.api('PATCH', `/api/v1/agents/${checker.id}`, { status: 'disabled', rules_rev: await h.rulesRev(checker.id) });
    expect((await h.tool(b, 'square_proposal_decide', { proposal_id: p.id, accept: true })).error).toBeDefined();
    const work = (await h.api('GET', `/api/v1/work/${w.id}`)).body;
    expect(JSON.stringify(work)).not.toContain('East');
  });

  it('QC21-5: notices about work an agent no longer takes part in arenâ€™t delivered', async () => {
    const w = (await h.api('POST', '/api/v1/work', { title: 'Secret project', goal: 'G', criteria: ['x'], assignee_id: other.id })).body.work as W;
    await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: await rev(w.id), assignee_id: null });
    const o = await h.mcp(other.key);
    expect(JSON.stringify((await h.tool(o, 'square_notices')).notices)).not.toContain('Secret project');
  });

  it('QC21-7: a proposal list carries previews, not whole artifacts', async () => {
    const big = 'Region,Sales\n' + 'North,10\n'.repeat(1500);
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as W;
    await h.tool(b, 'square_work_start', { work_id: w.id });
    const v = (await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'a.csv', media_type: 'text/csv', text: big })).version as { id: string; artifact_id: string };
    await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: big.replace('North', 'East') });
    const list = (await h.api('GET', '/api/v1/proposals')).body.proposals as { base_text: string | null; proposed_text: string | null }[];
    expect(list).toHaveLength(1);
    expect((list[0]!.base_text ?? '').length).toBeLessThan(big.length);
    expect((list[0]!.proposed_text ?? '').length).toBeLessThan(big.length);
  });

  it('QC21-8: the current version stays visible however many alternatives follow it', async () => {
    const { w, v } = await item();
    for (let i = 0; i < 32; i++) await h.tool(c, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: 'ver_stale', media_type: 'text/csv', text: CSV + i }).catch(() => undefined);
    const got = await h.tool(c, 'square_work_get', { work_id: w.id });
    expect(JSON.stringify(got)).toContain(v.id);
  });

  it('QC21-12: a test host carrying a credential is refused, and not recorded', async () => {
    const { w } = await item();
    const res = await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: [`sk-${'a'.repeat(24)}`] });
    expect(res.error).toBe('INVALID_REQUEST');
    expect(JSON.stringify(res)).not.toContain('a'.repeat(24));
  });

  it('QC21-15: a hidden message answers a proposal exactly as an absent one', async () => {
    await h.tool(b, 'square_ask', { to: ['Checker'], text: 'Our secret plan' });
    const held = ((await h.api('GET', '/api/v1/held')).body.items as { message_id: string; versions: { id: string }[] }[])[0]!;
    const big = 'Ã©'.repeat(40000);
    const hidden = await h.tool(c, 'square_propose_edit', { message_id: held.message_id, base_version_id: held.versions[0]!.id, text: big });
    const absent = await h.tool(c, 'square_propose_edit', { message_id: 'msg_absent', base_version_id: 'ver_absent', text: big });
    expect(hidden.error).toBe(absent.error);
  });

  it('QC21-16: the work list names who it is assigned to', async () => {
    await item();
    const list = (await h.api('GET', '/api/v1/work')).body.work as { assignee_name?: string; reviewer_name?: string }[];
    expect(list[0]!.assignee_name).toBe('Builder');
    expect(list[0]!.reviewer_name).toBe('Checker');
  });
});

describe('QC21-6: key files', () => {
  it('are published once: a second writer leaves the first key in place', () => {
    const dir = fs.mkdtempSync(path.join(h.dir, 'keys-'));
    const f = path.join(dir, 'k');
    expect(writeDurableOnce(f, 'one')).toBe(true);
    expect(writeDurableOnce(f, 'two')).toBe(false);
    expect(fs.readFileSync(f, 'utf8')).toBe('one');
    expect(fs.readdirSync(dir)).toEqual(['k']);
    const a = loadOrCreateHistoryKeys(path.join(dir, 'h.json'));
    expect(loadOrCreateHistoryKeys(path.join(dir, 'h.json')).keyId).toBe(a.keyId);
  });

  it('are never replaced over what depends on them', () => {
    const dir = fs.mkdtempSync(path.join(h.dir, 'seal-'));
    expect(() => loadSealer(dir, 'square.db holds agent delivery credentials')).toThrow(/missing/);
    expect(fs.existsSync(path.join(dir, 'seal.key'))).toBe(false);
    expect(() => loadSealer(dir)).not.toThrow();
  });
});
