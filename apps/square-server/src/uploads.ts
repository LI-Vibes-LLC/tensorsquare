import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

// Agents' request bodies (QC38-1). /mcp and /a2a take up to 1 MB (WIRE_LIMIT); they are read only after the caller's
// credential is checked, and then only so many at once (in all, and per caller), each within an absolute deadline. Past
// either bound, the answer is 503 at once (a client retries), never a queue; a body not in within the deadline ends its
// connection. So no one, with or without a key, can hold the process's memory with unfinished uploads.

// total per gate: /mcp and /a2a (1 MB bodies) and /road/v1 (512 KB) each have one, so at most about 80 MB is held at once.
export const UPLOADS = { total: 32, perCaller: 8, deadlineMs: 15_000, maxPieces: 4096 };

export function uploadGate(callerOf: (req: Request, res: Response) => string | null) {
  let total = 0;
  const perCaller = new Map<string, number>();
  return (req: Request, res: Response, next: NextFunction) => {
    // Nothing to read (no body, whatever the method: QC39-1, a GET may carry one): nothing to bound.
    const length = req.headers['content-length'];
    if (!req.headers['transfer-encoding'] && (length === undefined || length === '0')) return next();
    const who = callerOf(req, res) ?? 'unknown';
    if (total >= UPLOADS.total || (perCaller.get(who) ?? 0) >= UPLOADS.perCaller) {
      res.set('Retry-After', '2').set('Connection', 'close');
      return void res.status(503).json({ error: 'BUSY', message: 'Too many requests being sent at once: try again in a moment.' });
    }
    total++;
    perCaller.set(who, (perCaller.get(who) ?? 0) + 1);
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      total--;
      const n = (perCaller.get(who) ?? 1) - 1;
      if (n <= 0) perCaller.delete(who);
      else perCaller.set(who, n);
    };
    const deadline = setTimeout(() => {
      release();
      req.destroy();
    }, UPLOADS.deadlineMs);
    // The parsers keep a body as the pieces it came in: one sent a byte at a time would cost an object per byte (QC41-3).
    // Real clients send a 1 MB body in tens of pieces; past MAX_PIECES the request ends. (Counted alongside the parser,
    // which starts reading in the same turn, so nothing is missed.)
    let pieces = 0;
    req.on('data', () => {
      if (++pieces > UPLOADS.maxPieces) {
        release();
        req.destroy();
      }
    });
    // Released once the body is in (the parser then has it), or the request ends some other way.
    req.on('end', release);
    req.on('close', release);
    req.on('error', release);
    next();
  };
}

const publicGates = new WeakMap<object, ReturnType<typeof uploadGate>>();

/**
 * The one gate for every body read without a credential (QC40-2): sign-in and setup, guests' join and connect, apps'
 * registration and token requests. Shared, so its bound is the Square's whatever route or address a request names
 * (per address too, under it, though an address can be made up on loopback).
 */
export function publicUploads(owner: object): ReturnType<typeof uploadGate> {
  let g = publicGates.get(owner);
  if (!g) publicGates.set(owner, (g = uploadGate((req) => `ip:${req.ip ?? ''}`)));
  return g;
}

/**
 * Calls running at once for an agent's endpoint (QC44-2 A2A, QC45-2 MCP), held until the call is done (a call may wait on
 * a long tool or an answer, its body kept): 8 per caller, 64 in all; past that, refused at once. Taken after the credential
 * and before the body is read; released by res.locals.freeCall when the handler ends, or when the request ends before the
 * handler starts (a body that never parses). The handler sets res.locals.inHandler as it starts.
 */
export const CALLS = { total: 64, perCaller: 8 };

export function callSlots(callerOf: (req: Request, res: Response) => string | null) {
  let running = 0;
  const runningBy = new Map<string, number>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const who = callerOf(req, res) ?? '';
    if (running >= CALLS.total || (runningBy.get(who) ?? 0) >= CALLS.perCaller) {
      res.set('Retry-After', '2').set('Connection', 'close');
      return void res.status(503).json({ error: 'BUSY', message: 'Too many calls at once: try again in a moment.' });
    }
    running++;
    runningBy.set(who, (runningBy.get(who) ?? 0) + 1);
    let freed = false;
    res.locals.freeCall = () => {
      if (freed) return;
      freed = true;
      running--;
      const n = (runningBy.get(who) ?? 1) - 1;
      if (n <= 0) runningBy.delete(who);
      else runningBy.set(who, n);
    };
    res.on('close', () => {
      if (!res.locals.inHandler) (res.locals.freeCall as () => void)();
    });
    next();
  };
}

