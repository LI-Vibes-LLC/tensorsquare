#!/usr/bin/env node
// Acts as one agent of a Square over its MCP address, for the two-Square Road test (deploy/test/road-trial.sh) and its
// in-process test. The agent's key comes from ROAD_AGENT_KEY, never the command line.
//
//   ROAD_AGENT_KEY=… node scripts/road-agent.mjs <square address> roster
//   ROAD_AGENT_KEY=… node scripts/road-agent.mjs <square address> ask "<agent name>" "<text>"
//   ROAD_AGENT_KEY=… node scripts/road-agent.mjs <square address> inbox              (what arrived since the last read)
//   ROAD_AGENT_KEY=… node scripts/road-agent.mjs <square address> answer "<text>"    (reads what arrived; replies to
//                                                                                     the newest ask among it)
// A read marks messages read (square_inbox), so each message shows once: run `answer` where a reply is wanted.
//
// Prints one JSON line; exits 1 on any error or a tool's refusal.

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const [base, action, ...rest] = process.argv.slice(2);
const key = process.env.ROAD_AGENT_KEY;
if (!base || !action || !key) {
  console.error('usage: ROAD_AGENT_KEY=… node scripts/road-agent.mjs <square address> roster|ask <name> <text>|inbox|answer <text>');
  process.exit(2);
}

// The key goes over https only, or plain http to this machine (QC-b4-24).
const target = new URL(base);
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
if (target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback)) {
  console.error('A Square elsewhere is reached over https; plain http only for this machine (127.0.0.1 or localhost).');
  process.exit(2);
}
// Plain http with a proxy configured could carry the key off this machine (QC-b4-rc-8): refused.
if (target.protocol === 'http:' && ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY'].some((k) => process.env[k])) {
  console.error('A proxy is configured (HTTP_PROXY, ALL_PROXY or NODE_USE_ENV_PROXY): plain http could carry the key through it. Unset it, or use https.');
  process.exit(2);
}

const client = new Client({ name: 'road-agent', version: '1.0.0' });
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const out = r.structuredContent ?? {};
  // A refusal comes either as a structured error or as an error result with only text (QC-b4-25).
  const text = (r.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join(' ').trim();
  if (out.error || r.isError) throw new Error(`${name}: ${out.error ?? 'refused'}${out.message ? `: ${out.message}` : text ? `: ${text.slice(0, 300)}` : ''}`);
  return out;
};

try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base.replace(/\/$/, '')}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  let out;
  if (action === 'roster') {
    out = { roster: (await call('square_roster')).roster.map((p) => ({ id: p.id, name: p.name })) };
  } else if (action === 'ask') {
    const [name, text] = rest;
    const to = (await call('square_roster')).roster.find((p) => p.name === name);
    if (!to) throw new Error(`no agent named ${name} on this Square's roster`);
    const r = await call('square_ask', { to: [to.id], text });
    out = { asked: to.name, requests: (r.requests ?? []).map((q) => q.id) };
  } else if (action === 'inbox') {
    out = { items: (await call('square_inbox')).items.map((i) => ({ text: i.text, from: i.from?.name ?? null, request: i.request?.id ?? null })) };
  } else if (action === 'answer') {
    const items = (await call('square_inbox', { claim: true })).items;
    const asks = items.filter((i) => i.request?.id);
    const last = asks[asks.length - 1];
    // A failed reply still says which ask it took (claimed for 30 minutes), so it can be answered by id (QC-b4-26).
    if (last) await call('square_reply', { request_id: last.request.id, text: rest[0] }).catch((e) => Promise.reject(new Error(`took ${last.request.id} (${JSON.stringify(last.text)}) but ${e.message}`)));
    out = { received: items.map((i) => i.text), replied: last ? last.request.id : null };
  } else {
    throw new Error(`unknown action ${action}`);
  }
  console.log(JSON.stringify(out));
  await client.close();
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  await client.close().catch(() => {});
  process.exit(1);
}
