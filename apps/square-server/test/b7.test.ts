import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import { harness, type Harness } from './helpers.js';

// B7: the work layer, proposals and the Workbench (v0.2.1 AC-01, 05, 06, 13, 14, 15; spec AC-S16).

let h: Harness;
let builder: { id: string; key: string };
let checker: { id: string; key: string };
let b: Client;
let c: Client;

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
  checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
  b = await h.mcp(builder.key);
  c = await h.mcp(checker.key);
});

afterEach(async () => {
  await h.close();
});

type W = { id: string; rev: number; state: string; criteria_rev: number; criteria: { id: string }[]; results: { id: string }[]; accepted_result_id: string | null };

const newWork = async (criteria = ['Totals reconcile', 'Has a title row']): Promise<W> => {
  const r = await h.api('POST', '/api/v1/work', { title: 'Q3 report', goal: 'Summarise Q3 sales as a CSV', criteria, assignee_id: builder.id, reviewer_id: checker.id });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.work as W;
};
const get = async (id: string) => (await h.api('GET', `/api/v1/work/${id}`)).body.work as W;
const GOOD = 'Region,Sales\nNorth,10\nSouth,5\nTotal,15\n';
const BAD = 'Region,Sales\nNorth,10\nSouth,5\nTotal,16\n';

async function produce(w: W, csv = GOOD) {
  await h.tool(b, 'square_work_start', { work_id: w.id });
  const put = await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'sales.csv', media_type: 'text/csv', text: csv });
  const v = put.version as { id: string; artifact_id: string };
  const res = await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [{ artifact_id: v.artifact_id, version_id: v.id }], summary: 'Done', criteria_rev: (await get(w.id)).criteria_rev, idempotency_key: 'r1' });
  return { v, result: res.result as { id: string } };
}

async function review(w: W, resultId: string, versionId: string, statuses: string[]) {
  await h.tool(c, 'square_artifact_get', { version_id: versionId });
  const cur = await get(w.id);
  return h.tool(c, 'square_review_submit', { work_id: w.id, result_id: resultId, criteria_rev: cur.criteria_rev, findings: cur.criteria.map((cr, i) => ({ criterion_id: cr.id, status: statuses[i] ?? 'passed', explanation: 'checked' })) });
}