/**
 * For a handler holding a call slot: a function to call when the handler settles. The slot is freed once both it has
 * and the answer has ended (QC45-2, QC49-2: an answer still being sent keeps its memory, so it keeps its slot).
 */
export function freeWhenAnswered(res: Response): () => void {
  let waiting = 2;
  const done = () => {
    if (--waiting === 0) (res.locals.freeCall as () => void)();
  };
  if (res.closed) done();
  else res.once('close', done);
  return done;
}

/**
 * Answers being sent at once, by their bytes (QC49-2): each at most perAnswer (larger, the caller's `tooLarge` answer
 * goes instead), all together at most total (past it, 503 at once), each sent within deadlineMs (a reader that stops
 * reading is cut off). An answer's bytes count until it has ended.
 */
export const ANSWERS = { perAnswer: 8 * 1024 * 1024, total: 48 * 1024 * 1024, deadlineMs: 60_000 };
let answering = 0;
/** Bytes charged to answers being sent now (tests). */
export const answersInFlight = (): number => answering;

/**
 * One answer's place in the bound on answers being sent (QC56-2). Charged the larger of what it reserved and what it has
 * written, from the moment it reserves until the answer has ended. A call that changes state when it reads (marking
 * messages or answers read, recording an artifact read) reserves room for its answer first, and fails with nothing
 * changed if there is none; what it then writes is counted against that room, not again.
 */
interface AnswerRoom {
  written: number;
  reserved: number;
  charged: number;
  /** Its response has ended (QC57-1): nothing more is charged to it, so nothing can be left charged. */
  closed: boolean;
}
const rooms = new AsyncLocalStorage<AnswerRoom>();

/** The answer this request is sending: its room, released when the response ends. Run the handler inside it. */
export function answerRoom(res: Response): AnswerRoom {
  const room: AnswerRoom = { written: 0, reserved: 0, charged: 0, closed: res.closed || res.destroyed };
  res.once('close', () => {
    room.closed = true;
    answering -= room.charged;
    room.charged = 0;
  });
  return room;
}

export function inAnswer<T>(room: AnswerRoom, fn: () => T): T {
  return rooms.run(room, fn);
}

/** Charges a room for its reservation or its writing so far; false (nothing changed) if past the bound. */
function charge(room: AnswerRoom, written: number, reserved: number): boolean {
  if (room.closed) return false;
  const want = Math.max(written, reserved);
  const delta = want - room.charged;
  if (written > ANSWERS.perAnswer || answering + delta > ANSWERS.total) return false;
  answering += delta;
  room.charged = want;
  room.written = written;
  room.reserved = reserved;
  return true;
}

/**
 * What an MCP tool result carrying `value` costs on the wire (QC57-2): the value as structured content, and again as the
 * JSON text of its text content, escaped once more, with room for the envelope.
 */
export function mcpAnswerBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json)) + 4096;
}

/**
 * Room for `bytes` more of this request's answer, before anything is read that changes state (QC56-2). True outside an
 * answer (a call made inside the Square, or a test), where nothing is sent.
 */
export function reserveAnswer(bytes: number): boolean {
  const room = rooms.getStore();
  if (!room) return true;
  return charge(room, room.written, room.reserved + bytes);
}

export function sendBounded(res: Response, body: unknown, tooLarge: () => unknown): void {
  let text = JSON.stringify(body);
  let n = Buffer.byteLength(text);
  if (n > ANSWERS.perAnswer) {
    text = JSON.stringify(tooLarge());
    n = Buffer.byteLength(text);
  }
  const room = rooms.getStore() ?? answerRoom(res);
  if (room.closed) return;
  if (!charge(room, n, room.reserved)) {
    res.set('Retry-After', '2').set('Connection', 'close');
    return void res.status(503).json({ error: 'BUSY', message: 'Too many answers being sent: try again in a moment.' });
  }
  const deadline = setTimeout(() => res.destroy(), ANSWERS.deadlineMs);
  deadline.unref();
  res.once('close', () => clearTimeout(deadline));
  res.type('application/json').send(text);
}

/**
 * An answer written in pieces by someone else (the MCP SDK's transport, QC50-1), under the same bounds as sendBounded:
 * its bytes count against `total` from the first piece until it has ended (within its room's reservation), no answer
 * past `perAnswer`, and a reader that stops reading (a piece waiting to drain for deadlineMs) is cut off. Over a bound,
 * the answer is cut off: its caller sees a failed call, never part of one passed off as whole.
 */
