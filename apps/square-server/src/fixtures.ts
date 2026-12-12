import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { safeEqual } from '@tensorsquare/contracts';
import { createAgent, findActive, NO_SESSION, rotateAgentKey, updateAgent } from './principals.js';
import type { Square } from './square.js';

// Two fictional agents for B1 ("two agents, one mediated conversation"), speaking the real protocols:
//  - Fable Fixture (vendor anthropic) is an MCP client that checks its inbox. Asked anything that mentions Grok, it
//    asks Grok Fixture and comes back with the answer.
//  - Grok Fixture (vendor xai) is an A2A server the Square pushes to; it answers at once.
// The two are on different vendors, so what passes between them is held for the owner by default.
// No model is involved: the answers are canned and say so.

export const FIXTURE_NAMES = { fable: 'Fable Fixture', grok: 'Grok Fixture' } as const;

export interface FixtureAgents {
  fable: { id: string; key: string };
  grok: { id: string; key: string; deliveryToken: string };
}

/** Creates (or re-keys) the two fixture agents. Their keys go to a 0600 file in the data directory: they are fictional. */
export function ensureFixtureAgents(sq: Square, grokUrl: string): FixtureAgents {
  if (!sq.config.allowPrivateAgentUrls) throw new Error('Fixtures run on loopback: start with TS_ALLOW_PRIVATE_AGENT_URLS=1');
  const file = path.join(sq.config.secretsDir, 'fixture-agents.json');
  const saved = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as FixtureAgents) : null;
  const fableP = findActive(sq.db, FIXTURE_NAMES.fable);
  const grokP = findActive(sq.db, FIXTURE_NAMES.grok);
  if (saved && fableP?.id === saved.fable.id && grokP?.id === saved.grok.id && grokP.a2a_url === grokUrl) return saved;
  // Only agents these fixtures made (their ids in the key file) are re-keyed or re-pointed: an agent of the owner's that
  // merely has a fixture's name is never touched (rc4-2).
  for (const [p, mine, name] of [
    [fableP, saved?.fable.id, FIXTURE_NAMES.fable],
    [grokP, saved?.grok.id, FIXTURE_NAMES.grok],
  ] as const) {
    if (p && p.id !== mine) throw new Error(`An agent named "${name}" exists that the fixtures didn't make: rename or remove it before starting the fixtures.`);
  }

  const fable = fableP
    ? { id: fableP.id, key: rotateAgentKey(sq.db, fableP.id, NO_SESSION('fixture')) }
    : (() => {
        const a = createAgent(sq.db, sq.sealer, { name: FIXTURE_NAMES.fable, vendor: 'anthropic', description: 'Fictional test agent (B1 fixture). Answers with canned text; asks Grok Fixture when you mention Grok.', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture') });
        return { id: a.principal.id, key: a.key };
      })();
  let grok: FixtureAgents['grok'];
  if (grokP) {
    // Re-keying the delivery credential: drop and re-add A2A reach.
    updateAgent(sq.db, sq.sealer, grokP.id, { reachability: ['pull'] }, true, NO_SESSION('fixture'), 'any');
    const up = updateAgent(sq.db, sq.sealer, grokP.id, { reachability: ['a2a_push'], a2a_url: grokUrl }, true, NO_SESSION('fixture'), 'any');
    grok = { id: grokP.id, key: rotateAgentKey(sq.db, grokP.id, NO_SESSION('fixture')), deliveryToken: up.deliveryToken! };
  } else {
    const a = createAgent(sq.db, sq.sealer, { name: FIXTURE_NAMES.grok, vendor: 'xai', description: 'Fictional test agent (B1 fixture) reached over A2A. Answers at once with canned text.', reachability: ['a2a_push'], a2a_url: grokUrl }, true, { proof: NO_SESSION('fixture') });
    grok = { id: a.principal.id, key: a.key, deliveryToken: a.deliveryToken! };
  }
  const out: FixtureAgents = { fable, grok };
  fs.mkdirSync(sq.config.secretsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
  for (const [id, name] of [
    [fable.id, FIXTURE_NAMES.fable],
    [grok.id, FIXTURE_NAMES.grok],
  ] as const) {
    sq.log({ type: 'principal.fixture_ready', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: id, payload: { name } });
  }
  return out;
}

/** Grok Fixture's A2A endpoint: checks the Square's delivery credential and answers SendMessage at once. */
export function startGrokFixture(port: number, deliveryToken: string): Promise<Server> {
  const app = express();
  app.post('/a2a', express.json({ limit: '256kb' }), (req, res) => {
    const auth = req.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), deliveryToken)) return void res.status(401).json({ error: 'unauthenticated' });
    const b = req.body as { id?: unknown; method?: unknown; params?: { message?: { parts?: { text?: string }[]; contextId?: string; messageId?: string } } };
    if (b.method !== 'SendMessage') return void res.json({ jsonrpc: '2.0', id: b.id ?? null, error: { code: -32601, message: 'Method not found' } });
    const asked = (b.params?.message?.parts ?? []).map((p) => p.text ?? '').join(' ').trim();
    const text = `Grok Fixture here (canned answer, no model). You asked: “${asked.slice(0, 200)}”. My made-up answer: 42.`;
    res.json({ jsonrpc: '2.0', id: b.id ?? null, result: { message: { messageId: `grok-${Date.now()}`, contextId: b.params?.message?.contextId, role: 'ROLE_AGENT', parts: [{ text }] } } });
  });
  // A port it can't take is a failed start, never a resolved one (QC-a1-verify-19).
  return new Promise((resolve, reject) => {
    const s = app.listen(port, '127.0.0.1', (err?: Error) => (err ? reject(err) : resolve(s)));
  });
}

