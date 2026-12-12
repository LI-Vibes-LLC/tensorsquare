import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import type { Square } from '../src/square.js';
import { Worker } from '../src/worker.js';

export interface Res {
  status: number;
  body: Record<string, unknown> & { error?: string; message?: string };
  headers: Headers;
}

/**
 * A port for a server a test starts later. Taken from 15000-29999, below Linux's ephemeral range (32768+): a port the
 * OS handed out and was closed again can go to another test's listen(0) or outgoing socket before it is used.
 */
const handedOut = new Set<number>();

export async function freePort(): Promise<number> {
  // A port handed out recently isn't handed out again (two picked before either is bound would otherwise collide).
  if (handedOut.size > 500) handedOut.clear();
  for (;;) {
    // Each test process draws from its own slice of the range, so two processes running at once never pick the same port
    // between this check and its listen (EADDRINUSE flakes under a full run). The slice is vitest's pool id, unique among
    // the workers running at once (H8: by pid, two workers could share a slice); the pid only outside vitest.
    const pool = Number(process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? NaN);
    const slice = Number.isInteger(pool) && pool > 0 ? (pool - 1) % 20 : process.pid % 20;
    const p = 15000 + slice * 750 + Math.floor(Math.random() * 750);
    if (handedOut.has(p)) continue;
    const ok = await new Promise<boolean>((resolve) => {
      const s = http.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) {
      handedOut.add(p);
      return p;
    }
  }
}

export interface Harness {
  sq: Square;
  base: string;
  dir: string;
  clock: { now: () => number; advance: (ms: number) => void };
  worker: Worker;
  cookie: string;
  csrf: string;
  api: (method: string, p: string, body?: unknown, opts?: { csrf?: string | null; origin?: string | null; cookie?: string | null }) => Promise<Res>;
  addAgent: (input: Record<string, unknown>) => Promise<{ id: string; key: string; deliveryToken: string | null }>;
  mcp: (key: string) => Promise<Client>;
  tool: (c: Client, name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown> & { error?: string; message?: string }>;
  /** The revision of an agent's rules (what a change to them names, QC18-6). */
  rulesRev: (id: string) => Promise<string>;
  a2a: (key: string, target: string, method: string, params?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: { result?: any; error?: { code: number; message: string; data?: { reason: string }[] } } }>;
  close: () => Promise<void>;
}

/**
 * billing (end-to-end QC M1-15): a bot's billing as the owner set it, recorded as each bot is added. An unknown billing is
 * no longer taken as free, so bench tests written for bots on a subscription say so.
 */
export async function harness(opts: { env?: Record<string, string>; beforeOpen?: (dir: string) => void; noOwner?: boolean; billing?: 'subscription' | 'api' } = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-square-'));
  const port = await freePort();
  const config = loadConfig({ TS_HANDLE: 'test', TS_DATA_DIR: dir, TS_PORT: String(port), TS_ALLOW_PRIVATE_AGENT_URLS: '1', ...opts.env });
  opts.beforeOpen?.(dir);
  let now = Date.now();
  const clock = { now: () => now, advance: (ms: number) => void (now += ms) };
  const sq = openSquare(config, { clock: clock.now });
  const secret = newTotpSecret();
  // noOwner: a new Square, as provisioned (onboarding tests); not signed in.
  if (!opts.noOwner) await createOwner(sq.db, sq.sealer, { username: 'tom', password: 'correct horse battery', totpSecret: secret });
  const server = createApp(sq).listen(port, '127.0.0.1');
  // The client (fetch) keeps an idle connection for up to 4 s; Node's server closes one after 5 s. On a loaded machine
  // the two overlap and a request goes out on a socket the server has just closed (ECONNRESET, "fetch failed"). The
  // test server keeps idle connections far longer, so the client always closes first.
  server.keepAliveTimeout = 60_000;
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${port}`;

  const raw = async (method: string, p: string, body: unknown, headers: Record<string, string>): Promise<Res> => {
    const r = await fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { raw: text };
    }
    return { status: r.status, body: parsed, headers: r.headers };
  };

  const code = hotp(base32Decode(secret), currentStep());
  let cookie = '';
  let csrf = '';
  if (!opts.noOwner) {
    const login = await raw('POST', '/api/v1/session', { password: 'correct horse battery', code }, { origin: base });
    if (login.status !== 200) throw new Error(`login failed: ${JSON.stringify(login.body)}`);
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    csrf = login.body.csrf as string;
  }

  const api: Harness['api'] = (method, p, body, opts = {}) => {
    const headers: Record<string, string> = {};
    if (opts.cookie !== null) headers.cookie = opts.cookie ?? cookie;
    if (opts.csrf !== null) headers['x-csrf-token'] = opts.csrf ?? csrf;
    if (opts.origin !== null) headers.origin = opts.origin ?? base;
    return raw(method, p, body, headers);
  };

  const addAgent: Harness['addAgent'] = async (input) => {
    const r = await api('POST', '/api/v1/agents', input);
    if (r.status !== 200) throw new Error(`addAgent failed: ${JSON.stringify(r.body)}`);
    const id = (r.body.agent as { id: string }).id;
    if (opts.billing && input.role !== 'assistant') sq.db.prepare('INSERT INTO hall_agent_billing (agent_id, billing, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO NOTHING').run(id, opts.billing, new Date().toISOString());
    return { id, key: r.body.key as string, deliveryToken: (r.body.delivery_token as string | null) ?? null };
  };

  const clients: Client[] = [];
  const mcp: Harness['mcp'] = async (key) => {
    const c = new Client({ name: 'test-agent', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    clients.push(c);
    return c;
  };
  const tool: Harness['tool'] = async (c, name, args = {}) => {
    const r = (await c.callTool({ name, arguments: args })) as { structuredContent?: Record<string, unknown> };
    return (r.structuredContent ?? {}) as Record<string, unknown> & { error?: string; message?: string };
  };
  const rulesRev: Harness['rulesRev'] = async (id) => (await api('GET', `/api/v1/agents/${id}/access`)).body.rules_rev as string;
  const a2a: Harness['a2a'] = async (key, target, method, params, headers = {}) => {
    const r = await fetch(`${base}/a2a/agents/${target}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'a2a-version': '1.0', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return { status: r.status, body: (await r.json()) as any };
  };

  return {
    sq,
    base,
    dir,
    clock,
    worker: new Worker(sq),
    cookie,
    csrf,
    api,
    addAgent,
    mcp,
    tool,
    a2a,
    rulesRev,
    close: async () => {
      for (const c of clients) await c.close().catch(() => undefined);
      // Closed at once, whatever connections are left open (the long keep-alive above never holds a close).
      const closed = new Promise((r) => server.close(r));
      server.closeAllConnections();
      await closed;
      closeSquare(sq);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A stand-in A2A agent endpoint that records what it was sent and answers with `reply(text)` (or nothing). */
export interface RecordingAgent {
  url: string;
  /** The credential it accepts: the delivery token the Square issued when the agent was added. */
  token: string;
  received: { text: string; auth: string; body: any }[];
  close: () => Promise<void>;
}

export async function recordingAgent(reply: (text: string) => unknown | null): Promise<RecordingAgent> {
  const received: { text: string; auth: string; body: any }[] = [];
  const self = { token: '' } as RecordingAgent;
  const app = express();
  app.post('/a2a', express.json(), (req, res) => {
    const auth = req.get('authorization') ?? '';
    const body = req.body as { id: number; params: { message: { parts: { text?: string }[]; contextId: string } } };
    const text = body.params.message.parts.map((p) => p.text ?? '').join('');
    received.push({ text, auth, body });
    if (auth !== `Bearer ${self.token}`) return void res.status(401).end();
    const out = reply(text);
    res.json({ jsonrpc: '2.0', id: body.id, result: out ?? { task: { id: 'remote-1', contextId: body.params.message.contextId, status: { state: 'TASK_STATE_WORKING' } } } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  self.url = `http://127.0.0.1:${port}/a2a`;
  self.received = received;
  self.close = () => new Promise((r) => server.close(() => r()));
  return self;
}

export const agentMessage = (text: string) => ({ message: { messageId: `m-${Math.random().toString(36).slice(2)}`, contextId: 'x', role: 'ROLE_AGENT', parts: [{ text }] } });

/**
 * A Hall table's rows (each JSON, as the round-trip tests take them) as every restore leaves them (a3-qc class R2,
 * backup/restore-rules.ts): its live work stopped, nothing else changed. Restore paths are one rule table, the export's too.
 */
const RESTORED_STATE: Record<string, Record<string, string>> = {
  hall_plan_loops: { active: 'paused' },
  hall_comparisons: { open: 'canceled' },
  hall_jobs: { queued: 'canceled', taken: 'canceled' },
  hall_judgings: { queued: 'ended', asked: 'ended' },
  hall_experiments: { running: 'stopped', waiting: 'stopped', final: 'stopped' },
  hall_trials: { proposed: 'dropped', queued: 'dropped', running: 'dropped' },
};
/** The time a restore writes when it ends something (a loop run, a run's cap): compared as "set by the restore". */
const RESTORE_SETS: Record<string, { column: string; also?: Record<string, string> }> = {
  hall_loop_runs: { column: 'ended_ms', also: { end_reason: 'owner_stopped' } },
  hall_thread_caps: { column: 'closed_ms' },
};
/** Source rows as the restore leaves them: unfinished states ended, and what it ends marked as ended by it ('*'). */
export function asRestored(table: string, rows: string[]): string[] {
  const map = RESTORED_STATE[table];
  const sets = RESTORE_SETS[table];
  if (!map && !sets) return rows;
  return rows
    .map((j) => {
      const r = JSON.parse(j) as Record<string, unknown>;
      if (map && typeof r.state === 'string' && map[r.state]) r.state = map[r.state];
      if (sets && r[sets.column] === null) Object.assign(r, { [sets.column]: '*' }, sets.also ?? {});
      return JSON.stringify(r);
    })
    .sort();
}
/** Restored rows with the restore's own times (at or after `since`) marked '*', to compare with asRestored. */
export function atRestore(table: string, rows: string[], since: number): string[] {
  const sets = RESTORE_SETS[table];
  if (!sets) return rows;
  return rows
    .map((j) => {
      const r = JSON.parse(j) as Record<string, unknown>;
      if (typeof r[sets.column] === 'number' && (r[sets.column] as number) >= since) r[sets.column] = '*';
      return JSON.stringify(r);
    })
    .sort();
}
