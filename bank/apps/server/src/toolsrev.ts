import { createMcpHandler } from '@modelcontextprotocol/server';
import type { DB } from './db/db.js';
import type { AppDeps } from './deps.js';
import { createMcpFactory } from './mcp/server.js';
import { safeErrorText } from './secrets.js';
import { getSetting, setSetting } from './settings.js';
import { nowIso, sha256hex } from './util.js';

// Whether a connection has TensorBank's tools as they are now. ChatGPT keeps the tool list it read when the connector
// was set up (or last refreshed), so a new tool or a changed one is unknown to it until the owner refreshes the
// connector; Claude Code and Codex read the list at every session. As the service starts, the list (as any client is
// given it: the anonymous tools/list ChatGPT's Refresh reads) is fingerprinted; a new fingerprint is a change, dated.
// Each connection's own tools/list is noted (app.ts), and so is an anonymous one (a Refresh, which no sign-in names).

/** The fingerprint of the tools as a client is given them: names, descriptions and input schemas. */
export async function toolsFingerprint(deps: Pick<AppDeps, 'db' | 'config'>): Promise<string> {
  const handler = createMcpHandler(createMcpFactory(deps as AppDeps, { anonymous: true }));
  try {
    const res = await handler.fetch(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    );
    const text = await res.text();
    // An event stream (data: {...}) or plain JSON.
    const data = text.split('\n').find((l) => l.startsWith('data: '));
    const msg = JSON.parse(data ? data.slice(6) : text) as { result?: { tools?: { name: string; description?: string; inputSchema?: unknown }[] } };
    const tools = (msg.result?.tools ?? []).map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? null })).sort((a, b) => a.name.localeCompare(b.name));
    return sha256hex(JSON.stringify(tools));
  } finally {
    await handler.close?.();
  }
}

/** As the service starts: the tools' fingerprint, and when it last changed (now, if it just did). */
export async function recordToolsRevision(deps: Pick<AppDeps, 'db' | 'config'>): Promise<void> {
  const fp = await toolsFingerprint(deps);
  // The fingerprint and its date change together or not at all (QC334-3); one stored without a date (left by a build
  // that wrote them apart) gets one now.
  deps.db.transaction(() => {
    if (getSetting(deps.db, 'tools_revision') === fp && getSetting(deps.db, 'tools_revision_at')) return;
    setSetting(deps.db, 'tools_revision_at', nowIso());
    setSetting(deps.db, 'tools_revision', fp);
  })();
}

/** A tools/list was answered: for this connection, or (null) anonymously (a Refresh, whoever it was). */
export function noteToolsListed(db: DB, principalId: string | null): void {
  if (principalId === null) return void setSetting(db, 'tools_listed_anonymous_at', nowIso());
  db.prepare('INSERT INTO connection_tools (principal_id, listed_at) VALUES (?, ?) ON CONFLICT (principal_id) DO UPDATE SET listed_at = excluded.listed_at').run(principalId, nowIso());
}

export interface ToolsStatus {
  /** When TensorBank's tools last changed (null: not known yet). */
  changed_at: string | null;
  /** When this connection last read them (its own list, or for a ChatGPT connection a Refresh). */
  listed_at: string | null;
  /** It hasn't read them since they changed: a ChatGPT connector needs refreshing. */
  outdated: boolean;
}

/**
 * Whether a connection has read the tools since they changed. For a ChatGPT connection an anonymous read counts too
 * (its Refresh reads without signing in, so it can't be told apart from another client's: the owner is told when it
 * was). Bots read their tools at each connection, as do Claude Code and Codex.
 */
export function toolsStatus(db: DB, p: { id: string; kind: string }): ToolsStatus {
  const changed = getSetting(db, 'tools_revision_at');
  const own = (db.prepare('SELECT listed_at FROM connection_tools WHERE principal_id = ?').get(p.id) as { listed_at: string } | undefined)?.listed_at ?? null;
  const anon = p.kind === 'chatgpt' ? getSetting(db, 'tools_listed_anonymous_at') : null;
  const listed = [own, anon].filter((x): x is string => !!x).sort().at(-1) ?? null;
  return { changed_at: changed, listed_at: listed, outdated: !!changed && (!listed || listed < changed) };
}

/** Whether a JSON-RPC body (one message or a batch) asks for the tool list: a request (with an id), not a notification. */
export function asksToolsList(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => {
    if (!m || typeof m !== 'object') return false;
    const r = m as { jsonrpc?: unknown; id?: unknown; method?: unknown };
    return r.jsonrpc === '2.0' && r.method === 'tools/list' && (typeof r.id === 'string' || typeof r.id === 'number');
  });
}

/**
 * Notes a listing once the tool list has actually been sent (QC331-3): the request asked for it, the answer succeeded
 * (200) and carried a tool list. A refused, malformed or failed request notes nothing.
 */
export function noteWhenListed(
  body: unknown,
  res: { statusCode: number; write: (...a: never[]) => boolean; end: (...a: never[]) => unknown; once: (ev: 'finish', fn: () => void) => unknown },
  note: () => void,
): void {
  if (!asksToolsList(body)) return;
  let listed = false;
  let tail = ''; // the end of the last chunk: the marker may be split between two
  const seen = (chunk: unknown) => {
    if (listed || chunk === undefined || chunk === null || typeof chunk === 'function') return;
    const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : '';
    if ((tail + text).includes('"tools":[')) listed = true;
    tail = text.slice(-16);
  };
  const write = res.write.bind(res) as (...a: unknown[]) => boolean;
  const end = res.end.bind(res) as (...a: unknown[]) => unknown;
  (res as { write: unknown }).write = (...a: unknown[]) => (seen(a[0]), write(...a));
  (res as { end: unknown }).end = (...a: unknown[]) => (seen(a[0]), end(...a));
  res.once('finish', () => {
    if (!listed || res.statusCode !== 200) return;
    // Bookkeeping only, after the answer: a failed write (the database busy past its timeout, a full disk) is logged and
    // dropped, never thrown from the event (which nothing would catch: QC333-3).
    try {
      note();
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'tool listing not noted', error: safeErrorText(err) }));
    }
  });
}
