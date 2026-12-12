import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// Broad QC round 2: work an agent creates gets its messages' grants and mediation (QC2-2); disabling an
// agent withdraws the schedule instructions it hasn't read (QC2-3); the desktop helper starts an agent for a schedule's
// run and an A2A-only agent's run says it isn't carried (QC2-4); a helper's claim names the connection the CLI will use,
// which must be this Square's and signed in as that agent (QC2-5).

let h: Harness;
beforeEach(async () => {
  h = await harness();
  expect((await h.api('PUT', '/api/v1/schedule-settings', { quiet: null })).status).toBe(200);
});
afterEach(async () => {
  await h.close();
});

async function agent(name: string, vendor: string, extra: Record<string, unknown> = {}) {
  const a = await h.addAgent({ name, vendor, reachability: ['pull'], ...extra });
  return { ...a, c: await h.mcp(a.key) };
}
async function rules(id: string, add: { effect: 'allow' | 'deny'; action: string; target: string }[]) {
  const access = (await h.api('GET', `/api/v1/agents/${id}/access`)).body as { rules: unknown[]; rules_rev: string };
  const r = await h.api('PATCH', `/api/v1/agents/${id}`, { rules: [...access.rules, ...add], rules_rev: access.rules_rev });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const workCount = () => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM work_items').get() as { n: number }).n;

describe('QC2-2: work an agent creates for other agents', () => {
  it('is refused where a message would be denied and held where one would be held; a hold added later closes it; the owner’s own work is unchanged', async () => {
    const fable = await agent('Fable', 'anthropic');
    const sonnet = await agent('Sonnet', 'anthropic');
    const codex = await agent('Codex', 'openai');
    await rules(fable.id, [{ effect: 'allow', action: 'work.create', target: '*' }]);
    const create = (body: Record<string, unknown>) => h.tool(fable.c, 'square_work_create', { title: 'Plan', goal: 'Write the plan.', criteria: ['Written'], ...body });

    // The recipient may not read from the creator: refused (a deny wins), as a message would be.
    await rules(sonnet.id, [{ effect: 'deny', action: 'thread.read', target: fable.id }]);
    const denied = await create({ assignee_id: sonnet.id });
    expect([denied.error, denied.message]).toEqual(['FORBIDDEN', expect.stringMatching(/may not all write to and read from each other/)]);
    // A deny anywhere refuses it, even where another pair would only hold it.
    expect((await create({ assignee_id: codex.id, reviewer_id: sonnet.id })).error).toBe('FORBIDDEN');
    expect(workCount()).toBe(0);

    // Across vendors a message is held for the owner: the work is made but held, out of every agent's reach (its notice
    // too), until the owner lets the pair pass.
    const held = await create({ assignee_id: codex.id });
    expect(held.held).toMatch(/waits for the owner/);
    const heldId = (held.work as { id: string }).id;
    expect(held.work).toEqual({ id: heldId, title: 'Plan', state: 'ready' });
    expect((await h.tool(codex.c, 'square_work_get', { work_id: heldId })).error).toBe('NOT_FOUND');
    expect((await h.tool(codex.c, 'square_work_list')).work).toEqual([]);
    expect((await h.tool(fable.c, 'square_work_get', { work_id: heldId })).error).toBe('NOT_FOUND');
    expect((await h.api('GET', `/api/v1/work/${heldId}`)).status).toBe(200);
    for (const [from, to] of [[fable.id, codex.id], [codex.id, fable.id]]) expect((await h.api('PUT', '/api/v1/mediation', { from_id: from, to_id: to, mode: 'pass_through' })).status).toBe(200);
    expect((await h.tool(codex.c, 'square_work_get', { work_id: heldId })).error).toBeUndefined();
    expect(((await h.tool(codex.c, 'square_notices')).notices as { kind: string }[]).map((n) => n.kind)).toEqual(['work.assigned']);

    // Allowed both ways, same vendor: made, and the assignee reads it.
    const access = (await h.api('GET', `/api/v1/agents/${sonnet.id}/access`)).body as { rules: { effect: string; action: string; target: string }[]; rules_rev: string };
    expect((await h.api('PATCH', `/api/v1/agents/${sonnet.id}`, { rules: access.rules.filter((r) => r.effect !== 'deny'), rules_rev: access.rules_rev })).status).toBe(200);
    const made = await create({ assignee_id: sonnet.id });
    expect(made.held).toBeUndefined();
    const workId = (made.work as { id: string }).id;
    expect((await h.tool(sonnet.c, 'square_work_get', { work_id: workId })).error).toBeUndefined();

    // The owner holds what passes from Fable to Sonnet from now on: the item closes to both agents, list included.
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'hold' })).status).toBe(200);
    expect((await h.tool(sonnet.c, 'square_work_get', { work_id: workId })).error).toBe('NOT_FOUND');
    expect((await h.tool(sonnet.c, 'square_work_list')).work).toEqual([]);
    expect((await h.tool(fable.c, 'square_work_get', { work_id: workId })).error).toBe('NOT_FOUND');
    expect(((await h.tool(sonnet.c, 'square_notices')).notices as unknown[]).length).toBe(0);
    // The owner still sees it.
    expect((await h.api('GET', `/api/v1/work/${workId}`)).status).toBe(200);

    // The owner's own work across vendors is the owner's decision: made as before.
    const own = await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['C'], assignee_id: sonnet.id, reviewer_id: codex.id });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const ownId = (own.body.work as { id: string }).id;
    expect((await h.tool(codex.c, 'square_work_get', { work_id: ownId })).error).toBeUndefined();
  });
});