describe('B7: work items', () => {
  it('AC-01: one agent builds, another reviews independently, the owner accepts, and the export reads', async () => {
    const w = await newWork();
    const { v, result } = await produce(w);
    // The builder can't review its own work; the reviewer must read the bytes first.
    expect((await h.tool(b, 'square_review_submit', { work_id: w.id, result_id: result.id, criteria_rev: 1, findings: [] })).error).toBe('FORBIDDEN');
    expect((await h.tool(c, 'square_review_submit', { work_id: w.id, result_id: result.id, criteria_rev: 1, findings: [{ criterion_id: 'c1', status: 'passed' }, { criterion_id: 'c2', status: 'passed' }] })).error).toBe('CONFLICT');
    const inspected = await h.tool(c, 'square_artifact_inspect', { version_id: v.id });
    expect((inspected.inspection as { checks: { status: string }[] }).checks.every((x) => x.status === 'passed')).toBe(true);
    const rv = await review(w, result.id, v.id, ['passed', 'passed']);
    expect(rv).toMatchObject({ state: 'under_review', review: { verdict: 'passed' } });
    // An agent never accepts; the owner does, by expected revision.
    const cur = await get(w.id);
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: result.id, expected_rev: cur.rev - 1 })).status).toBe(409);
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: result.id, expected_rev: cur.rev })).body.work).toMatchObject({ state: 'accepted', accepted_result_id: result.id });
    const ex = await h.api('GET', `/api/v1/work/${w.id}/export`);
    expect(ex.body).toMatchObject({ format: 'tensorsquare-work-export/1' });
    expect(JSON.stringify(ex.body)).toContain('work.accepted');
    // Notices reached the agents.
    expect(((await h.tool(b, 'square_notices')).notices as { kind: string }[]).map((n) => n.kind)).toEqual(expect.arrayContaining(['work.assigned', 'work.accepted']));
  });

  it('AC-15: a seeded defect (a wrong total) is found and requests changes; a failure is never outvoted', async () => {
    const w = await newWork();
    const { v, result } = await produce(w, BAD);
    const ins = (await h.tool(c, 'square_artifact_inspect', { version_id: v.id })).inspection as { checks: { name: string; status: string }[] };
    expect(ins.checks.find((x) => x.name.startsWith('total'))?.status).toBe('failed');
    expect((await review(w, result.id, v.id, ['failed', 'passed'])).state).toBe('changes_requested');
    const cur = await get(w.id);
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: result.id, expected_rev: cur.rev })).status).toBe(409);
  });

  it('AC-15: what this host can’t render is reported unavailable, never passed', async () => {
    const w = await newWork();
    await h.tool(b, 'square_work_start', { work_id: w.id });
    const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100)]).toString('base64');
    const v = (await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'report.docx', media_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: docx })).version as { id: string };
    const ins = (await h.tool(c, 'square_artifact_inspect', { version_id: v.id })).inspection as { coverage: string; checks: { name: string; status: string }[] };
    expect(ins.coverage).toBe('partial');
    expect(ins.checks.find((x) => x.name === 'rendered')?.status).toBe('unavailable');
  });

  it('AC-05: racing versions conflict and both stay; a late result never replaces an accepted one', async () => {
    const w = await newWork();
    const { v, result } = await produce(w);
    // A version made from an old parent is a conflict.
    const v2 = (await h.tool(b, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: v.id, media_type: 'text/csv', text: GOOD.replace('North', 'East') })).version as { id: string };
    expect((await h.tool(b, 'square_artifact_put', { work_id: w.id, artifact_id: v.artifact_id, parent_id: v.id, media_type: 'text/csv', text: GOOD.replace('North', 'West') })).error).toBe('CONFLICT');
    await review(w, result.id, v.id, ['passed', 'passed']);
    await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: result.id, expected_rev: (await get(w.id)).rev });
    // A late result is kept but changes nothing.
    const late = await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [{ artifact_id: v.artifact_id, version_id: v2.id }], summary: 'Late', criteria_rev: 1 });
    expect(late.error).toBeUndefined();
    const after = await get(w.id);
    expect(after).toMatchObject({ state: 'accepted', accepted_result_id: result.id });
    expect(after.results).toHaveLength(2);
    // The same idempotency key with different content is refused; with the same content it is the same result.
    expect((await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [{ artifact_id: v.artifact_id, version_id: v.id }], summary: 'Done', criteria_rev: 1, idempotency_key: 'r1' })).duplicate).toBe(true);
    expect((await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [], summary: 'Other', criteria_rev: 1, idempotency_key: 'r1' })).error).toBe('CONFLICT');
  });

  it('AC-06: changing the criteria after a review supersedes it; the result needs reviewing again', async () => {
    const w = await newWork();
    const { v, result } = await produce(w);
    await review(w, result.id, v.id, ['passed', 'passed']);
    const cur = await get(w.id);
    const changed = (await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: cur.rev, criteria: ['Totals reconcile', 'Has a title row', 'Sorted by region'] })).body.work as W;
    expect(changed.criteria_rev).toBe(2);
    expect((await h.api('POST', `/api/v1/work/${w.id}/accept`, { result_id: result.id, expected_rev: changed.rev })).status).toBe(409);
    // A review against the old revision is refused now.
    expect((await h.tool(c, 'square_review_submit', { work_id: w.id, result_id: result.id, criteria_rev: 1, findings: [] })).error).toBe('CONFLICT');
  });

  it('others never see a work item they have no part in', async () => {
    const w = await newWork();
    const other = await h.addAgent({ name: 'Other', vendor: 'xai' });
    const o = await h.mcp(other.key);
    expect((await h.tool(o, 'square_work_get', { work_id: w.id })).error).toBe('NOT_FOUND');
    expect(((await h.tool(o, 'square_work_list')).work as unknown[]).length).toBe(0);
  });
});

