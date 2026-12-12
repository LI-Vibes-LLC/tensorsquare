import { createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  A2A_ERRORS,
  A2A_PROTOCOL_VERSION,
  CancelTaskParams,
  GetTaskParams,
  isSquareError,
  JsonRpcRequest,
  ListTasksParams,
  partsToText,
  SendMessageParams,
  SquareError,
  type A2AAgentCard,
  type A2ATask,
  type SendMessageResult,
} from '@tensorsquare/contracts';
import type { Principal } from '../principals.js';
import { authenticateAgentKey, getPrincipal } from '../principals.js';
import type { Square } from '../square.js';
import { SETTLED_STATES, taskFor } from './tasks.js';
import { answerRoom, callSlots, freeWhenAnswered, inAnswer, jsonNodeBound, reserveAnswer, sendBounded, uploadGate } from '../uploads.js';

// The A2A v1.0 JSON-RPC binding (A2A for agent conversations, MCP kept too).
// Each agent on the roster has an endpoint, /a2a/agents/<id>: a message sent there by another agent is a message to
// that agent, and goes through exactly the same pipeline as one sent over MCP or from the owner's screen (AC-S02).
// Callers authenticate with their Square key (Bearer). Streaming and push-notification configs are not offered.

const WAIT_MS = 20_000;

/** The most one ListTasks page holds, serialized (QC55-4): within an answer's bound (uploads.ts ANSWERS.perAnswer). */
export const LIST = { bytes: 6 * 1024 * 1024 };

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly reason: string,
  ) {
    super(message);
  }
}

function errorBody(id: string | number | null, e: RpcError) {
  return {
    jsonrpc: '2.0' as const,
    id,
    error: { code: e.code, message: e.message, data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: e.reason, domain: 'a2a-protocol.org' }] },
  };
}

/** Square errors as JSON-RPC errors: ours keep their code as the reason, under the server-error code. */
function toRpc(e: unknown, notFound: number): RpcError {
  if (e instanceof RpcError) return e;
  if (isSquareError(e)) {
    if (e.code === 'NOT_FOUND') return new RpcError(notFound, e.message, notFound === A2A_ERRORS.TaskNotFoundError ? 'TASK_NOT_FOUND' : 'NOT_FOUND');
    if (e.code === 'INVALID_REQUEST' || e.code === 'PAYLOAD_TOO_LARGE') return new RpcError(A2A_ERRORS.InvalidParamsError, e.message, e.code);
    return new RpcError(-32000, e.message, e.code);
  }
  console.error(JSON.stringify({ level: 'error', msg: 'a2a', error: e instanceof Error ? e.name : 'unknown' }));
  return new RpcError(A2A_ERRORS.InternalError, 'Something went wrong on the Square.', 'INTERNAL');
}

function parse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string; path: PropertyKey[] }[] } } }, v: unknown): T {
  const r = schema.safeParse(v ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new RpcError(A2A_ERRORS.InvalidParamsError, i ? `${i.path.join('.') || 'params'}: ${i.message}` : 'Invalid params', 'INVALID_PARAMS');
  }
  return r.data;
}