describe('QC2-3: disabling an agent withdraws its schedules’ instructions', () => {
  it('an unread run’s notice doesn’t come back when it is enabled again, nor one whose schedule was deleted', async () => {
    const builder = await agent('Builder', 'openai');
    const add = async (name: string) => ((await h.api('POST', '/api/v1/schedules', { agent_id: builder.id, name, prompt: 'Ship it.', rule: { type: 'interval', minutes: 60 } })).body.schedule as { id: string }).id;
    const s1 = await add('One');
    expect((await h.api('POST', `/api/v1/schedules/${s1}/run`)).status).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'disabled' })).status).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'active' })).status).toBe(200);
    const c = await h.mcp(builder.key);
    expect((await h.tool(c, 'square_notices')).notices).toEqual([]);

    // A run given, then its schedule deleted: withdrawn too (and one left over from before is never shown).
    const s2 = await add('Two');
    expect((await h.api('POST', `/api/v1/schedules/${s2}/run`)).status).toBe(200);
    h.sq.db.prepare("INSERT INTO notices (id, principal_id, kind, subject, text, created_at) VALUES ('ntc_leftover', ?, 'schedule.fired', 'sch_gone', 'Scheduled: old.', ?)").run(builder.id, new Date().toISOString());
    expect((await h.api('DELETE', `/api/v1/schedules/${s2}`)).status).toBe(200);
    expect((await h.tool(c, 'square_notices')).notices).toEqual([]);

    // A run after it is back is given as usual.
    expect((await h.api('POST', `/api/v1/schedules/${s1}/run`)).status).toBe(200);
    expect(((await h.tool(c, 'square_notices')).notices as { kind: string }[]).map((n) => n.kind)).toEqual(['schedule.fired']);
  });
});

describe('QC2-4 and QC2-5: the desktop helper and schedules', () => {
  const RUN = '44444444-4444-4444-8444-444444444444';
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const call = (key: string, method: string, p: string, body?: unknown) =>
    fetch(`${h.base}${p}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  it('a schedule’s run waiting for the agent starts it; nothing else waiting, nothing starts', async () => {
    const codex = await agent('Codex', 'openai');
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'PC', agent_ids: [codex.id] })).body.key);
    const waiting = async () => ((await (await call(key, 'GET', '/api/helper/v1/waiting')).json()) as { agents: { waiting: number }[] }).agents[0]!.waiting;
    const claim = (run: string) => call(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: run, agent_id: codex.id, tool: 'codex', minutes: 5, mcp_url: `${h.base}/mcp`, key_sha256: sha(codex.key) });
    expect(await waiting()).toBe(0);
    expect((await claim(RUN)).status).toBe(409);
    const sid = ((await h.api('POST', '/api/v1/schedules', { agent_id: codex.id, name: 'Triage', rule: { type: 'interval', minutes: 60 } })).body.schedule as { id: string }).id;
    expect((await h.api('POST', `/api/v1/schedules/${sid}/run`)).status).toBe(200);
    expect(await waiting()).toBe(1);
    expect((await claim(RUN)).status).toBe(200);
    // Read: nothing waits any more.
    await h.tool(codex.c, 'square_notices');
    expect(await waiting()).toBe(0);
    // The script it runs reads both.
    expect((await (await fetch(`${h.base}/helper.ps1`)).text())).toContain('square_inbox and square_notices');
  });

  it('a run for an agent reached only over A2A says so', async () => {
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['a2a_push'], a2a_url: 'http://127.0.0.1:9/a2a' });
    const sid = ((await h.api('POST', '/api/v1/schedules', { agent_id: grok.id, name: 'Triage', rule: { type: 'interval', minutes: 60 } })).body.schedule as { id: string }).id;
    expect((await h.api('POST', `/api/v1/schedules/${sid}/run`)).status).toBe(200);
    const runs = ((await h.api('GET', '/api/v1/schedules')).body.schedules as { runs: { state: string; detail: string | null }[] }[])[0]!.runs;
    expect(runs[0]).toEqual({ at: expect.any(String), state: 'sent', detail: expect.stringMatching(/A2A, which doesn’t carry scheduled runs/) });
  });

  it('QC2-5: a claim is refused for another Square’s address, another agent’s key, a revoked key, an app sign-in the agent lacks, or no connection at all', async () => {
    const codex = await agent('Codex', 'openai');
    const other = await agent('Other', 'openai');
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'PC', agent_ids: [codex.id] })).body.key);
    await h.tool(other.c, 'square_ask', { to: ['Codex'], text: 'Please look.' });
    const claim = async (conn: Record<string, unknown>) => {
      const r = await call(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: RUN, agent_id: codex.id, tool: 'claude', minutes: 5, ...conn });
      return [r.status, ((await r.json()) as { message?: string }).message ?? ''] as const;
    };
    const mcp = `${h.base}/mcp`;
    expect(await claim({})).toEqual([400, expect.stringMatching(/older than your Square/)]);
    expect(await claim({ mcp_url: 'https://elsewhere.example/mcp', key_sha256: sha(codex.key) })).toEqual([403, expect.stringMatching(/another address/)]);
    expect(await claim({ mcp_url: `${h.base}/other`, key_sha256: sha(codex.key) })).toEqual([403, expect.stringMatching(/another address/)]);
    expect(await claim({ mcp_url: mcp, key_sha256: sha(other.key) })).toEqual([403, expect.stringMatching(/isn’t this agent’s/)]);
    expect(await claim({ mcp_url: mcp })).toEqual([403, expect.stringMatching(/no app is signed in as this agent/)]);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM helper_runs').get()).toEqual({ n: 0 });
    expect(await claim({ mcp_url: mcp, key_sha256: sha(codex.key) })).toEqual([200, '']);
    // The key's hash is never kept or logged.
    expect(JSON.stringify(h.sq.journal.list({ limit: 50 }))).not.toContain(sha(codex.key));
  });
});
