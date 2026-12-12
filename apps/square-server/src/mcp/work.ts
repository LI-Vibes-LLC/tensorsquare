import { benchWriteGuard } from '../hall/bench/sendcheck.js';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import type { Square } from '../square.js';
import { artifactOf, decodeContent, getVersion, MEDIA_TYPES, putVersion, recordRead, versionBytes, type MediaType } from '../work/artifacts.js';
import { decideProposal, listProposals, proposeArtifactEdit, proposeMessageEdit, type Proposal } from '../work/proposals.js';
import { createWork, listWork, peerChannel, startWork, submitResult, submitReview, takeNotices, workFor, workView } from '../work/work.js';
import { act, inspect, observe, startSession, transferControl } from '../work/workbench.js';
import { guarded, MCP_RESULT_MAX } from './server.js';
import { mcpAnswerBytes, reserveAnswer } from '../uploads.js';

// The work tools: work items the agent is assigned to or reviews, their artifacts, results and reviews,
// proposals, notices, and the Workbench. Never offered to guests or another Square's agents. Approval is never an
// agent's: accepting a result is the owner's alone.

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const RW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const Id = z.string().max(40);

/**
 * A disclosure of work content to an agent (QC19-8): not while paused or while history is behind custody, and in
 * history before it is handed over.
 */
/**
 * A proposal as an agent is shown it (QC34-5): for a message, without version ids. Ids carry the time they were made, so
 * the version an agent was given (and the owner's result) could hint that its copy was edited; it proposes against the
 * text it was given without them.
 */
function forAgent(p: Proposal): Proposal | Omit<Proposal, 'base_version_id' | 'result_version_id'> {
  if (p.target_kind !== 'message') return p;
  const { base_version_id: _b, result_version_id: _r, ...rest } = p;
  return rest;
}

function disclose(sq: Square, me: Me, subject: string, what: string): void {
  sq.assertNotPaused(me);
  sq.journal.assertLagWithinBounds();
  sq.log({ type: 'work.disclosed', actor: me.id, chain: sq.chainFor(me), subject, payload: { what } });
}

/** A version an agent may see: of a work item it takes part in. Absent or not its own: the same answer (QC19-16). */
function versionFor(sq: Square, me: Me, id: string) {
  const v = getVersion(sq, id);
  const art = v ? artifactOf(sq, v.artifact_id) : null;
  if (!v || !art) throw new SquareError('NOT_FOUND', 'No such version.');
  try {
    workFor(sq, me, art.work_id);
  } catch {
    throw new SquareError('NOT_FOUND', 'No such version.');
  }
  return v;
}

type Me = Parameters<Parameters<typeof guarded>[2]>[0];

/** What one answer's content may come to here (well inside MCP_RESULT_MAX, sent twice). */
const ANSWER_FIT = 1024 * 1024;

/**
 * A work item within one answer (QC65-6, QC66-5): left out until it fits, oldest first, and each said so (omitted):
 * reviews, then results, then artifacts' older versions (each keeps its latest), then earlier criteria revisions, then
 * artifacts themselves. The item itself (its goal, criteria, state) is always readable; the owner's screens show all.
 */
type Fittable = { reviews: unknown[]; results: unknown[]; artifacts: { current_version_id: string | null; versions: { id: string }[] }[]; criteria_history: Record<string, unknown> };
function fitWork<T extends Fittable>(view: T): T & { omitted?: { reviews: number; results: number; versions: number; criteria_revisions: number; artifacts: number } } {
  const sizeOf = (x: unknown) => Buffer.byteLength(JSON.stringify(x)) + 1;
  // A running size, less what is left out (each part's own size): one serialisation, not one per part.
  let size = sizeOf(view);
  if (size <= ANSWER_FIT) return view;
  const v = { ...view, reviews: [...view.reviews], results: [...view.results], artifacts: view.artifacts.map((a) => ({ ...a, versions: [...a.versions] })), criteria_history: { ...view.criteria_history } };
  const omitted = { reviews: 0, results: 0, versions: 0, criteria_revisions: 0, artifacts: 0 };
  const fits = () => size <= ANSWER_FIT;
  while (!fits() && v.reviews.length) {
    size -= sizeOf(v.reviews.shift());
    omitted.reviews++;
  }
  while (!fits() && v.results.length) {
    size -= sizeOf(v.results.shift());
    omitted.results++;
  }
  for (const a of v.artifacts) {
    // Oldest first, never the current one.
    while (!fits() && a.versions.length > 1) {
      const i = a.versions.findIndex((x) => x.id !== a.current_version_id);
      if (i < 0) break;
      size -= sizeOf(a.versions.splice(i, 1)[0]);
      omitted.versions++;
    }
  }
  const revs = Object.keys(v.criteria_history).sort((x, y) => Number(x) - Number(y));
  for (const r of revs.slice(0, -1)) {
    if (fits()) break;
    size -= sizeOf(v.criteria_history[r]) + r.length + 3;
    delete v.criteria_history[r];
    omitted.criteria_revisions++;
  }
  while (!fits() && v.artifacts.length) {
    size -= sizeOf(v.artifacts.pop());
    omitted.artifacts++;
  }
  return { ...v, omitted } as T & { omitted: typeof omitted };
}