export function agentCard(sq: Square, p: Principal): A2AAgentCard {
  return {
    name: p.name,
    description: p.description || `${p.name}, an agent in this Square`,
    version: '0.1.0',
    supportedInterfaces: [{ url: `${sq.config.publicUrl}/a2a/agents/${p.id}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    provider: { url: sq.config.publicUrl, organization: 'TensorSquare' },
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: true },
    securitySchemes: { square_key: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'The key this Square issued to your agent' } } },
    securityRequirements: [{ schemes: { square_key: { list: [] } } }],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'converse', name: 'Converse', description: p.description || `Ask ${p.name} something`, tags: [p.vendor ?? 'agent'] }],
  };
}

/** What MCP and A2A requests may take on the wire: a 64 KB message escaped six times over, and its envelope (QC13-14). */
export const WIRE_LIMIT = '1mb';

export function a2aRouter(sq: Square): Router {
  const r = express.Router();
  // inflate: false (QC40-3): a compressed body would go on growing after its upload slot is freed.
  const json = express.json({ limit: WIRE_LIMIT, type: ['application/json', 'application/a2a+json'], inflate: false });

  // The caller first, then the body (QC38-1): an upload without a valid key is never read, and bodies being read are
  // bounded (uploads.ts).
  const authenticate = (req: Request, res: Response, next: NextFunction) => {
    const auth = req.get('authorization') ?? '';
    const caller = auth.startsWith('Bearer ') ? authenticateAgentKey(sq.db, auth.slice(7).trim()) : null;
    if (!caller) {
      res.set('WWW-Authenticate', 'Bearer realm="tensorsquare"').status(401).json({ error: 'unauthenticated' });
      return;
    }
    res.locals.caller = caller;
    next();
  };
  const uploads = uploadGate((_req, res) => (res.locals.caller as Principal | undefined)?.id ?? null);
  // Calls running at once (QC44-2): uploads.ts callSlots.
  const callSlot = callSlots((_req, res) => (res.locals.caller as Principal).id);

  r.post('/a2a/agents/:target', authenticate, callSlot, uploads, json, jsonNodeBound(), async (req: Request, res: Response) => {
    res.locals.inHandler = true;
    const settled = freeWhenAnswered(res);
    try {
      // In its answer's room (QC56-2): ListTasks reserves what it will send before it collects any answer.
      await inAnswer(answerRoom(res), () => handle(req, res));
    } finally {
      settled();
    }
  });
  const handle = async (req: Request, res: Response) => {
    const auth = req.get('authorization') ?? '';
    const caller = res.locals.caller as Principal;
    const key = auth.slice(7).trim();
    // The credential as it is now, and the agent as it was when the call began (QC39-2): checked again once the body has
    // arrived, and before the answer goes. A key revoked, or an agent disabled or changed, meanwhile ends the call.
    const stillCaller = () => {
      const now = authenticateAgentKey(sq.db, key);
      return now !== null && now.id === caller.id && now.updated_at === caller.updated_at;
    };
    if (!stillCaller()) {
      res.set('WWW-Authenticate', 'Bearer realm="tensorsquare"').status(401).json({ error: 'unauthenticated' });
      return;
    }
    const body: unknown = req.body;
    // Echoed only as JSON-RPC allows it here (QC50-2): a string of at most 200 characters or an integer; anything else, null.
    const rawId = body && typeof body === 'object' && 'id' in body ? (body as { id: unknown }).id : null;
    const reqId = (typeof rawId === 'string' && rawId.length <= 200) || (typeof rawId === 'number' && Number.isSafeInteger(rawId)) ? (rawId as string | number) : null;
    try {
      const version = req.get('a2a-version') ?? (typeof req.query['A2A-Version'] === 'string' ? req.query['A2A-Version'] : undefined);
      // A missing version is taken as 1.0 (the spec only says an empty one means 0.3, which isn't served).
      if (version !== undefined && version.trim() !== '1.0' && version.trim() !== '1') {
        throw new RpcError(A2A_ERRORS.VersionNotSupportedError, 'This Square speaks A2A 1.0.', 'VERSION_NOT_SUPPORTED');
      }
      const rpc = JsonRpcRequest.safeParse(body);
      if (!rpc.success) throw new RpcError(A2A_ERRORS.InvalidRequestError, 'Not a JSON-RPC 2.0 request.', 'INVALID_REQUEST');
      const result = await dispatch(sq, caller, () => (stillCaller() ? authenticateAgentKey(sq.db, key) : null), String(req.params.target), rpc.data.method, rpc.data.params);
      if (!stillCaller()) {
        res.set('WWW-Authenticate', 'Bearer realm="tensorsquare"').status(401).json({ error: 'unauthenticated' });
        return;
      }
      // Bounded while it is sent (QC49-2): too large an answer is an error asking for less.
      sendBounded(res, { jsonrpc: '2.0', id: rpc.data.id ?? null, result }, () => errorBody(rpc.data.id ?? null, new RpcError(A2A_ERRORS.InvalidParamsError, 'That answer is too large: ask for fewer tasks or less history.', 'PAYLOAD_TOO_LARGE')));
    } catch (e) {
      // Errors are answers too (QC50-2): bounded the same way.
      sendBounded(res, errorBody(reqId, toRpc(e, A2A_ERRORS.InvalidParamsError)), () => errorBody(null, new RpcError(A2A_ERRORS.InternalError, 'The error was too large to send.', 'PAYLOAD_TOO_LARGE')));
    }
  };

  return r;
}

async function dispatch(sq: Square, caller: Principal, current: () => Principal | null, targetId: string, method: string, params: unknown): Promise<unknown> {
  // The other party must be on the roster and reachable by the caller; otherwise it doesn't exist as far as the
  // caller can tell (the same error for unknown and forbidden).
  const target = getPrincipal(sq.db, targetId);
  // A guest is a target too when the caller may ask it (only an explicit grant: the default rules name agents and the owner).
  const visible = target && target.status === 'active' && target.id !== caller.id && (target.kind === 'agent' || target.kind === 'owner' || target.kind === 'guest' || target.kind === 'road_agent') && sq.may(caller, 'message.ask', target);
  // Pause-all covers every method: nothing is sent or read (task reads collect answers) until the owner resumes.
  sq.assertNotPaused(caller);
  if (method !== 'SendMessage' && method !== 'GetExtendedAgentCard') sq.sweepRequests();
  switch (method) {
    case 'SendMessage': {
      const p = parse(SendMessageParams, params);
      if (p.message.role !== 'ROLE_USER') throw new RpcError(A2A_ERRORS.InvalidParamsError, 'message.role must be ROLE_USER.', 'INVALID_PARAMS');
      if (p.message.parts.some((x) => x.raw !== undefined || x.url !== undefined)) {
        throw new RpcError(A2A_ERRORS.ContentTypeNotSupportedError, 'This Square accepts text and data parts only.', 'CONTENT_TYPE_NOT_SUPPORTED');
      }
      const text = partsToText(p.message.parts);
      let task: A2ATask;
      if (p.message.taskId !== undefined) {
        // Continuing a task: the asker answering a request for input, or the one asked answering.
        const r = sq.requestFor(caller, p.message.taskId);
        const other = r ? (r.asker_id === caller.id ? r.recipient_id : r.asker_id) : null;
        if (!r || other !== targetId || (p.message.contextId !== undefined && sq.threadContext(r.thread_id) !== p.message.contextId)) {
          throw new RpcError(A2A_ERRORS.TaskNotFoundError, 'No such task.', 'TASK_NOT_FOUND');
        }
        let out: ReturnType<Square['submit']>;
        try {
          out = sq.submit({ sender: caller, binding: 'a2a', intent: 'reply', requestId: r.id, text, idempotencyKey: idem(p.message.messageId) });
        } catch (e) {
          throw toRpc(e, A2A_ERRORS.TaskNotFoundError);
        }
        task = visibleTask(sq, caller, r.id, out.context_id, p.configuration?.historyLength);
      } else {
        if (!visible) throw new RpcError(A2A_ERRORS.InvalidParamsError, "There's no agent here you can message at that address.", 'NOT_FOUND');
        let threadId: string | undefined;
        if (p.message.contextId !== undefined) {
          const t = sq.threadByContextFor(caller, p.message.contextId);
          if (!t) throw new RpcError(A2A_ERRORS.InvalidParamsError, 'Unknown contextId: start a new conversation without one.', 'NOT_FOUND');
          threadId = t.id;
        }
        const out = sq.submit({ sender: caller, binding: 'a2a', intent: 'ask', to: [target.id], threadId, text, idempotencyKey: idem(p.message.messageId) });
        const reqId = out.requests[0]?.id;
        if (!reqId) throw new RpcError(A2A_ERRORS.TaskNotFoundError, 'That message was already handled, and its task is no longer there.', 'NOT_FOUND');
        task = visibleTask(sq, caller, reqId, out.context_id, p.configuration?.historyLength);
        // Unless asked to return at once, wait a little for an agent that can answer straight away.
        if (!p.configuration?.returnImmediately && target.reachability.includes('a2a_push')) task = await waitForSettled(sq, current, reqId, task, p.configuration?.historyLength);
      }
      return { task } satisfies SendMessageResult;
    }
    case 'GetTask': {
      const p = parse(GetTaskParams, params);
      const r = sq.requestFor(caller, p.id);
      if (!r || (r.asker_id === caller.id ? r.recipient_id : r.asker_id) !== targetId) throw new RpcError(A2A_ERRORS.TaskNotFoundError, 'No such task.', 'TASK_NOT_FOUND');
      return taskFor(sq, caller, r, { historyLength: p.historyLength });
    }
    case 'CancelTask': {
      const p = parse(CancelTaskParams, params);
      const r = sq.requestFor(caller, p.id);
      if (!r || r.recipient_id !== targetId || r.asker_id !== caller.id) throw new RpcError(A2A_ERRORS.TaskNotFoundError, 'No such task.', 'TASK_NOT_FOUND');
      try {
        sq.cancelRequest(caller, r.id);
      } catch (e) {
        if (isSquareError(e) && e.code === 'CONFLICT') throw new RpcError(A2A_ERRORS.TaskNotCancelableError, e.message, 'TASK_NOT_CANCELABLE');
        throw e;
      }
      return visibleTask(sq, caller, r.id, sq.threadContext(r.thread_id));
    }
    case 'ListTasks': {
      const p = parse(ListTasksParams, params);
      const size = p.pageSize ?? 50;
      // The cursor is "<updated_ms>:<request id>" of the last task on the previous page: stable when times tie.
      let before: { ms: number; id: string } | undefined;
      if (p.pageToken) {
        const m = /^(\d{1,16}):(req_[0-9a-z]{26})$/.exec(p.pageToken);
        if (!m) throw new RpcError(A2A_ERRORS.InvalidParamsError, 'pageToken: not one this Square issued.', 'INVALID_PARAMS');
        before = { ms: Number(m[1]), id: m[2]! };
      }
      const after = p.statusTimestampAfter ? Date.parse(p.statusTimestampAfter) : undefined;
      if (after !== undefined && Number.isNaN(after)) throw new RpcError(A2A_ERRORS.InvalidParamsError, 'statusTimestampAfter: not a timestamp.', 'INVALID_PARAMS');
      // Parameters are checked first, so an unknown target and one the caller can't see answer the same way.
      if (!target) return { tasks: [], nextPageToken: '', pageSize: size, totalSize: 0 };
      // A task's A2A state depends on its answer's delivery, so a status filter is applied to each candidate, reading
      // on until the page is full (bounded).
      const tasks: ReturnType<typeof taskFor>[] = [];
      let cursor = before;
      let more = false;
      // The page fits one answer (QC55-4): each task is first looked at without taking anything, and only those that fit
      // within LIST.bytes have their answers collected (marked read); the next page starts at the first left out.
      let bytes = 0;
      let full = false;
      for (let round = 0; round < 20 && tasks.length < size && !full; round++) {
        const rows = sq.listRequestsFor(caller, { counterpart: targetId, contextId: p.contextId, limit: size + 1, before: cursor, afterMs: after });
        for (const r of rows.slice(0, size)) {
          // The filter is decided on a look that takes nothing (QC32-5): only a task the page returns reads its answer.
          const look = taskFor(sq, caller, r, { historyLength: p.historyLength ?? 0, peek: true });
          if (p.status && look.status.state !== p.status) {
            cursor = { ms: r.updated_ms, id: r.id };
            continue;
          }
          // The look carries no answer text (it takes nothing): the answer's size is added as it would be sent.
          const n = Buffer.byteLength(JSON.stringify(look)) + sq.answerBytes(r);
          if (tasks.length > 0 && bytes + n > LIST.bytes) {
            full = true;
            break;
          }
          // Room for this task's whole contribution to the page, answer or not (QC59-3), before any answer in it is
          // collected; with none, the page ends here (or, with nothing in it yet, the call is refused).
          if (!reserveAnswer(n + 256)) {
            if (tasks.length === 0) throw new SquareError('RATE_LIMITED', 'Too many answers being sent: try again in a moment.', { retryAfterSec: 2 });
            full = true;
            break;
          }
          const t = taskFor(sq, caller, r, { historyLength: p.historyLength ?? 0, reserved: true });
          bytes += n;
          cursor = { ms: r.updated_ms, id: r.id };
          if (!p.status || t.status.state === p.status) tasks.push(t);
          if (tasks.length === size) break;
        }
        more = full || rows.length > size || (tasks.length === size && rows.length > 0);
        if (full || rows.length <= size) break;
      }
      return { tasks, nextPageToken: more && cursor ? `${cursor.ms}:${cursor.id}` : '', pageSize: size, totalSize: tasks.length };
    }
    case 'GetExtendedAgentCard': {
      if (!visible) throw new RpcError(A2A_ERRORS.InvalidParamsError, "There's no agent here you can message at that address.", 'NOT_FOUND');
      return agentCard(sq, target);
    }
    case 'SendStreamingMessage':
    case 'SubscribeToTask':
      throw new RpcError(A2A_ERRORS.UnsupportedOperationError, 'Streaming is not offered; use SendMessage and GetTask.', 'UNSUPPORTED_OPERATION');
    case 'CreateTaskPushNotificationConfig':
    case 'GetTaskPushNotificationConfig':
    case 'ListTaskPushNotificationConfigs':
    case 'DeleteTaskPushNotificationConfig':
      throw new RpcError(A2A_ERRORS.PushNotificationNotSupportedError, 'Push notifications are not offered.', 'PUSH_NOTIFICATION_NOT_SUPPORTED');
    default:
      throw new RpcError(A2A_ERRORS.MethodNotFoundError, 'Unknown method.', 'METHOD_NOT_FOUND');
  }
}

/** A2A message ids become idempotency keys (a fixed-size digest of the caller's id), so resending never sends twice. */
function idem(messageId: string): string {
  return `a2a:${createHash('sha256').update(messageId).digest('hex').slice(0, 48)}`;
}

/** Waits a little for a task to settle, re-authenticating the caller each time (its key, status and current grants). */
async function waitForSettled(sq: Square, current: () => Principal | null, reqId: string, first: A2ATask, historyLength: number | undefined): Promise<A2ATask> {
  let task = first;
  const until = Date.now() + WAIT_MS;
  while (!SETTLED_STATES.has(task.status.state) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    const caller = current();
    if (!caller) throw new RpcError(-32000, 'This connection is no longer active.', 'UNAUTHENTICATED');
    sq.assertNotPaused(caller);
    const r = sq.requestFor(caller, reqId);
    if (!r) break;
    task = taskFor(sq, caller, r, { historyLength });
  }
  return task;
}

/**
 * The task as the caller may see it now; if it may no longer read it (its grants changed, the other party was
 * revoked), only what it already knows: the task's id and context, submitted.
 */
function visibleTask(sq: Square, caller: Principal, id: string, contextId: string, historyLength?: number): A2ATask {
  const r = sq.requestFor(caller, id);
  return r ? taskFor(sq, caller, r, { historyLength }) : { id, contextId, status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() } };
}