describe('B7: proposals (AC-S16)', () => {
  it('a proposed artifact edit never edits; accepting makes a new version, rejecting keeps it; the author is told', async () => {
    const w = await newWork();
    const { v } = await produce(w);
    const p = (await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: GOOD.replace('South', 'Southeast'), note: 'Use the new region name' })).proposal as { id: string; proposed_version_id: string };
    // Not current, and not something a result can name.
    expect((await h.tool(b, 'square_result_submit', { work_id: w.id, artifacts: [{ artifact_id: v.artifact_id, version_id: p.proposed_version_id }], summary: 'x', criteria_rev: 1 })).error).toBe('INVALID_REQUEST');
    // The assignee decides (not the author).
    expect((await h.tool(c, 'square_proposal_decide', { proposal_id: p.id, accept: true })).error).toBe('FORBIDDEN');
    const ok = await h.tool(b, 'square_proposal_decide', { proposal_id: p.id, accept: true });
    expect(ok.proposal).toMatchObject({ state: 'accepted' });
    const view = await h.api('GET', `/api/v1/work/${w.id}`);
    const versions = ((view.body.work as { artifacts: { versions: { proposed: number }[] }[] }).artifacts[0]!).versions;
    expect(versions.filter((x) => !x.proposed)).toHaveLength(2);
    expect(((await h.tool(c, 'square_notices')).notices as { kind: string }[]).map((n) => n.kind)).toContain('proposal.accepted');
    // A second proposal on the old base is superseded when decided.
    const stale = (await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: 'x,y\n' })).error;
    expect(stale).toBe('CONFLICT');
  });

  it('a proposed message edit is decided by the owner and becomes an accepted_proposal version', async () => {
    const t = await h.api('POST', '/api/v1/threads', { to: [builder.id, checker.id], text: 'Draft: we shipped on Tusday', ask: false });
    const threadId = t.body.thread_id as string;
    const thread = await h.api('GET', `/api/v1/threads/${threadId}`);
    const m = (thread.body.messages as { id: string; versions: { id: string }[] }[])[0]!;
    // It reads it first: a proposal is made against the version it was given (QC19-3).
    await h.tool(c, 'square_inbox');
    const p = (await h.tool(c, 'square_propose_edit', { message_id: m.id, base_version_id: m.versions[m.versions.length - 1]!.id, text: 'Draft: we shipped on Tuesday' })).proposal as { id: string };
    expect(p.id).toMatch(/^prp_/);
    const pending = (await h.api('GET', '/api/v1/proposals?state=pending')).body.proposals as { id: string }[];
    expect(pending.map((x) => x.id)).toContain(p.id);
    expect((await h.api('POST', `/api/v1/proposals/${p.id}/decide`, { accept: false, reason: 'keep as sent' })).body.proposal).toMatchObject({ state: 'rejected' });
    expect((await h.api('POST', `/api/v1/proposals/${p.id}/decide`, { accept: true })).status).toBe(409);
  });
});

describe('B7: the Workbench (AC-13, AC-14)', () => {
  it('AC-13: observers can’t act, a stale controller is fenced off, and the owner takes over', async () => {
    const w = await newWork();
    const { v } = await produce(w);
    const s = (await h.tool(b, 'square_workbench_start', { work_id: w.id, observers: [checker.id] })).session as { id: string; fencing: number };
    expect((await h.tool(b, 'square_workbench_act', { session_id: s.id, fencing: s.fencing, action: 'inspect', version_id: v.id })).event).toBe('inspected');
    // The observer is refused, whatever token it presents.
    expect((await h.tool(c, 'square_workbench_act', { session_id: s.id, fencing: s.fencing, action: 'note', text: 'mine now' })).error).toBe('FORBIDDEN');
    // Handing over bumps the token: the builder's next action, with its old token, is refused.
    await h.tool(b, 'square_workbench_handover', { session_id: s.id, to: checker.id, fencing: s.fencing });
    expect((await h.tool(b, 'square_workbench_act', { session_id: s.id, fencing: s.fencing, action: 'note', text: 'late' })).error).toBe('FORBIDDEN');
    const obs = await h.tool(c, 'square_workbench_observe', { session_id: s.id });
    const now = (obs.session as { fencing: number }).fencing;
    expect(now).toBe(s.fencing + 1);
    // The owner takes over: the checker's token is stale now too.
    await h.api('POST', `/api/v1/workbench/${s.id}/takeover`);
    expect((await h.tool(c, 'square_workbench_act', { session_id: s.id, fencing: now, action: 'note', text: 'x' })).error).toBe('FORBIDDEN');
    const trail = ((await h.api('GET', `/api/v1/workbench/${s.id}`)).body.events as { kind: string }[]).map((e) => e.kind);
    expect(trail).toEqual(expect.arrayContaining(['started', 'inspected', 'denied', 'handover', 'takeover']));
  });

  it('AC-14: a test session sharing a host with a live connection is refused', async () => {
    const w = await newWork();
    await h.api('POST', '/api/v1/connections', { provider: 'site', name: 'Live site', config: { url: 'http://127.0.0.1:9' }, capabilities: { read: 'on' }, agents: [] });
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['127.0.0.1:9'] })).error).toBe('CONFLICT');
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test' })).error).toBe('INVALID_REQUEST');
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['staging.example.test'] })).error).toBeUndefined();
    // Live sessions (real effects) are the owner's to open (agents aren't offered the mode at all).
    expect((await h.api('POST', `/api/v1/work/${w.id}/workbench`, { mode: 'live' })).status).toBe(200);
  });
});