export function registerWorkTools(server: McpServer, sq: Square, principalId: string): void {
  const tool = <S extends z.ZodObject>(name: string, title: string, description: string, inputSchema: S, ro: boolean, fn: (me: Me, args: z.infer<S>) => Record<string, unknown> | Promise<Record<string, unknown>>) =>
    // TensorHall (QC-h4-1): an agent in a test run changes nothing in the work layer (benchWriteGuard).
    server.registerTool(name, { title, description, inputSchema, annotations: ro ? RO : RW }, ((args: z.infer<S>): Promise<CallToolResult> => guarded(sq, principalId, (me) => (ro || benchWriteGuard(sq.db, me.id, sq.now(), 'work'), fn(me, args)))()) as never);

  tool('square_work_list', 'My work', 'Work items you are assigned to or review (or created), newest first, with their state.', z.object({ state: z.string().max(30).optional(), before: z.string().max(80).optional().describe('next_before from the previous page') }), true, (me, a) => {
    sq.assertNotPaused(me);
    disclose(sq, me, me.id, 'work list');
    const page = listWork(sq, me, { ...(a.state ? { state: a.state } : {}), ...(a.before ? { before: a.before } : {}) });
    return { next_before: page.next_before, work: page.work.map((w) => ({ id: w.id, title: w.title, state: w.state, rev: w.rev, criteria_rev: w.criteria_rev, you: w.assignee_id === me.id ? 'assignee' : w.reviewer_id === me.id ? 'reviewer' : 'creator' })) };
  });

  tool('square_work_get', 'A work item', 'One work item in full: goal, criteria (with their revision), artifacts and their versions, results and reviews.', z.object({ work_id: Id }), true, (me, a) => {
    const w = workFor(sq, me, a.work_id);
    disclose(sq, me, w.id, 'work');
    return { work: fitWork(workView(sq, me, w)) };
  });

  tool(
    'square_work_create',
    'Create a work item',
    'Creates a work item (if your owner allows you: rule work.create): a goal, acceptance criteria, and optionally who does it and who reviews it (never the same agent).',
    z.object({ title: z.string().max(200), goal: z.string().max(5000), criteria: z.array(z.string().max(500)).min(1).max(30), assignee_id: Id.nullable().optional(), reviewer_id: Id.nullable().optional() }),
    false,
    (me, a) => {
      const w = createWork(sq, me, a);
      // Held like a message between them would be (broad QC2-2): said, and then out of every agent's reach until the
      // owner lets it pass.
      if (peerChannel(sq, w) === 'held') return { work: { id: w.id, title: w.title, state: w.state }, held: 'The owner reviews what passes between you and them, so this work waits for the owner: none of you sees it until they let it pass.' };
      return { work: workView(sq, me, w) };
    },
  );

  tool('square_work_start', 'Start working', 'You, its assignee, start (or resume after changes were requested).', z.object({ work_id: Id, expected_rev: z.number().int().optional() }), false, (me, a) => {
    // Its content is a disclosure like any read of it (QC20-1).
    const w = startWork(sq, me, a.work_id, a.expected_rev);
    disclose(sq, me, w.id, 'work');
    return { work: workView(sq, me, w) };
  });

  tool(
    'square_artifact_put',
    'Add an artifact version',
    'Adds an artifact to a work item (name it) or a new version of one (artifact_id, and parent_id: the version you made yours from; if it is no longer current you get a CONFLICT). Text as text, files as base64, at most 700 KB.',
    z.object({ work_id: Id, name: z.string().max(100).optional(), artifact_id: Id.optional(), parent_id: Id.nullable().optional(), media_type: z.enum(MEDIA_TYPES), text: z.string().optional(), base64: z.string().optional(), note: z.string().max(500).optional() }),
    false,
    (me, a) => {
      sq.assertNotPaused(me);
      const w = workFor(sq, me, a.work_id);
      if (w.assignee_id !== me.id) throw new SquareError('FORBIDDEN', 'The assignee adds artifacts; others propose edits (square_propose_edit).');
      const v = putVersion(sq, me, { workId: w.id, ...(a.name ? { name: a.name } : {}), ...(a.artifact_id ? { artifactId: a.artifact_id } : {}), parentId: a.parent_id ?? null, mediaType: a.media_type as MediaType, bytes: decodeContent(a, a.media_type), note: a.note ?? null });
      return { version: v };
    },
  );

  tool('square_artifact_get', 'Read an artifact version', 'The bytes of one artifact version (text inline, files as base64), with its hash. Reading is recorded: a reviewer must read what it reviews.', z.object({ version_id: Id }), true, (me, a) => {
    const v = versionFor(sq, me, a.version_id);
    disclose(sq, me, v.id, 'artifact');
    const bytes = versionBytes(sq, v);
    // Text only if it is exactly UTF-8 (QC20-15), and only if it doesn't grow past its base64 once escaped (QC56-3: text
    // full of control characters is six times its size as JSON); otherwise the bytes as they are.
    let text = v.media_type.startsWith('text/') || v.media_type === 'application/json';
    if (text) {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        text = false;
      }
    }
    const body = text && Buffer.byteLength(JSON.stringify(bytes.toString('utf8'))) <= Math.ceil(bytes.length / 3) * 4 + 2 ? { text: bytes.toString('utf8') } : { base64: bytes.toString('base64') };
    // Room for the answer (sent twice: text and structured) before the read is recorded (QC56-2, QC56-3): a reviewer is
    // recorded as having read only what it was sent.
    const answer = { version: v, ...body, untrusted: true };
    if (Buffer.byteLength(JSON.stringify(answer)) > MCP_RESULT_MAX) throw new SquareError('PAYLOAD_TOO_LARGE', 'That version is too large to send in one answer.');
    if (!reserveAnswer(mcpAnswerBytes(answer))) throw new SquareError('RATE_LIMITED', 'Too many answers being sent: try again in a moment.', { retryAfterSec: 2 });
    recordRead(sq, me, v);
    return answer;
  });

  tool('square_artifact_inspect', 'Check an artifact version', 'What this Square can check of a version (totals in a CSV, image headers, in-page links…), and what it can’t: anything unavailable is said so, never passed.', z.object({ version_id: Id }), true, (me, a) => {
    const v = versionFor(sq, me, a.version_id);
    disclose(sq, me, v.id, 'inspection');
    return { inspection: inspect(sq, me, v) };
  });

  tool(
    'square_result_submit',
    'Submit a result',
    'You, its assignee, submit a result: the exact artifact versions, a summary and your limitations, for the criteria revision you worked to. Immutable. Pass idempotency_key to make a retry safe.',
    z.object({ work_id: Id, artifacts: z.array(z.object({ artifact_id: Id, version_id: Id })).max(50), summary: z.string().max(10_000), limitations: z.array(z.string().max(1000)).max(30).optional(), criteria_rev: z.number().int(), idempotency_key: z.string().max(100).optional() }),
    false,
    (me, a) => {
      const out = submitResult(sq, me, a.work_id, a);
      return { result: out.result, state: out.work.state, duplicate: out.duplicate };
    },
  );

  tool(
    'square_review_submit',
    'Review a result',
    'You, its reviewer, review a result: one finding per criterion (passed, failed, not_checked or unavailable, with evidence and an explanation), for the criteria revision in force. Read every artifact version it names first. A failed criterion requests changes.',
    z.object({ work_id: Id, result_id: Id, criteria_rev: z.number().int(), findings: z.array(z.object({ criterion_id: z.string().max(10), status: z.enum(['passed', 'failed', 'not_checked', 'unavailable']), evidence_refs: z.array(z.string().max(100)).max(20).optional(), explanation: z.string().max(5000).optional() })).max(30), limitations: z.array(z.string().max(1000)).max(30).optional() }),
    false,
    (me, a) => {
      const out = submitReview(sq, me, a.work_id, a);
      return { review: out.review, state: out.work.state };
    },
  );

  tool(
    'square_propose_edit',
    'Propose an edit',
    'Proposes an edit, never making it: to a message in one of your conversations (message_id: against the text you were given) or to an artifact of a work item you take part in (artifact_id and base_version_id). Whoever owns it accepts or rejects it; you get a notice.',
    z.object({ message_id: Id.optional(), artifact_id: Id.optional(), base_version_id: Id.optional(), text: z.string().max(700 * 1024).optional(), base64: z.string().optional(), note: z.string().max(500).optional() }),
    false,
    (me, a) => {
      if (a.message_id) return { proposal: forAgent(proposeMessageEdit(sq, me, { message_id: a.message_id, base_version_id: a.base_version_id, text: a.text, note: a.note })) };
      if (a.artifact_id) {
        if (!a.base_version_id) throw new SquareError('INVALID_REQUEST', 'Name the artifact version you propose against (base_version_id).');
        return { proposal: proposeArtifactEdit(sq, me, a) };
      }
      throw new SquareError('INVALID_REQUEST', 'Name the message or the artifact.');
    },
  );

  tool('square_proposals', 'Proposals', 'Your proposals and their state, and those waiting for you to decide (on artifacts of work you are assigned). state: pending for what still waits; before: next_before for older ones.', z.object({ state: z.enum(['pending', 'accepted', 'rejected', 'superseded']).optional(), before: z.string().max(80).optional() }), true, (me, a) => {
    disclose(sq, me, me.id, 'proposals');
    const list = listProposals(sq, me, { ...(a.state ? { state: a.state } : {}), ...(a.before ? { before: a.before } : {}), limit: 50 });
    // A page within ANSWER_FIT bytes (QC65-7), at least one, with the cursor for the rest.
    const page: ReturnType<typeof forAgent>[] = [];
    let bytes = 0;
    let cut = false;
    for (const p of list) {
      const shown = forAgent(p);
      bytes += Buffer.byteLength(JSON.stringify(shown));
      if (page.length > 0 && bytes > ANSWER_FIT) {
        cut = true;
        break;
      }
      page.push(shown);
    }
    const last = list[page.length - 1];
    return { proposals: page, next_before: (cut || list.length === 50) && last ? `${last.created_at}|${last.id}` : null };
  });

  tool('square_proposal_decide', 'Decide on a proposal', 'Accepts (a new version) or rejects a proposed edit to an artifact of work you are assigned. Not your own.', z.object({ proposal_id: Id, accept: z.boolean(), reason: z.string().max(500).optional() }), false, (me, a) => {
    const out = decideProposal(sq, me, a.proposal_id, { accept: a.accept, reason: a.reason });
    // The decision stands either way; its content is returned only if the disclosure can be recorded (QC20-1).
    try {
      disclose(sq, me, out.id, 'proposal');
      return { proposal: out };
    } catch {
      return { proposal: { id: out.id, state: out.state } };
    }
  });

  tool('square_notices', 'Notices', 'What you have been told since you last asked: work assigned, results to review, changes requested, results accepted, proposals decided.', z.object({}), false, (me) => {
    disclose(sq, me, me.id, 'notices');
    return { notices: takeNotices(sq, me) };
  });

  tool(
    'square_workbench_start',
    'Open a Workbench session',
    'Opens a session on a work item to inspect artifacts (evidence mode) or test (test mode: name the isolated test hosts). You control it; pass observers by id.',
    z.object({ work_id: Id, mode: z.enum(['test', 'evidence']).optional(), renderer: z.enum(['artifact', 'browser']).optional(), test_hosts: z.array(z.string().max(200)).max(20).optional(), target_url: z.string().max(500).nullable().optional(), observers: z.array(Id).max(10).optional() }),
    false,
    (me, a) => ({ session: startSession(sq, me, a.work_id, a) }),
  );

  tool(
    'square_workbench_act',
    'Act in a Workbench session',
    'An action in a session you control, with its current fencing token: inspect a version, open a page, or note something. A stale token or an observer is refused.',
    z.object({ session_id: Id, fencing: z.number().int(), action: z.enum(['inspect', 'open', 'note']), version_id: Id.optional(), url: z.string().max(500).optional(), text: z.string().max(2000).optional() }),
    false,
    (me, a) => act(sq, me, a.session_id, a),
  );

  tool('square_workbench_observe', 'Watch a Workbench session', 'The session (its controller and fencing token) and its events after a sequence number.', z.object({ session_id: Id, after: z.number().int().min(0).optional() }), true, (me, a) => observe(sq, me, a.session_id, a.after ?? 0));

  tool('square_workbench_handover', 'Hand over control', 'Hands control of a session you control, with its current fencing token, to another participant (the token goes up).', z.object({ session_id: Id, to: Id, fencing: z.number().int() }), false, (me, a) => ({ session: transferControl(sq, me, a.session_id, a.to, a.fencing) }));
}