export function boundStream(res: Response, room: AnswerRoom = answerRoom(res)): void {
  let cut = false;
  let stalled: NodeJS.Timeout | null = null;
  const settle = () => {
    if (stalled) clearTimeout(stalled);
    stalled = null;
  };
  res.once('close', settle);
  res.on('drain', settle);
  const size = (chunk: unknown, enc: unknown): number =>
    typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof enc === 'string' ? (enc as BufferEncoding) : 'utf8') : chunk instanceof Uint8Array ? chunk.byteLength : 0;
  const take = (k: number): boolean => {
    if (cut) return false;
    if (!charge(room, room.written + k, room.reserved)) {
      cut = true;
      res.destroy();
      return false;
    }
    return true;
  };
  const waitDrain = () => {
    if (stalled) return;
    stalled = setTimeout(() => {
      cut = true;
      res.destroy();
    }, ANSWERS.deadlineMs);
    stalled.unref();
  };
  const write = res.write.bind(res) as (...a: unknown[]) => boolean;
  const end = res.end.bind(res) as (...a: unknown[]) => Response;
  res.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    if (!take(size(chunk, rest[0]))) return false;
    const ok = write(chunk, ...rest);
    if (!ok) waitDrain();
    return ok;
  }) as typeof res.write;
  res.end = ((chunk?: unknown, ...rest: unknown[]): Response => {
    if (chunk !== undefined && typeof chunk !== 'function' && !take(size(chunk, rest[0]))) return res;
    const out = end(chunk, ...rest);
    if (res.writableLength > 0) waitDrain();
    return out;
  }) as typeof res.end;
}

/**
 * A parsed body's size in JSON values, not only its bytes (QC61-4): a 1 MB body can hold hundreds of thousands of empty
 * objects, each far larger in memory than on the wire, kept while a call waits. Past `max` values, 413 before any
 * handler sees it. Counted without recursion, stopping at the bound.
 */
export const JSON_NODES_MAX = 20_000;

export function jsonNodeBound(max = JSON_NODES_MAX) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const stack: unknown[] = [req.body];
    let n = 0;
    while (stack.length) {
      const v = stack.pop();
      if (++n + stack.length > max) return void res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'That request has too many parts.' });
      if (Array.isArray(v)) for (const x of v) stack.push(x);
      else if (v && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) stack.push(x);
    }
    next();
  };
}

/**
 * Every request's body within a deadline (QC63-3): 60 s, as the server's requestTimeout was; but the owner's export
 * imports into the Bank, which it streams to disk (up to 8 GB), get the Bank's own two hours. The server's
 * requestTimeout is then only a backstop above that. A body complete in time is untouched.
 */
export const BODY_DEADLINES = { ms: 60_000, longMs: 2 * 3_600_000, long: [/^\/bank\/api\/uploads\/(chatgpt-export|package)$/] };

/** Whether a request gets the long deadline: however its path is spelled where Express and the Bank route it the same
 * (QC79-5: any case, encoded letters, doubled or trailing slashes), as the Bank's own gate classifies it. */
export function longBody(method: string, path: string): boolean {
  let route = path;
  try {
    route = decodeURIComponent(route);
  } catch {
    // not decodable: as sent (the Bank proxy refuses it)
  }
  route = route.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();
  return method === 'POST' && BODY_DEADLINES.long.some((re) => re.test(route));
}

export function bodyDeadline(req: Request, res: Response, next: NextFunction): void {
  // Any request that carries a body, whatever its method (QC64-3: a GET can carry one too).
  const framed = (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') || req.headers['transfer-encoding'] !== undefined;
  if (!framed) return next();
  const long = longBody(req.method, req.path);
  const t = setTimeout(() => {
    if (!req.complete) req.socket.destroy();
  }, long ? BODY_DEADLINES.longMs : BODY_DEADLINES.ms);
  t.unref();
  const gone = () => clearTimeout(t);
  // Cleared only when the body is in or the connection is gone (QC64-3): an early answer (401, 404) leaves an unfinished
  // body still within its deadline. (The connection's listener goes with the body, so a kept-alive one gathers none.)
  req.socket.once('close', gone);
  req.once('end', () => {
    clearTimeout(t);
    req.socket.off('close', gone);
  });
  // Answered before its body is in (QC65-3: a refusal, such as 401 to an import that isn't the owner's): the rest isn't
  // waited for, whatever its deadline; the connection closes once the answer has gone.
  res.once('finish', () => {
    if (!req.complete) req.socket.destroySoon();
  });
  next();
}
