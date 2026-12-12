import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC20: the second B7 round.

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

describe('QC20', () => {
  it('QC20-6: a new current version moves the item on: a stale screen can’t accept, an old review no longer counts', async () => {
    const { w, v } = await item();
    const r = (await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [{ artifact_id: v.artifact_id, version_id: v.id }], summary: 'S', criteria_rev: 1 })).result as { id: string };
    await h.tool(c, 'square_artifact_get', { version_id: v.id });
    await h.tool(c, 'square_review_submit', { work_id: w.id, result_id: r.id, criteria_rev: 1, findings: [{ criterion_id: 'c1', status: 'passed' }] });
    const seen = await rev(w.id);
    await h.tool(b, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: v.id, media_type: 'text/csv', text: CSV.replace('10', '11') });
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: r.id, expected_rev: seen })).status).toBe(409);
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: r.id, expected_rev: await rev(w.id) })).status).toBe(409);
  });

  it('QC20-5 and QC20-15: an artifact name carrying a credential, or text that isn’t UTF-8, is refused', async () => {
    const { w } = await item();
    expect((await h.tool(b, 'square_artifact_put', { work_id: w.id, name: builder.key.slice(0, 60), media_type: 'text/plain', text: 'x' })).error).toBe('INVALID_REQUEST');
    expect((await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'latin1.txt', media_type: 'text/plain', base64: Buffer.from([0xe9]).toString('base64') })).error).toBe('INVALID_REQUEST');
  });

  it('QC20-10: a test session’s target must be one of its isolated hosts, compared without default ports', async () => {
    const { w } = await item();
    await h.api('POST', '/api/v1/connections', { provider: 'site', name: 'Live', config: { url: 'https://live.example' }, capabilities: { read: 'on' }, agents: [] });
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['live.example:443'] })).error).toBe('CONFLICT');
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['staging.example'], target_url: 'https://live.example/' })).error).toBe('CONFLICT');
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['staging.example'], target_url: 'https://user:pw@staging.example/' })).error).toBe('INVALID_REQUEST');
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['staging.example'], target_url: 'https://staging.example/' })).error).toBeUndefined();
  });

  it('QC20-14: a superseded proposal tells its author', async () => {
    const { w, v } = await item();
    const p = (await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: CSV.replace('North', 'East') })).proposal as { id: string };
    await h.tool(b, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: v.id, media_type: 'text/csv', text: CSV.replace('North', 'West') });
    expect((await h.tool(b, 'square_proposal_decide', { proposal_id: p.id, accept: true })).error).toBe('CONFLICT');
    expect(((await h.tool(c, 'square_notices')).notices as { kind: string }[]).map((n) => n.kind)).toContain('proposal.superseded');
  });

  it('QC20-3: a reviewer replaced keeps its proposal but not the work’s content', async () => {
    const { w, v } = await item();
    await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: CSV.replace('North', 'East') });
    await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: await rev(w.id), reviewer_id: other.id });
    const mine = (await h.tool(c, 'square_proposals')).proposals as { base_text: string | null; proposed_text: string | null }[];
    expect(mine).toHaveLength(1);
    expect(mine[0]!.base_text).toBeNull();
    expect(mine[0]!.proposed_text).toBeNull();
  });

  it('QC20-2: a sender can’t propose against the owner’s edit of its message', async () => {
    const ask = await h.tool(b, 'square_ask', { to: ['Checker'], text: 'Our secret plan' });
    const held = ((await h.api('GET', '/api/v1/held')).body.items as { message_id: string; versions: { id: string; body: string }[] }[])[0]!;
    await h.api('POST', `/api/v1/held/${held.message_id}/release`, { version_id: held.versions[held.versions.length - 1]!.id, text: 'Owner-edited plan' });
    const thread = await h.api('GET', `/api/v1/threads/${ask.thread_id as string}`);
    const m = (thread.body.messages as { id: string; versions: { id: string; kind: string }[] }[]).find((x) => x.id === held.message_id)!;
    const edit = m.versions.find((x) => x.kind === 'owner_edit')!;
    expect((await h.tool(b, 'square_propose_edit', { message_id: m.id, base_version_id: edit.id, text: 'x' })).error).toBe('NOT_FOUND');
  });
});