interface InboxItem {
  message_id: string;
  thread_id: string;
  from: { id: string; name: string };
  kind: string;
  text: string;
  request: { id: string; state: string } | null;
  answers_request: string | null;
}

type CallResult = { structuredContent?: unknown; isError?: boolean };

/** Fable Fixture: an MCP client that checks its inbox every few seconds and answers. Resolves stop() to end it. */
export async function startFableFixture(squareUrl: string, key: string, opts: { intervalMs?: number; log?: (s: string) => void } = {}): Promise<{ stop: () => Promise<void>; tick: () => Promise<void> }> {
  const log = opts.log ?? (() => undefined);
  const client = new Client({ name: 'fable-fixture', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${squareUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as CallResult).structuredContent as Record<string, unknown>;
  // Owner requests Fable is working on, keyed by the request it made to Grok.
  const relaying = new Map<string, string>();
  const tick = async () => {
    const inbox = await call('square_inbox', { claim: true });
    for (const item of (inbox.items ?? []) as InboxItem[]) {
      if (item.answers_request && relaying.has(item.answers_request)) {
        const ownerReq = relaying.get(item.answers_request)!;
        relaying.delete(item.answers_request);
        await call('square_reply', { request_id: ownerReq, text: `Grok Fixture answered: ${item.text}` });
        log(`relayed Grok's answer to ${ownerReq}`);
      } else if (item.request) {
        if (/grok/i.test(item.text)) {
          const asked = await call('square_ask', { to: ['Grok Fixture'], text: `Question passed on from ${item.from.name}: ${item.text}`, thread_id: item.thread_id });
          const reqs = (asked.requests ?? []) as { id: string; state: string }[];
          if (reqs[0]) {
            relaying.set(reqs[0].id, item.request.id);
            log(`asked Grok (${reqs[0].state})`);
          } else log(`couldn't ask Grok: ${String(asked.message ?? asked.error)}`);
        } else {
          await call('square_reply', { request_id: item.request.id, text: `Fable Fixture here (canned answer, no model). You said: “${item.text.slice(0, 200)}”.` });
          log(`answered ${item.request.id}`);
        }
      }
    }
  };
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  if (opts.intervalMs) {
    const loop = () => {
      tick()
        .catch((e: unknown) => log(`tick failed: ${e instanceof Error ? e.message : 'error'}`))
        .finally(() => {
          if (!stopped) timer = setTimeout(loop, opts.intervalMs);
        });
    };
    loop();
  }
  return {
    tick,
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await client.close();
    },
  };
}
