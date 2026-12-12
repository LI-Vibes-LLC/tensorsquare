import type { Request, Response } from 'express';
import { getPrincipal } from '../principals.js';
import type { Square } from '../square.js';
import { end } from '../wake/wake.js';
import { EventError, listEvents, subscribeEvent, unsubscribeEvent, type EventCredential, type SubscribeInput } from '../wake/events.js';

// The MCP Events methods on the Square's MCP endpoint (B20: events/list, events/subscribe, events/unsubscribe; the
// subscriptions are in wake/events.ts), answered before the SDK sees the request (it doesn't know them), and the `events`
// capability added to the answers to initialize and server/discover (the SDK's capability schema would drop it). The
// protocol handling follows TensorBank 0.7's (bank/apps/server/src/mcp/events.ts). The owner's own agents only: a guest
// is never woken by this Square.

const METHODS = new Set(['events/list', 'events/subscribe', 'events/unsubscribe']);

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const isEvents = (m: unknown): boolean => !!m && typeof m === 'object' && typeof (m as RpcRequest).method === 'string' && (m as { method: string }).method.startsWith('events/');

/** Whether a request body is for the events methods: all of it (true), none (false), or a batch mixing them ('mixed'). */
export function eventsRequest(body: unknown): boolean | 'mixed' {
  const msgs = Array.isArray(body) ? body : [body];
  const n = msgs.filter(isEvents).length;
  return n === 0 ? false : n === msgs.length ? true : 'mixed';
}

type RpcReply = { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };

async function one(sq: Square, principalId: string, m: RpcRequest, modern: boolean, cred: EventCredential): Promise<RpcReply> {
  const id = m.id ?? null;
  const reply = (result: Record<string, unknown>): RpcReply => ({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result } : result });
  const fail = (code: number, message: string, data?: Record<string, unknown>): RpcReply => ({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
  const method = String(m.method);
  if (!METHODS.has(method)) return fail(-32601, 'Method not found');
  // As it is now, for each request of a batch.
  const me = getPrincipal(sq.db, principalId);
  if (!me || me.status !== 'active' || !cred.live()) return fail(-32024, 'This connection is no longer active.');
  if (me.kind !== 'agent') return fail(-32024, 'Only the owner’s own agents can be woken by this Square.');
  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as SubscribeInput;
  try {
    if (method === 'events/list') return reply({ events: listEvents() });
    if (method === 'events/unsubscribe') {
      unsubscribeEvent(sq, me, params, (sub, why) => end(sq, sub, why));
      return reply({});
    }
    return reply(await subscribeEvent(sq, me, params, cred));
  } catch (err) {
    if (err instanceof EventError) return fail(err.code, err.message, err.data);
    console.error(JSON.stringify({ level: 'error', msg: 'events request failed', error: err instanceof Error ? err.name : 'unknown' }));
    return fail(-32603, 'Internal error');
  }
}

/** Answers an events/* request (single or batch) for the agent the call signed in as. */
export async function handleEvents(sq: Square, req: Request, res: Response, principalId: string, cred: EventCredential): Promise<void> {
  const body = req.body as unknown;
  const msgs = (Array.isArray(body) ? body : [body]) as RpcRequest[];
  // The 2026-07-28 transport's header check (-32020 HeaderMismatch): the header names the method of every request.
  const method = req.header('mcp-method');
  if (method && msgs.some((m) => m?.method !== method)) {
    res.status(400).json({ jsonrpc: '2.0', id: msgs[0]?.id ?? null, error: { code: -32020, message: 'The Mcp-Method header does not match the request.', data: { mismatch: ['Mcp-Method', 'method'] } } });
    return;
  }
  if (msgs.length > 10) {
    res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'At most 10 events requests at once.' } });
    return;
  }
  const modern = req.header('mcp-protocol-version') === '2026-07-28';
  const replies: RpcReply[] = [];
  for (const m of msgs) replies.push(await one(sq, principalId, m, modern, cred));
  // Signed out or disabled meanwhile: nothing is handed back.
  if (!cred.live()) {
    res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32024, message: 'This connection is no longer active.' } });
    return;
  }
  res.status(200).json(Array.isArray(body) ? replies : replies[0]);
}

/** Adds `capabilities.events` to a JSON-RPC result (or batch) that carries capabilities. */
function addCapability(msg: unknown): unknown {
  if (Array.isArray(msg)) return msg.map(addCapability);
  const r = (msg as { result?: { capabilities?: Record<string, unknown> } } | null)?.result;
  if (r && r.capabilities && typeof r.capabilities === 'object' && !('events' in r.capabilities)) r.capabilities.events = {};
  return msg;
}

/** The answer's text with the capability added: a JSON body, or the data lines of an event stream. */
export function injectEventsCapability(text: string): string {
  try {
    return JSON.stringify(addCapability(JSON.parse(text)));
  } catch {
    return text
      .split('\n')
      .map((line) => {
        if (!line.startsWith('data:')) return line;
        try {
          return `data: ${JSON.stringify(addCapability(JSON.parse(line.slice(5).trim())))}`;
        } catch {
          return line;
        }
      })
      .join('\n');
  }
}

/**
 * For initialize and server/discover: holds the SDK's answer back until it ends, adds the capability, and sends it (its
 * length worked out again). Only those answers, which are small.
 */
export function advertiseEvents(body: unknown, res: Response): void {
  const msgs = Array.isArray(body) ? body : [body];
  if (!msgs.some((m) => !!m && typeof m === 'object' && ((m as RpcRequest).method === 'initialize' || (m as RpcRequest).method === 'server/discover'))) return;
  const chunks: Buffer[] = [];
  const end = res.end.bind(res) as (...a: unknown[]) => unknown;
  const writeHead = res.writeHead.bind(res) as (...a: unknown[]) => unknown;
  let head: unknown[] | null = null;
  const take = (chunk: unknown) => {
    if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
  };
  (res as unknown as { writeHead: unknown }).writeHead = (...a: unknown[]) => {
    head = a;
    return res;
  };
  (res as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
    take(chunk);
    const cb = rest.find((x) => typeof x === 'function') as (() => void) | undefined;
    cb?.();
    return true;
  };
  (res as unknown as { end: unknown }).end = (chunk?: unknown, ...rest: unknown[]) => {
    take(chunk);
    const text = injectEventsCapability(Buffer.concat(chunks).toString('utf8'));
    res.removeHeader('content-length');
    if (head) {
      const [status, ...more] = head;
      const fixed = more.map((h) => {
        if (Array.isArray(h)) {
          const out: unknown[] = [];
          for (let i = 0; i < h.length; i += 2) if (String(h[i]).toLowerCase() !== 'content-length') out.push(h[i], h[i + 1]);
          return out;
        }
        if (h && typeof h === 'object') return Object.fromEntries(Object.entries(h as Record<string, unknown>).filter(([k]) => k.toLowerCase() !== 'content-length'));
        return h;
      });
      writeHead(status, ...fixed);
    }
    return end(text, ...rest.filter((x) => typeof x === 'function'));
  };
}
