import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC19: the first B7 round.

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

type W = { id: string; rev: number; criteria: { id: string }[] };
const CSV = 'Region,Sales\nNorth,10\nSouth,5\nTotal,15\n';

async function withResult(csv = CSV) {
  const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['Totals reconcile'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as W;
  await h.tool(b, 'square_work_start', { work_id: w.id });
  const v = (await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'a.csv', media_type: 'text/csv', text: csv })).version as { id: string; artifact_id: string };
  const r = (await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [{ artifact_id: v.artifact_id, version_id: v.id }], summary: 'S', criteria_rev: 1 })).result as { id: string };
  return { w, v, r };
}
const get = async (id: string) => (await h.api('GET', `/api/v1/work/${id}`)).body.work as W & { artifacts: { versions: { id: string; proposed: number }[] }[] };

describe('QC19', () => {
  it('QC19-4: inspecting isn’t reading: a review still needs the bytes read', async () => {
    const { w, v, r } = await withResult();
    await h.tool(c, 'square_artifact_inspect', { version_id: v.id });
    expect((await h.tool(c, 'square_review_submit', { work_id: w.id, result_id: r.id, criteria_rev: 1, findings: [{ criterion_id: 'c1', status: 'passed' }] })).error).toBe('CONFLICT');
  });

  it('QC19-5: a new reviewer means the old one’s pass no longer counts', async () => {
    const { w, v, r } = await withResult();
    await h.tool(c, 'square_artifact_get', { version_id: v.id });
    await h.tool(c, 'square_review_submit', { work_id: w.id, result_id: r.id, criteria_rev: 1, findings: [{ criterion_id: 'c1', status: 'passed' }] });
    const cur = await get(w.id);
    const changed = (await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: cur.rev, reviewer_id: other.id })).body.work as W;
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: r.id, expected_rev: changed.rev })).status).toBe(409);
  });

  it('QC19-19: a stale acceptance is refused and never recorded as accepted', async () => {
    const { w, v, r } = await withResult();
    await h.tool(c, 'square_artifact_get', { version_id: v.id });
    await h.tool(c, 'square_review_submit', { work_id: w.id, result_id: r.id, criteria_rev: 1, findings: [{ criterion_id: 'c1', status: 'passed' }] });
    const cur = await get(w.id);
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: r.id, expected_rev: cur.rev - 1 })).status).toBe(409);
    expect(h.sq.journal.list({ limit: 200 }).map((e) => e.type)).not.toContain('work.accepted');
  });

  it('QC19-14: a version made from an old parent is kept as an alternative', async () => {
    const { w, v } = await withResult();
    await h.tool(b, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: v.id, media_type: 'text/csv', text: CSV.replace('North', 'East') });
    const late = await h.tool(b, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: v.id, media_type: 'text/csv', text: CSV.replace('North', 'West') });
    expect(late.error).toBe('CONFLICT');
    const versions = (await get(w.id)).artifacts[0]!.versions;
    expect(versions.filter((x) => x.proposed === 2)).toHaveLength(1);
  });

  it('QC19-20: several total rows are reported unchecked, not passed', async () => {
    const { v } = await withResult('Region,Sales\nA,10\nTotal,10\nB,5\nGrand Total,999\n');
    const ins = (await h.tool(c, 'square_artifact_inspect', { version_id: v.id })).inspection as { checks: { name: string; status: string }[] };
    expect(ins.checks.find((x) => x.name === 'totals')?.status).toBe('unavailable');
  });

  it('QC19-12 and QC19-11: hand-overs need the current token; a disabled controller loses control for good', async () => {
    const { w } = await withResult();
    const s = (await h.tool(b, 'square_workbench_start', { work_id: w.id, observers: [checker.id] })).session as { id: string; fencing: number };
    expect((await h.tool(b, 'square_workbench_handover', { session_id: s.id, to: checker.id, fencing: s.fencing + 5 })).error).toBe('FORBIDDEN');
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'disabled' });
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'active' });
    const b2 = await h.mcp(builder.key);
    expect((await h.tool(b2, 'square_workbench_act', { session_id: s.id, fencing: s.fencing, action: 'note', text: 'x' })).error).toBeDefined();
  });

  it('QC19-6: a note carrying a credential isn’t kept', async () => {
    const { w } = await withResult();
    const s = (await h.tool(b, 'square_workbench_start', { work_id: w.id })).session as { id: string; fencing: number };
    expect((await h.tool(b, 'square_workbench_act', { session_id: s.id, fencing: s.fencing, action: 'note', text: `key ${builder.key}` })).error).toBe('INVALID_REQUEST');
  });

  it('QC19-7: nothing of the Workbench reaches an agent while paused', async () => {
    const { w } = await withResult();
    const s = (await h.tool(b, 'square_workbench_start', { work_id: w.id })).session as { id: string };
    await h.api('POST', '/api/v1/pause', { paused: true });
    expect((await h.tool(b, 'square_workbench_observe', { session_id: s.id })).error).toBe('PAUSED');
    expect((await h.tool(b, 'square_notices')).error).toBe('PAUSED');
  });

  it('QC19-3: a proposal can’t be made against a version the agent wasn’t given', async () => {
    // A message to the checker held for review (cross-vendor ask from the builder).
    const ask = await h.tool(b, 'square_ask', { to: ['Checker'], text: 'secret plan' });
    const msgId = (ask.message_id ?? (ask.deliveries as { message_id: string }[] | undefined)?.[0]?.message_id) as string;
    const thread = await h.api('GET', `/api/v1/threads/${ask.thread_id as string}`);
    const m = (thread.body.messages as { id: string; versions: { id: string }[] }[]).find((x) => x.id === msgId) ?? (thread.body.messages as { id: string; versions: { id: string }[] }[])[0]!;
    const r = await h.tool(c, 'square_propose_edit', { message_id: m.id, base_version_id: m.versions[0]!.id, text: 'edit' });
    expect(r.error).toBe('NOT_FOUND');
  });

  it('QC19-21: listing by state finds older items', async () => {
    const { w } = await withResult();
    const r = await h.api('GET', '/api/v1/work?state=under_review');
    expect((r.body.work as { id: string }[]).map((x) => x.id)).toContain(w.id);
  });
});
