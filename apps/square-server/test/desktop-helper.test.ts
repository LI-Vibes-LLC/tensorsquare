import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { findSecrets } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/helper/script.js';
import { signedOutApis } from '../src/shell.js';
import { harness, type Harness } from './helpers.js';

// S8 (D18, D24): the desktop helper. Its key, what it hears (counts only, after mediation), its run reports,
// and the script every Square serves.

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

const RUN = '11111111-1111-4111-8111-111111111111';
const RUN2 = '22222222-2222-4222-8222-222222222222';
/** The connection a claim names (broad QC2-5): this Square's /mcp, signed in with this agent key. */
const conn = (agentKey: string) => ({ mcp_url: `${h.base}/mcp`, key_sha256: createHash('sha256').update(agentKey).digest('hex') });
const helperCall = (key: string, method: string, p: string, body?: unknown) =>
  fetch(`${h.base}${p}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('S8: the desktop helper', () => {
  it('serves its script, the same on the stand-in, and the copy in the build is helper.ps1', async () => {
    const file = fs.readFileSync(path.join(import.meta.dirname, '../src/helper/helper.ps1'), 'utf8').replace(/\r\n/g, '\n');
    expect(HELPER_SCRIPT).toBe(file);
    const r = await fetch(`${h.base}/helper.ps1`);
    expect([r.status, await r.text()]).toEqual([200, HELPER_SCRIPT]);
    const app = express();
    app.use(signedOutApis());
    const s = app.listen(0, '127.0.0.1');
    await new Promise((res) => s.once('listening', res));
    try {
      expect(await (await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/helper.ps1`)).text()).toBe(HELPER_SCRIPT);
    } finally {
      await new Promise((res) => s.close(res));
    }
    // Never a flag that skips the tools' own permission checks; read-only means no command tools (QC1-1).
    expect(HELPER_SCRIPT).not.toMatch(/dangerously|bypass-approvals|skip-permissions|bypassPermissions/i);
    expect(HELPER_SCRIPT).toContain("'--restricted'");
    expect(HELPER_SCRIPT).toContain("'--permission-prompts', 'none'");
    expect(HELPER_SCRIPT).toContain("'--disable', 'shell_tool'");
    // write is a JSON boolean or refused (QC1-5).
    expect(HELPER_SCRIPT).toContain('$a.write -is [bool]');
  });

  it('a helper key takes a fresh proof, is shown once, and is known to the credential detector', async () => {
    const b = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const stale = await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [b.id] });
    expect([stale.status, stale.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    h.sq.db.prepare("UPDATE sessions SET auth_at = CAST(strftime('%s','now') AS INTEGER)").run();
    const made = await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [b.id] });
    expect(made.status).toBe(200);
    expect(String(made.body.key)).toMatch(/^tshp_/);
    expect(findSecrets(`here ${String(made.body.key)}`)).not.toEqual([]);
    expect(JSON.stringify((await h.api('GET', '/api/v1/helpers')).body)).not.toContain(String(made.body.key));
  });

  it('hears counts for its agents only, after mediation, never content; reports runs without content; a revoked key hears nothing', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const made = await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] });
    const key = String(made.body.key);
    // Same vendor: delivered (queued for it to pull). Across vendors: held for the owner, so not waiting for it.
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'Secret plan: ship Friday.' });
    await h.tool(await h.mcp(grok.key), 'square_ask', { to: ['Codex'], text: 'Held one.' });
    const w = await helperCall(key, 'GET', '/api/helper/v1/waiting');
    const body = await w.text();
    expect(w.status).toBe(200);
    expect(JSON.parse(body).agents).toEqual([{ agent_id: codex.id, name: 'Codex', waiting: 1 }]);
    expect(body).not.toContain('Secret plan');
    expect((await helperCall(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: RUN, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn(codex.key) })).status).toBe(200);
    expect((await helperCall(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: RUN2, agent_id: other.id, tool: 'codex', minutes: 5, ...conn(codex.key) })).status).toBe(403);
    const ev = h.sq.journal.list({ type: 'helper.run_started', limit: 5 })[0] as { actor: string; payload: unknown };
    expect([ev.actor, ev.payload]).toEqual([codex.id, expect.not.objectContaining({ text: expect.anything() })]);
    const id = ((await h.api('GET', '/api/v1/helpers')).body.helpers as { id: string }[])[0]!.id;
    expect((await h.api('DELETE', `/api/v1/helpers/${id}`)).status).toBe(200);
    expect((await helperCall(key, 'GET', '/api/helper/v1/waiting')).status).toBe(401);
  });

  it('an agent disabled since isn’t counted; a paused Square wakes nobody', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    const heard = async () => (await (await helperCall(key, 'GET', '/api/helper/v1/waiting')).json()) as { agents: unknown[]; paused: boolean };
    expect((await heard()).agents).toHaveLength(1);
    expect((await h.api('POST', '/api/v1/pause', { paused: true })).status).toBe(200);
    expect((await heard()).paused).toBe(true);
    expect((await h.api('POST', '/api/v1/pause', { paused: false })).status).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${codex.id}`, { status: 'disabled' })).status).toBe(200);
    expect((await heard()).agents).toEqual([]);
  });

  it('QC1-2/7/10: a run starts only on a claim the Square agrees to now: one at a time, never paused or with nothing waiting; its end is taken once', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    const key2 = String((await h.api('POST', '/api/v1/helpers', { name: 'Laptop', agent_ids: [codex.id] })).body.key);
    const claim = (k: string, run: string) => helperCall(k, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: run, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn(codex.key) });
    const end = (k: string, run: string, exit_code: number | null) => helperCall(k, 'POST', '/api/helper/v1/runs', { event: 'ended', run_id: run, exit_code });
    // Nothing waiting: no run.
    const r = await claim(key, RUN);
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, 'CONFLICT']);
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'Please look.' });
    // Paused: no run.
    expect((await h.api('POST', '/api/v1/pause', { paused: true })).status).toBe(200);
    expect((await claim(key, RUN)).status).toBe(423);
    expect((await h.api('POST', '/api/v1/pause', { paused: false })).status).toBe(200);
    expect((await claim(key, RUN)).status).toBe(200);
    // The same claim again is the same run (a retry); another one, from any helper, waits for it to end.
    expect((await claim(key, RUN)).status).toBe(200);
    expect((await claim(key2, RUN2)).status).toBe(409);
    // Another helper can't end it.
    expect((await end(key2, RUN, 0)).status).toBe(404);
    expect((await end(key, RUN, 3)).status).toBe(200);
    expect((await end(key, RUN, 3)).status).toBe(200);
    expect(h.sq.journal.list({ type: 'helper.run_ended', limit: 10 })).toHaveLength(1);
    expect(h.sq.journal.list({ type: 'helper.run_started', limit: 10 })).toHaveLength(1);
    expect((await claim(key2, RUN2)).status).toBe(200);
    const runs = (await h.api('GET', '/api/v1/helpers')).body.runs as { exit_code: number | null; open: boolean }[];
    expect(runs.map((x) => [x.exit_code, x.open]).sort()).toEqual([[3, false], [null, true]].sort());
    // A run whose end never comes stops holding the agent once its lease runs out.
    h.sq.db.prepare('UPDATE helper_runs SET lease_until_ms = ? WHERE id = ?').run(h.sq.now() - 1, RUN2);
    expect((await claim(key, '33333333-3333-4333-8333-333333333333')).status).toBe(200);
  });

  it('QC1-10: a claim history can’t take isn’t made (nothing starts); QC1-4: a key revoked before the body arrives gets nothing', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'Please look.' });
    const append = h.sq.journal.append.bind(h.sq.journal);
    h.sq.journal.append = (() => {
      throw new Error('history unavailable');
    }) as typeof h.sq.journal.append;
    try {
      expect((await helperCall(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: RUN, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn(codex.key) })).status).toBe(500);
    } finally {
      h.sq.journal.append = append;
    }
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM helper_runs').get()).toEqual({ n: 0 });
    // Revoked between the key check and the body: the second check refuses it.
    const id = ((await h.api('GET', '/api/v1/helpers')).body.helpers as { id: string }[])[0]!.id;
    const u = new URL(h.base);
    const sock = net.connect(Number(u.port), u.hostname);
    await new Promise((res) => sock.once('connect', res));
    const body = JSON.stringify({ event: 'started', run_id: RUN, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn(codex.key) });
    sock.write(`POST /api/helper/v1/runs HTTP/1.1\r\nHost: ${u.host}\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.slice(0, -1)}`);
    await new Promise((res) => setTimeout(res, 150));
    expect((await h.api('DELETE', `/api/v1/helpers/${id}`)).status).toBe(200);
    let reply = '';
    sock.on('data', (d) => (reply += String(d)));
    sock.write(body.slice(-1));
    await new Promise((res) => sock.once('close', res));
    expect(reply).toMatch(/^HTTP\/1\.1 401/);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM helper_runs').get()).toEqual({ n: 0 });
  });

  it('QC1-3: counts only what the inbox would hand the agent now (not a delivery from a sender no longer active)', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'Please look.' });
    const heard = async () => ((await (await helperCall(key, 'GET', '/api/helper/v1/waiting')).json()) as { agents: { waiting: number }[] }).agents[0]!.waiting;
    expect(await heard()).toBe(1);
    expect((await h.api('PATCH', `/api/v1/agents/${other.id}`, { status: 'disabled' })).status).toBe(200);
    expect(await heard()).toBe(0);
  });
});

describe('S8: final QC round 1', () => {
  it('QC1-3: no run is claimed while history is behind its custodian; an end still is', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'Please look.' });
    expect((await helperCall(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: RUN, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn(codex.key) })).status).toBe(200);
    h.sq.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
    h.clock.advance(31_000);
    await h.worker.tick();
    expect(h.sq.journal.lagExceeded()).toBe(true);
    expect((await helperCall(key, 'POST', '/api/helper/v1/runs', { event: 'ended', run_id: RUN, exit_code: 0 })).status).toBe(200);
    const r = await helperCall(key, 'POST', '/api/helper/v1/runs', { event: 'started', run_id: RUN2, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn(codex.key) });
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([503, 'CUSTODY_LAG']);
  });
});

describe('S8: final QC round 5', () => {
  it('QC5-4: a helper can’t be named with a key', async () => {
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const pasted = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    const r = await h.api('POST', '/api/v1/helpers', { name: pasted, agent_ids: [codex.id] });
    expect([r.status, r.body.error]).toEqual([400, 'INVALID_REQUEST']);
    expect(JSON.stringify(r.body)).not.toContain(pasted);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM helpers').get()).toEqual({ n: 1 });
  });
});
