import { mcpAnswerBytes, reserveAnswer } from './uploads.js';
import { randomUUID } from 'node:crypto';
import {
  AgentInput,
  canonicalJson,
  CONVERSATION_LIMITS,
  newId,
  nowIso,
  REQUEST_DEFAULTS,
  sha256hex,
  SquareError,
  TERMINAL_REQUEST_STATES,
  type Binding,
  type DeliveryState,
  type DeliveryView,
  type MediationMode,
  type MessageView,
  type RequestState,
  type RequestView,
  type ThreadView,
  type VersionKind,
  type VersionView,
} from '@tensorsquare/contracts';
import type { EventInput, Journal } from '@tensorsquare/history';
import { decide, findSecrets, findSecretsAcross, isHuman, MEDIATION_MODES_SET, parseRules, redactSecrets, redactTitleAndBody, resolveMediation, transformFor, type ActionId, type GrantRule } from '@tensorsquare/policy';
import { ownerPrincipalId } from './auth/owner.js';
import type { Config } from './config.js';
import type { BankLink } from './bank/link.js';
import type { Identity } from './roads/identity.js';
import { mediationRank, queueRoadCancel, roadAllows, roadMediation, roadOfAgent } from './roads/roads.js';
import { DEFAULT_WORKSPACE, getSetting, setSetting, type DB } from './db.js';
import { noteStop } from './hall/stops.js';
import { hallGate } from './hall/shape/gate.js';
import { noteRefusal } from './hall/shape/seams.js';
import './hall/joins.js'; // TensorHall (integration 4): installs the joins between H6's cards, H3's plans and the bench
import { benchReleaseGuard, inOpenBench } from './hall/bench/sendcheck.js';
import { benchPushHeld, noteRateSignal, vendorHeldFor } from './hall/bench/judge.js';
import { onSquarePaused } from './hall/bench/teardown.js';
import { type AgentPatch, checkAgentUrl, createAgent, type CreatedAgent, getPrincipal, grantsMore, initialAgentRules, isNarrowing, listPrincipals, needsOwnerProof, type OwnerProof, party, type Principal, principalView, proveOwner, recountUnreadNotices, removeAgent, rotateAgentKey, StaleDecision, updateAgent } from './principals.js';
import type { Sealer } from './sealed.js';
import type { Vault } from './vault/vault.js';

// The domain service (one service behind every interface). /api/v1, /mcp, /a2a and the worker all
// call this; none of them touches conversation tables directly. Every message passes one pipeline:
// Guard (can only reject) → Transform (mediation, per recipient) → Admit (history) → Deliver (state for the
// adapters) → Observe.

export type MessageKind = 'ask' | 'answer' | 'input' | 'post';

export interface SubmitInput {
  sender: Principal;
  binding: Binding;
  /** ask: a request to each recipient. reply: an answer (with requestId) or a message in a thread. */
  intent: 'ask' | 'reply';
  to?: string[];
  threadId?: string;
  contextId?: string;
  title?: string;
  text: string;
  requestId?: string;
  needsInput?: boolean;
  decline?: boolean;
  idempotencyKey?: string;
  /** Credentials already removed from text before it got here (an agent's answer kept by the worker): it is held as if they were still in it. */
  credentialsRemoved?: number;
  /** An agent's answer kept by the worker: the prompt (the request's message) it answers. A request moved on to a later prompt refuses it (QC31-3). */
  promptId?: string;
  /** Over a Road: the hops the exchange already made on the other Square (it can't start again from 1, QC12-8). */
  hopAtLeast?: number;
  /**
   * Checked first inside the write transaction (QC66-3): false refuses it (CONFLICT) with nothing written. The worker's
   * kept answers use it to require that their exact row and both principals' revisions are still what they were.
   */
  guard?: () => boolean;
  /** Run inside the write transaction once the message is written (QC68-7: what a handoff hands over, with it). */
  onWritten?: (messageId: string) => void;
}

export interface SubmitResult {
  thread_id: string;
  context_id: string;
  message_id: string;
  kind: MessageKind;
  deliveries: { recipient_id: string; recipient: string; state: 'held' | 'queued' | 'delivered' | 'rejected' | 'failed'; reason: string }[];
  requests: { id: string; recipient_id: string; state: RequestState }[];
  replayed: boolean;
}

export interface InboxItem {
  message_id: string;
  thread_id: string;
  context_id: string;
  thread_title: string;
  from: { id: string; name: string; vendor: string | null; kind: string };
  kind: MessageKind;
  text: string;
  sent_at: string;
  /** The request this message opens or continues, when the reader is the one asked. */
  request: { id: string; state: RequestState; expires_at: string; lease_until: string | null } | null;
  /** When this message answers a request the reader made. */
  answers_request: string | null;
  /** A handoff (B19): open it with square_handoff_open. */
  handoff: boolean;
}

interface MessageRow {
  id: string;
  thread_id: string;
  sender_id: string;
  kind: MessageKind;
  binding: Binding;
  hop: number;
  request_id: string | null;
  in_reply_to: string | null;
  digest: string;
  command_digest: string;
  loop_key: string;
  open_key: string | null;
  idempotency_key: string | null;
  created_at: string;
  created_ms: number;
}

interface RequestRow {
  id: string;
  thread_id: string;
  message_id: string;
  /** The ask that opened it (migration 2): message_id follows the latest prompt. */
  ask_message_id: string | null;
  asker_id: string;
  recipient_id: string;
  state: RequestState;
  lease_until_ms: number | null;
  expires_ms: number;
  needs_input_rounds: number;
  remote_task_id: string | null;
  answer_message_id: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
  updated_ms: number;
}

interface ThreadRow {
  id: string;
  context_id: string;
  title: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface DeliveryRow {
  message_id: string;
  recipient_id: string;
  state: DeliveryState;
  version_id: string | null;
  mode: MediationMode;
  reason: string | null;
  attempts: number;
  next_attempt_ms: number | null;
  updated_at: string;
}

const OPEN_STATES: readonly RequestState[] = ['held', 'queued', 'delivered', 'claimed', 'needs_input'];
/** How many messages from one sender may wait for the owner at once (held content is bounded, and so is Needs you). */
const MAX_HELD_PER_SENDER = 200;
/** How many open questions one agent may have waiting for the owner. */
const MAX_OPEN_TO_OWNER = 50;

export interface SquareDeps {
  db: DB;
  journal: Journal;
  config: Config;
  sealer: Sealer;
  clock?: () => number;
  /** The Square's Bank, when it has one (bank/link.ts). */
  bank?: BankLink | null;
  /** The Square's identity key (roads/identity.ts): what it signs Road requests with. */
  identity: Identity;
  /** The credential vault (vault/vault.ts): connections' secrets. */
  vault: Vault;
}

/** The most an inbox call hands over, serialized (QC53-2): well inside an MCP result (mcp/server.ts MCP_RESULT_MAX). */
export const INBOX_BYTES = 2 * 1024 * 1024;

export class Square {
  readonly db: DB;
  readonly journal: Journal;
  readonly config: Config;
  readonly sealer: Sealer;
  readonly bank: BankLink | null;
  readonly identity: Identity;
  readonly vault: Vault;
  readonly #clock: () => number;
  /** Owner decisions on one message run one at a time, so a decision is logged only if it happens. */
  readonly #decisions = new Map<string, Promise<unknown>>();

  constructor(deps: SquareDeps) {
    this.db = deps.db;
    this.journal = deps.journal;
    this.config = deps.config;
    this.sealer = deps.sealer;
    this.bank = deps.bank ?? null;
    this.identity = deps.identity;
    this.vault = deps.vault;
    this.#clock = deps.clock ?? Date.now;
  }

  now(): number {
    return this.#clock();
  }

  #iso(ms = this.#clock()): string {
    return new Date(ms).toISOString();
  }

  ownerId(): string {
    const id = ownerPrincipalId(this.db);
    if (!id) throw new SquareError('UNAUTHENTICATED', 'This Square has no owner yet.');
    return id;
  }

  /** The delegation chain for something a principal does. */
  chainFor(p: Principal): string[] {
    if (p.kind === 'agent' && p.acts_as === 'owner') return [this.ownerId(), p.id];
    // An agent of another Square: its delegation chain starts with that Square.
    if (p.kind === 'road_agent') {
      const via = roadOfAgent(this, p.id);
      if (via) return [`square:${via.road.peer_did}`, p.id];
    }
    return [p.id];
  }

  log(e: EventInput): void {
    this.journal.append(e);
  }

  /**
   * For restrictive controls (pause, reject, remove), which take effect whatever state history is in (v0.2.1 AC-28):
   * they are applied first and logged after. If the log can't be written, the gap is counted and shown in Activity
   * rather than undoing the control.
   */
  logAfterRestrictive(e: EventInput): boolean {
    try {
      this.journal.append(e);
      return true;
    } catch {
      // The gap is counted when it can be; a failure of that too is reported, never thrown: the control is committed,
      // and its answer (a key shown once, say) must still reach the owner (r2-26).
      try {
        setSetting(this.db, 'unlogged_controls', String(Number(getSetting(this.db, 'unlogged_controls') ?? '0') + 1));
      } catch {
        console.error(JSON.stringify({ level: 'error', msg: 'history gap count failed after a restrictive control', type: e.type }));
      }
      console.error(JSON.stringify({ level: 'error', msg: 'history append failed after a restrictive control', type: e.type }));
      return false;
    }
  }

  /**
   * What an off-host witness last reported: how many segments it holds, copied, and any differences it found between
   * its copy and this server's. Problems are logged loudly; the witness keeps its own record of them, which doesn't
   * depend on this server telling the truth.
   */
  recordWitness(r: { held: number; copied: number; problems: number }): void {
    const at = this.#iso();
    setSetting(this.db, 'witness_last', JSON.stringify({ ...r, at }));
    const owner = this.ownerIdOrSystem();
    this.logAfterRestrictive({ type: r.problems > 0 ? 'history.witness_alert' : 'history.witnessed', actor: owner, chain: [owner], subject: null, payload: r });
  }

  witnessStatus(): { held: number; copied: number; problems: number; at: string } | null {
    const v = getSetting(this.db, 'witness_last');
    return v ? (JSON.parse(v) as { held: number; copied: number; problems: number; at: string }) : null;
  }

  unloggedControls(): number {
    return Number(getSetting(this.db, 'unlogged_controls') ?? '0');
  }

  /** Changes that widen what anyone may do wait until history is within its custody bounds (and is written first). */
  assertMayExpand(): void {
    this.journal.assertLagWithinBounds();
  }

  // Pause-all (an emergency restrictive control: it always works, custody lag or not)

  paused(): boolean {
    return getSetting(this.db, 'paused') === '1';
  }

  /** Pausing takes effect at once, logged after. Resuming widens authority again, so it is logged first. */
  setPaused(actor: Principal, paused: boolean, opts: { via?: Principal } = {}): void {
    if (!isHuman(actor)) throw new SquareError('FORBIDDEN', 'Only the owner can pause or resume.');
    // An assistant may only pause, never resume (S4: a switch-off, in the owner's name, recorded as the assistant's).
    if (opts.via && !paused) throw new SquareError('FORBIDDEN', 'Only the owner can resume.');
    if (this.paused() === paused) return;
    if (paused) {
      // TensorHall (QC-h7-4): the pause and the teardown of every live piece of bench work commit together.
      this.db.transaction(() => (setSetting(this.db, 'paused', '1'), onSquarePaused(this))).immediate();
      const by = opts.via ?? actor;
      this.logAfterRestrictive({ type: 'square.paused', actor: by.id, chain: [by.id], subject: null, payload: opts.via ? { with_help_from: by.id } : {} });
      return;
    }
    this.assertMayExpand();
    this.log({ type: 'square.resumed', actor: actor.id, chain: [actor.id], subject: null, payload: {} });
    setSetting(this.db, 'paused', '0');
  }

  // Roster changes (the owner's), each attributed in history

  /**
   * Adding an agent widens access, so it is admitted to history first (with what was asked) and only then applied; if
   * applying fails, history says it was aborted.
   */
  addAgent(owner: Principal, raw: unknown, opts: { proof: OwnerProof; adopt?: { id: string; bank_name: string; saves: number } }): CreatedAgent {
    const adopt = opts.adopt;
    if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can add agents.');
    this.assertMayExpand();
    const parsed = AgentInput.safeParse(raw);
    if (!parsed.success) throw new SquareError('INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid agent');
    // Names and vendors are shown to other agents and written to history: never a credential (not echoed back either).
    if (findSecrets(`${parsed.data.name}\n${parsed.data.vendor ?? ''}`).length) throw new SquareError('INVALID_REQUEST', 'The name or vendor looks like a password, key or token. Choose another.');
    // Normalised and free of credentials before it is logged (a URL's user info is refused; a pasted secret in the description is removed).
    const description = findSecrets(parsed.data.description).length > 0 ? redactSecrets(parsed.data.description).body : parsed.data.description;
    const request = { ...parsed.data, description, a2a_url: parsed.data.a2a_url !== null ? checkAgentUrl(parsed.data.a2a_url, this.config.allowPrivateAgentUrls) : null };
    // The Add wizard's Access step may set its rules (deny wins; humanOnly actions stay refused whatever they say).
    const rawRules = (raw as { rules?: unknown } | null)?.rules;
    let rules: GrantRule[] | undefined;
    try {
      rules = rawRules === undefined ? undefined : parseRules(rawRules);
    } catch (e) {
      throw new SquareError('INVALID_REQUEST', (e as Error).message);
    }
    // The gate asks again at the write (createAgent); asked here first too, on the agent as it would be stored, so a
    // refusal comes before history's "adding" line (ordering only: the same question, needsOwnerProof).
    const probe = { id: 'prn_probe', kind: 'agent', role: request.role, status: 'active', rules: initialAgentRules(this.db, rules), vendor: null } as unknown as Principal;
    if (needsOwnerProof(probe)) proveOwner(opts.proof);
    this.log({ type: 'principal.adding', actor: owner.id, chain: [owner.id], subject: null, payload: { request, role: request.role, rules: rules ?? null, ...(adopt ? { adopting: adopt } : {}) } });
    let out: CreatedAgent;
    try {
      out = createAgent(this.db, this.sealer, request, this.config.allowPrivateAgentUrls, { ...(rules ? { rules } : {}), ...(adopt ? { id: adopt.id } : {}), proof: opts.proof });
    } catch (e) {
      this.logAfterRestrictive({ type: 'principal.add_aborted', actor: owner.id, chain: [owner.id], subject: null, payload: { name: parsed.data.name } });
      throw e;
    }
    this.logAfterRestrictive({ type: 'principal.added', actor: owner.id, chain: [owner.id], subject: out.principal.id, payload: { agent: principalView(out.principal), role: out.principal.role, rules: out.principal.rules, ...(adopt ? { adopted: adopt } : {}) } });
    return out;
  }

  /**
   * Adopts a historical Bank agent (after moving a standalone TensorBank in): a new agent here takes that agent's id, so its saves, voice access
   * and the history the Bank keeps under that id are its own again. It gets a fresh key and this Square's permissions;
   * the old Bank credentials stay quarantined (the migration) and are refused in Square mode anyway. Asked of the Bank
   * first: only a bot or one of the owner's own apps there (assistants and bots: adopted as an assistant), not removed,
   * not a sub-bot and not already one of this Square's may be adopted.
   * Idempotent: adopting the same id again returns that agent, with no new key. Anything else holding the id is refused.
   */
  async adoptAgent(owner: Principal, raw: unknown, opts: { proof: OwnerProof; live?: () => boolean }): Promise<{ principal: Principal; key: string | null; deliveryToken: string | null; already: boolean }> {
    const live = opts.live;
    if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can adopt agents.');
    const id = (raw as { bank_principal_id?: unknown } | null)?.bank_principal_id;
    if (typeof id !== 'string' || !/^prn_[0-9a-z]{26}$/.test(id)) throw new SquareError('INVALID_REQUEST', 'Say which historical agent (its prn_ id).');
    // One adoption of an identity at a time (QC1-5): a second, identical request waits for the first and gets its
    // agent, never a second key or a spurious conflict.
    const pending = this.#adopting.get(id);
    if (pending) {
      await pending.catch(() => undefined);
      return this.adopted(id, raw);
    }
    const run = this.#adopt(owner, id, raw, opts.proof, live);
    this.#adopting.set(id, run);
    try {
      return await run;
    } finally {
      this.#adopting.delete(id);
    }
  }

  readonly #adopting = new Map<string, Promise<unknown>>();

  /**
   * An identity already adopted here: that agent, no key; anything else holding the id is a conflict, as is a request
   * naming another role than it has (QC2-2: the same answer whichever way the request arrives).
   */
  private adopted(id: string, raw: unknown): { principal: Principal; key: null; deliveryToken: null; already: true } {
    const held = getPrincipal(this.db, id);
    const asked = (raw as { role?: unknown } | null)?.role;
    if (held && held.kind === 'agent' && held.status !== 'removed' && asked !== undefined && asked !== held.role) {
      throw new SquareError('CONFLICT', held.role === 'assistant' ? 'That identity is already one of your assistants here.' : 'That identity is already one of your bots here.');
    }
    if (held && held.kind === 'agent' && held.status !== 'removed') return { principal: held, key: null, deliveryToken: null, already: true };
    throw new SquareError('CONFLICT', 'That identity is already in use here.');
  }

  async #adopt(owner: Principal, id: string, raw: unknown, proof: OwnerProof, live?: () => boolean): Promise<{ principal: Principal; key: string | null; deliveryToken: string | null; already: boolean }> {
    if (getPrincipal(this.db, id)) return this.adopted(id, raw);
    if (!this.bank) throw new SquareError('CONFLICT', 'This Square has no Bank to adopt from.');
    const r = await this.bank.admin('GET', `/square/principals/${id}`);
    // The owner is checked again after the wait (QC1-3): a sign-out meanwhile stops the adoption before anything is made.
    if (live && !live()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
    if (getPrincipal(this.db, id)) return this.adopted(id, raw);
    if (r.status === 404) throw new SquareError('NOT_FOUND', 'Your Bank has no such agent.');
    if (r.status !== 200) throw new SquareError('INTERNAL', 'Your Bank did not answer; try again.');
    const b = r.body as { kind?: string; name?: string; adoptable?: boolean; projected?: boolean; removed?: boolean; sub_bot?: boolean; saves?: number };
    // Its role comes from its kind in the Bank, never from the request (assistants and bots, S12): a bot stays a bot, and
    // one of the owner's own apps (an assistant or ChatGPT connection) is adopted as an assistant.
    const role = b.kind === 'agent' ? 'bot' : b.kind === 'assistant' || b.kind === 'chatgpt' ? 'assistant' : null;
    if (!b.adoptable || !role) {
      const why = !role ? 'it is neither a bot nor one of your own apps' : b.removed ? 'it was removed' : b.sub_bot ? 'it is a sub-bot' : b.projected ? 'it is already one of your agents' : 'it cannot be adopted';
      throw new SquareError('CONFLICT', `That Bank principal can't be adopted: ${why}.`);
    }
    const { bank_principal_id: _id, ...agent } = raw as Record<string, unknown>;
    if (agent.role !== undefined && agent.role !== role) {
      throw new SquareError('CONFLICT', role === 'assistant' ? 'That Bank principal is one of your own apps there, so it is adopted as an assistant.' : 'That Bank principal is a bot there, so it is adopted as a bot.');
    }
    const out = this.addAgent(owner, { ...agent, role }, { proof, adopt: { id, bank_name: String(b.name ?? ''), saves: Number(b.saves ?? 0) } });
    return { ...out, already: false };
  }

  /**
   * Disabling is restrictive: applied at once, then logged. Any other change may widen access, so it is admitted to
   * history first and then applied (and recorded as aborted if applying fails).
   */
  patchAgent(owner: Principal, id: string, raw: AgentPatch, opts: { proof: OwnerProof; via?: Principal; again?: boolean }): { principal: Principal; deliveryToken: string | null } {
    if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can change agents.');
    const current = getPrincipal(this.db, id);
    if (!current || current.kind !== 'agent' || current.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
    // Everything is validated and normalised before anything is logged: no malformed value, and no credential (in a
    // URL's user info or pasted into the description), can reach history.
    const patch: AgentPatch = {};
    if (raw.description !== undefined) {
      if (raw.description.length > 500) throw new SquareError('INVALID_REQUEST', 'The description is too long (500 characters at most).');
      patch.description = findSecrets(raw.description).length > 0 ? redactSecrets(raw.description).body : raw.description;
    }
    if (raw.status !== undefined) patch.status = raw.status;
    if (raw.reachability !== undefined) patch.reachability = [...new Set(raw.reachability)];
    if (raw.a2a_url !== undefined) patch.a2a_url = checkAgentUrl(raw.a2a_url, this.config.allowPrivateAgentUrls);
    if (raw.rules !== undefined) {
      try {
        patch.rules = parseRules(raw.rules);
      } catch (e) {
        throw new SquareError('INVALID_REQUEST', (e as Error).message);
      }
    }
    // Nothing that lets it do more (QC4-2: disabling with a new description, taking away a way to be reached): applied
    // at once, then logged, so a restriction never waits for history or custody. That choice was made on the agent as
    // read here; the write checks it again on the agent as stored (B3 class I, third consult) and, if another process
    // changed it meanwhile so the patch now widens, this starts again once on the widening path.
    if (isNarrowing(current, patch) || !grantsMore(current, patch)) {
      let out;
      try {
        out = updateAgent(this.db, this.sealer, id, patch, this.config.allowPrivateAgentUrls, opts.proof, 'narrowing');
      } catch (e) {
        if (!(e instanceof StaleDecision) || opts.again) throw e instanceof StaleDecision ? new SquareError('CONFLICT', 'The agent changed meanwhile. Try again.') : e;
        return this.patchAgent(owner, id, raw, { ...opts, again: true });
      }
      // A switch-off an assistant made (S4) is recorded as its own.
      const by = opts.via ?? owner;
      this.logAfterRestrictive({ type: 'principal.updated', actor: by.id, chain: [by.id], subject: id, payload: { changes: patch, rules: out.principal.rules, ...(opts.via ? { with_help_from: by.id } : {}) } });
      return out;
    }
    // An assistant never widens anything directly (S4).
    if (opts.via) throw new SquareError('FORBIDDEN', 'That would let an agent do more: the owner confirms it in the Square.');
    // What it may do, how it is reached or whether it runs, widened: the owner's proof first (N1 item 8).
    proveOwner(opts.proof);
    this.assertMayExpand();
    this.log({ type: 'principal.updating', actor: owner.id, chain: [owner.id], subject: id, payload: { changes: patch } });
    try {
      const out = updateAgent(this.db, this.sealer, id, patch, this.config.allowPrivateAgentUrls, opts.proof, 'any');
      this.logAfterRestrictive({ type: 'principal.updated', actor: owner.id, chain: [owner.id], subject: id, payload: { changes: patch, rules: out.principal.rules } });
      return out;
    } catch (e) {
      this.logAfterRestrictive({ type: 'principal.update_aborted', actor: owner.id, chain: [owner.id], subject: id, payload: {} });
      throw e;
    }
  }

  rotateKey(owner: Principal, id: string, proof: OwnerProof): string {
    if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can change agents.');
    const key = rotateAgentKey(this.db, id, proof);
    this.logAfterRestrictive({ type: 'principal.key_rotated', actor: owner.id, chain: [owner.id], subject: id, payload: {} });
    return key;
  }

  /** Removal: keys, credential and every pending delivery to or from the agent stop at once (v0.2.1 AC-04). */
  removeAgent(owner: Principal, id: string): { canceledRequests: number; stoppedDeliveries: number } {
    if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can remove agents.');
    const out = removeAgent(this.db, id);
    this.logAfterRestrictive({ type: 'principal.removed', actor: owner.id, chain: [owner.id], subject: id, payload: out });
    return out;
  }

  assertNotPaused(p: Principal): void {
    if (!isHuman(p) && this.paused()) throw new SquareError('PAUSED', 'The owner has paused this Square. Nothing can be sent or received until they resume it.');
  }

  /** Every way an agent reads (inbox, threads, tasks): not while paused, and only with the thread.read grant. */
  assertMayRead(p: Principal): void {
    // Whom it may read from is decided per counterpart (mayReadFrom); a rule allowing reads from one agent or vendor
    // only is honoured, and a deny towards everyone leaves nothing readable.
    this.assertNotPaused(p);
  }

  /**
   * Whether a message may reach its recipient now, the first time (push, inbox, answer collection): both active, the
   * sender still allowed to write to the recipient (ask for an ask, reply otherwise), and the recipient allowed to
   * read from the sender.
   */
  deliverable(senderId: string, recipientId: string, kind: MessageKind): boolean {
    const sender = getPrincipal(this.db, senderId);
    const recipient = getPrincipal(this.db, recipientId);
    if (!sender || !recipient || sender.status !== 'active' || recipient.status !== 'active') return false;
    if (!isHuman(sender) && !this.may(sender, kind === 'ask' ? 'message.ask' : 'message.reply', recipient)) return false;
    return this.mayReadFrom(recipient, sender.id);
  }

  // Relationships

  relationshipMode(fromId: string, toId: string): MediationMode | null {
    const r = this.db.prepare('SELECT mode FROM relationships WHERE from_id = ? AND to_id = ?').get(fromId, toId) as { mode: string } | undefined;
    if (r && MEDIATION_MODES_SET.has(r.mode)) return r.mode as MediationMode;
    // No pair set by the owner: a Road's own mode for its agents (read here, never written over the owner's, QC10-2).
    return roadMediation(this, fromId, toId);
  }

  /**
   * A pair's mediation. A looser mode than applies now (fewer messages held for the owner, or none cleaned) lets more
   * through: the owner's caller may first ask for a recent proof of who is signed in (N1 item 8; broad QC1-2).
   */
  setRelationship(actor: Principal, fromId: string, toId: string, mode: MediationMode | null, opts: { confirmWidening?: () => void } = {}): void {
    if (!isHuman(actor)) throw new SquareError('FORBIDDEN', 'Only the owner can change mediation.');
    const a = getPrincipal(this.db, fromId);
    const b = getPrincipal(this.db, toId);
    if (!a || !b || a.status === 'removed' || b.status === 'removed' || a.id === b.id) throw new SquareError('NOT_FOUND', 'No such pair.');
    // Messages to the owner are never mediated: the owner sees everything anyway (and nothing of theirs is mediated).
    if (isHuman(a) || isHuman(b)) throw new SquareError('INVALID_REQUEST', 'Messages to and from you are not mediated.');
    if (mode !== null && !MEDIATION_MODES_SET.has(mode)) throw new SquareError('INVALID_REQUEST', 'Unknown mediation mode.');
    // Restrictive when what will apply asks the owner to review (QC38-5): hold, owner_edits, or a default that holds
    // (across vendors). Anything else may let more through, so it waits for history.
    // With no pair set, what applies is the Road's own mode for its agents if there is one (QC39-3), else the default.
    const after = resolveMediation(party(a), party(b), mode ?? roadMediation(this, a.id, b.id)).mode;
    const restrictive = after === 'hold' || after === 'owner_edits';
    const event = { type: 'policy.mediation_set', actor: actor.id, chain: [actor.id], subject: a.id, payload: { from: a.id, to: b.id, mode } };
    // Looser than what applies now: confirmed first, before anything is logged or changed. A narrowing never asks.
    const before = resolveMediation(party(a), party(b), this.relationshipMode(a.id, b.id)).mode;
    if (mediationRank(after) < mediationRank(before)) opts.confirmWidening?.();
    if (!restrictive) {
      this.assertMayExpand();
      this.log(event);
    }
    const now = this.#iso();
    if (mode === null) this.db.prepare('DELETE FROM relationships WHERE from_id = ? AND to_id = ?').run(a.id, b.id);
    else
      this.db
        .prepare('INSERT INTO relationships (id, workspace_id, from_id, to_id, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(from_id, to_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at')
        .run(newId('relationship'), DEFAULT_WORKSPACE, a.id, b.id, mode, now, now);
    // Looser: work held between them may be readable now, with the notices kept for it (broad QC5-4): wake-ups look again.
    if (mediationRank(after) < mediationRank(before)) recountUnreadNotices(this.db);
    if (restrictive) this.logAfterRestrictive(event);
  }

  listRelationships(): { from_id: string; to_id: string; mode: MediationMode; updated_at: string }[] {
    return this.db.prepare('SELECT from_id, to_id, mode, updated_at FROM relationships WHERE workspace_id = ? ORDER BY updated_at DESC').all(DEFAULT_WORKSPACE) as {
      from_id: string;
      to_id: string;
      mode: MediationMode;
      updated_at: string;
    }[];
  }

  /** What the owner sees for a pair: the mode that applies now and why. */
  effectiveMediation(fromId: string, toId: string): { mode: MediationMode; reason: string } | null {
    const a = getPrincipal(this.db, fromId);
    const b = getPrincipal(this.db, toId);
    if (!a || !b) return null;
    return resolveMediation(party(a), party(b), this.relationshipMode(a.id, b.id));
  }

  // Who may talk to whom

  may(actor: Principal, action: ActionId, target: Principal | null): boolean {
    const d = decide(party(actor), actor.rules, action, target ? party(target) : null);
    // Between one of our agents and another Square's, the Road decides (roads.ts roadAllows: flowing, exposed, accepted,
    // its verbs), and the owner's rules can only take away from it: an explicit deny wins, and no broad allow (such as
    // the default reply to anyone) reaches past what the Road lets cross (QC11-1).
    if (!isHuman(actor) && (actor.kind === 'road_agent' || target?.kind === 'road_agent')) return (d.allowed || d.reason === 'not_granted') && roadAllows(this, actor, action, target);
    return d.allowed;
  }

  /**
   * Whether a viewer may read what a counterpart wrote: the thread.read grant evaluated towards that counterpart, so a
   * rule denying reads from one agent or vendor holds everywhere an agent reads (inbox, threads, tasks, answers).
   */
  mayReadFrom(viewer: Principal, counterpartId: string): boolean {
    if (isHuman(viewer)) return true;
    const other = getPrincipal(this.db, counterpartId);
    return other !== null && this.may(viewer, 'thread.read', other);
  }

  /**
   * Whether a queued delivery may go out now (the worker asks right before each push): both principals active, the
   * sender still allowed to write to the recipient, the recipient still allowed to read from the sender, the request
   * (if any) still open and within its 24 hours, and history within its custody bounds.
   */
  pushAllowed(d: { message_id: string; recipient_id: string; sender_id: string; kind: MessageKind }): boolean {
    if (this.paused() || this.journal.lagExceeded()) return false;
    if (benchPushHeld(this.db, d, this.#clock())) return false; // TensorHall (QC-b4-3): bench work to a held vendor waits
    if (this.reholdIfStale(d.message_id, d.recipient_id, d.sender_id)) return false;
    if (!this.deliverable(d.sender_id, d.recipient_id, d.kind)) return false;
    const req = this.requestOfDelivery(d.message_id, d.recipient_id);
    if (req && (!OPEN_STATES.includes(req.state) || req.expires_ms <= this.#clock())) return false;
    const row = this.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(d.message_id, d.recipient_id) as { state: string } | undefined;
    return row?.state === 'queued';
  }

  /**
   * Whether a push in progress is still the one in force (QC14-1): its delivery queued at the version it read, under
   * the lease it took. Re-held, released edited or leased again meanwhile, it is abandoned before anything is sent.
   */
  dispatchCurrent(d: { message_id: string; recipient_id: string; version_id: string | null }, leaseMs: number): boolean {
    const row = this.db.prepare('SELECT state, version_id, next_attempt_ms FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(d.message_id, d.recipient_id) as { state: string; version_id: string | null; next_attempt_ms: number | null } | undefined;
    return row?.state === 'queued' && row.version_id === d.version_id && row.next_attempt_ms === leaseMs;
  }

  /** The principals this agent may ask (square_roster). Never anyone it can't reach: no existence leak. */
  rosterFor(agent: Principal): Principal[] {
    if (!this.may(agent, 'roster.read', null)) return [];
    // Guests appear only to whom an explicit grant lets ask them (the default rules name agents and the owner, QC8-6).
    return listPrincipals(this.db).filter((p) => p.id !== agent.id && p.status === 'active' && (p.kind === 'agent' || p.kind === 'owner' || p.kind === 'guest' || p.kind === 'road_agent') && this.may(agent, 'message.ask', p));
  }

  // The pipeline

  submit(input: SubmitInput): SubmitResult {
    const sender = input.sender;
    const human = isHuman(sender);

    // Guard: identity, pause, size, idempotency, addressing, grants, limits, custody. It can only reject.
    if (sender.status !== 'active') throw new SquareError('UNAUTHENTICATED', 'This connection is no longer active.');
    this.assertNotPaused(sender);
    const text = input.text;
    if (typeof text !== 'string' || text.trim().length === 0) throw new SquareError('INVALID_REQUEST', 'Say something: the message is empty.');
    if (Buffer.byteLength(text) > CONVERSATION_LIMITS.messageBytes) throw new SquareError('PAYLOAD_TOO_LARGE', `Messages are limited to ${CONVERSATION_LIMITS.messageBytes / 1024} KB.`);
    if (text.includes('\u0000')) throw new SquareError('INVALID_REQUEST', 'The message contains a NUL character.');
    // What is stored: anything shaped like a credential is removed before the message is written anywhere, in
    // the original version and in history alike. Mediation still sees that there was one.
    const found = findSecrets(text);
    let stored = found.length > 0 ? redactSecrets(text).body : text;
    // A credential split between a new conversation's title and its text (QC57-4: 'DB_PASSWORD =' and '"hunter2"') is
    // found in the two together, redacted in both, and the message is held as one whose credentials were removed.
    let splitTitle: string | undefined;
    let split = 0;
    // Always together, after each is redacted on its own (QC58-1: a credential in either must not hide one split between them).
    const ownTitle = input.title !== undefined && findSecrets(input.title).length > 0 ? redactSecrets(input.title).body : input.title;
    if (ownTitle !== undefined && findSecretsAcross([ownTitle, stored]).length > 0) {
      const r = redactTitleAndBody(ownTitle, stored);
      stored = r.body.text;
      splitTitle = r.title.text;
      split = Math.max(1, r.title.count + r.body.count);
    }
    const digest = sha256hex(stored);
    // A repeat with the same idempotency key must be the same command: intent, addressing, flags and text.
    const commandDigest = sha256hex(
      canonicalJson({
        intent: input.intent,
        to: [...new Set((input.to ?? []).map((r) => r.trim()))].sort(),
        thread: input.threadId ?? null,
        context: input.contextId ?? null,
        request: input.requestId ?? null,
        needs_input: input.needsInput === true,
        decline: input.decline === true,
        title: input.title ?? null,
        digest,
      }),
    );
    this.sweepRequests();
    // Everything below is decided and committed in one IMMEDIATE transaction on square.db: who the sender is now, the
    // addressing and grants, mediation, the limits, the history event and the rows. The server and the worker are
    // separate processes; this serialises them, so nothing decided here can be overtaken by a change made meanwhile.
    // TensorHall (H0): a send the Square's own limits stopped is counted once that transaction has rolled back
    // (hall/stops.ts); what submit returns or throws is unchanged.
    try {
    return this.db
      .transaction((): SubmitResult => {
    const current = getPrincipal(this.db, sender.id);
    if (!current || current.status !== 'active') throw new SquareError('UNAUTHENTICATED', 'This connection is no longer active.');
    // Pause too, as it is now: a pause committed by the other process since the check above holds.
    this.assertNotPaused(current);
    const inp: SubmitInput = { ...input, sender: current };
    if (input.idempotencyKey !== undefined) {
      if (!/^[A-Za-z0-9._:-]{1,100}$/.test(input.idempotencyKey)) throw new SquareError('INVALID_REQUEST', 'The idempotency key must be 1-100 letters, digits, ".", "_", ":" or "-".');
      // Stored as given: never one that is a credential (an agent might reuse its key as the retry key).
      if (findSecrets(input.idempotencyKey).length) throw new SquareError('INVALID_REQUEST', 'The idempotency key looks like a password, key or token; use another.');
      const prior = this.db.prepare('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?').get(sender.id, input.idempotencyKey) as MessageRow | undefined;
      if (prior) {
        if (prior.command_digest !== commandDigest) throw new SquareError('CONFLICT', 'That idempotency key was already used for a different message.');
        return this.#resultFor(prior, true);
      }
    }

    const plan = this.#address(inp);
    const now = this.#clock();
    const messageId = newId('message');
    const threadId = plan.thread?.id ?? newId('thread');
    const contextId = plan.thread?.context_id ?? `ctx-${randomUUID()}`;
    // A loop is the same words from the same sender in the same thread (the first message of a thread included); and
    // opening new threads with the same words to the same people is one too.
    const loopKey = sha256hex(`t:${threadId}:${digest}`);
    const openKey = plan.thread ? null : sha256hex(`n:${plan.recipients.map((r) => r.id).sort().join(',')}:${digest}`);

    if (!human && plan.hop > CONVERSATION_LIMITS.hopLimit) {
      throw new SquareError('HOP_LIMIT', `This conversation has passed between agents ${CONVERSATION_LIMITS.hopLimit} times without you; it stops here until you step in.`);
    }
    this.journal.assertLagWithinBounds();

    // Transform: the mediation mode and its effect, per recipient. Messages to the owner are never mediated (the owner
    // sees everything anyway; setRelationship refuses such pairs). Credentials already removed upstream (an agent's
    // answer kept by the worker) still count: such a message is never passed through unseen.
    const removedUpstream = (input.credentialsRemoved ?? 0) + split;
    const decisions = plan.recipients.map((r) => {
      if (isHuman(r)) return { r, mode: 'pass_through' as MediationMode, reason: 'Addressed to you', hold: false, redacted: null as string | null };
      const m = resolveMediation(party(current), party(r), this.relationshipMode(current.id, r.id));
      const t = transformFor(m.mode, text);
      if (t.action === 'hold') return { r, mode: m.mode, reason: `${m.reason}. ${t.reason}.`, hold: true, redacted: null };
      if (removedUpstream > 0) return { r, mode: m.mode, reason: `${m.reason}. It contained ${removedUpstream} credential(s), removed before it was stored.`, hold: true, redacted: null };
      return { r, mode: m.mode, reason: t.redacted ? `${m.reason}. ${t.note}.` : m.reason, hold: false, redacted: t.redacted ? t.note : null };
    });

    const givenTitle = splitTitle ?? (input.title !== undefined && findSecrets(input.title).length > 0 ? redactSecrets(input.title).body : input.title);
    const title = plan.thread?.title ?? titleFrom(givenTitle, stored);
    const kind = plan.kind;
    const iso = this.#iso(now);
    const requests: SubmitResult['requests'] = [];

    // One write transaction on square.db for the limits, history and state: the server and the worker (separate
    // processes) are serialised by it, so neither can slip past a limit the other just used up. History is written
    // inside it, before the rows that let anything be delivered; if history can't be written, nothing is.
    this.db
      .transaction(() => {
        if (input.guard && !input.guard()) throw new SquareError('CONFLICT', 'This was withdrawn meanwhile.');
        if (!human) {
          const window = now - CONVERSATION_LIMITS.loopWindowSec * 1000;
          const loop =
            this.db.prepare('SELECT 1 FROM messages WHERE sender_id = ? AND loop_key = ? AND created_ms > ?').get(sender.id, loopKey, window) ??
            (openKey ? this.db.prepare('SELECT 1 FROM messages WHERE sender_id = ? AND open_key = ? AND created_ms > ?').get(sender.id, openKey, window) : undefined);
          if (loop) throw new SquareError('LOOP_DETECTED', 'The same message was just sent here; it looks like a loop, so it was stopped. To retry a send, use the same idempotency key.');
          const recent = (this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_ms > ?').get(sender.id, now - 60_000) as { n: number }).n;
          if (recent >= CONVERSATION_LIMITS.perSenderPerMinute) {
            throw new SquareError('RATE_LIMITED', `At most ${CONVERSATION_LIMITS.perSenderPerMinute} messages a minute.`, { retryAfterSec: 60 });
          }
          // TensorHall: its one check (hall/shape/gate.ts, H-14): the bench's containment (H4), a thread's cap,
          // a pair's daily cap, a fan-out rung (H3). It only refuses (throws) or holds; never the owner's messages. A copy
          // it holds takes its reason (a bench copy is never released: benchReleaseGuard), whatever mediation decided.
          const hallHolds = hallGate(this, { senderId: current.id, human, threadId, newThread: !plan.thread, kind, recipients: decisions.map((d) => ({ id: d.r.id, human: isHuman(d.r), held: d.hold })), now });
          if (hallHolds) for (const d of decisions) if (hallHolds.has(d.r.id)) Object.assign(d, { hold: true, reason: hallHolds.get(d.r.id)!, redacted: null });
          if (decisions.some((d) => d.hold)) {
            const waiting = (this.db.prepare("SELECT COUNT(DISTINCT d.message_id) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.sender_id = ? AND d.state = 'held'").get(sender.id) as { n: number }).n;
            if (waiting >= MAX_HELD_PER_SENDER) {
              throw new SquareError('RATE_LIMITED', `${MAX_HELD_PER_SENDER} of your messages are already waiting for the owner; wait until they have been decided.`, { retryAfterSec: 300 });
            }
          }
          if (kind === 'ask' && plan.recipients.some((r) => isHuman(r))) {
            const open = (this.db.prepare("SELECT COUNT(*) AS n FROM requests r JOIN principals p ON p.id = r.recipient_id WHERE r.asker_id = ? AND p.kind IN ('owner','member') AND r.state IN ('delivered','claimed','needs_input')").get(current.id) as { n: number }).n;
            if (open >= MAX_OPEN_TO_OWNER) throw new SquareError('RATE_LIMITED', `${MAX_OPEN_TO_OWNER} of your questions to the owner are still open; wait for answers.`, { retryAfterSec: 300 });
          }
        }
        if (plan.request) {
          // The request is still where it was when addressed (another process may have moved it).
          const cur = this.db.prepare('SELECT state, message_id FROM requests WHERE id = ?').get(plan.request.id) as { state: RequestState; message_id: string } | undefined;
          if (kind === 'answer' && (!cur || (cur.state !== 'delivered' && cur.state !== 'claimed'))) throw new SquareError('CONFLICT', 'That request was answered, cancelled or expired meanwhile.');
          if (kind === 'answer' && input.promptId !== undefined && cur!.message_id !== input.promptId) throw new SquareError('CONFLICT', 'That answer is to an earlier prompt of this request.');
          if (kind === 'input' && (!cur || cur.state !== 'needs_input')) throw new SquareError('CONFLICT', "That request isn't waiting for your input any more.");
        }

        // Admit: the original and every decision, before anything can be delivered.
        this.log({
          type: 'message.submitted',
          actor: sender.id,
          chain: this.chainFor(sender),
          subject: messageId,
          payload: {
            thread_id: threadId,
            context_id: contextId,
            kind,
            binding: input.binding,
            hop: plan.hop,
            request_id: plan.request?.id ?? null,
            text: stored,
            credentials_removed: found.length + removedUpstream,
            recipients: decisions.map((d) => ({ id: d.r.id, mode: d.mode, outcome: d.hold ? 'held' : 'queued', reason: d.reason, redacted: d.redacted })),
          },
        });

        // Deliver: the state the adapters read.
        if (!plan.thread) {
          this.db.prepare('INSERT INTO threads (id, workspace_id, context_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(threadId, DEFAULT_WORKSPACE, contextId, title, sender.id, iso, iso);
        } else {
          this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(iso, threadId);
        }
        const join = this.db.prepare('INSERT OR IGNORE INTO thread_participants (thread_id, principal_id, joined_at) VALUES (?, ?, ?)');
        join.run(threadId, sender.id, iso);
        for (const d of decisions) join.run(threadId, d.r.id, iso);

        this.db
          .prepare(
            'INSERT INTO messages (id, workspace_id, thread_id, sender_id, kind, binding, hop, request_id, in_reply_to, digest, command_digest, loop_key, open_key, idempotency_key, created_at, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(messageId, DEFAULT_WORKSPACE, threadId, sender.id, kind, input.binding, plan.hop, plan.request?.id ?? null, plan.inReplyTo, digest, commandDigest, loopKey, openKey, input.idempotencyKey ?? null, iso, now);
        // The original as stored (credentials already removed: every recipient gets at most this).
        const original = this.#addVersion(messageId, 'original', stored, sender.id, found.length + removedUpstream > 0 ? 'Credentials were removed before it was stored' : null, iso);

        const ins = this.db.prepare('INSERT INTO deliveries (message_id, recipient_id, state, version_id, mode, reason, next_attempt_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const d of decisions) {
          const state: DeliveryState = d.hold ? 'held' : isHuman(d.r) ? 'delivered' : 'queued';
          ins.run(messageId, d.r.id, state, d.hold ? null : original, d.mode, d.reason, d.hold ? null : now, iso);
        }
        input.onWritten?.(messageId);

        if (kind === 'ask') {
          const insReq = this.db.prepare(
            'INSERT INTO requests (id, workspace_id, thread_id, message_id, ask_message_id, asker_id, recipient_id, state, expires_ms, delivered_at, created_at, updated_at, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          );
          for (const d of decisions) {
            const id = newId('request');
            const state: RequestState = d.hold ? 'held' : isHuman(d.r) ? 'delivered' : 'queued';
            insReq.run(id, DEFAULT_WORKSPACE, threadId, messageId, messageId, sender.id, d.r.id, state, now + REQUEST_DEFAULTS.expirySec * 1000, state === 'delivered' ? iso : null, iso, iso, now);
            requests.push({ id, recipient_id: d.r.id, state });
          }
        } else if (plan.request) {
          const req = plan.request;
          if (kind === 'answer') {
            const state: RequestState = input.decline ? 'declined' : input.needsInput ? 'needs_input' : 'answered';
            const rounds = req.needs_input_rounds + (input.needsInput ? 1 : 0);
            this.db
              .prepare("UPDATE requests SET state = ?, needs_input_rounds = ?, answer_message_id = ?, lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ? AND state IN ('delivered','claimed')")
              .run(state, rounds, messageId, iso, now, req.id);
            requests.push({ id: req.id, recipient_id: req.recipient_id, state });
          } else if (kind === 'input') {
            const held = decisions.some((d) => d.hold);
            const state: RequestState = held ? 'held' : 'queued';
            this.db
              .prepare("UPDATE requests SET state = ?, message_id = ?, answer_message_id = NULL, updated_at = ?, updated_ms = ? WHERE id = ? AND state = 'needs_input'")
              .run(state, messageId, iso, now, req.id);
            requests.push({ id: req.id, recipient_id: req.recipient_id, state });
          }
        }
      })
      .immediate();

    return {
      thread_id: threadId,
      context_id: contextId,
      message_id: messageId,
      kind,
      deliveries: decisions.map((d) => ({ recipient_id: d.r.id, recipient: d.r.name, state: d.hold ? 'held' : isHuman(d.r) ? 'delivered' : 'queued', reason: d.reason })),
      requests,
      replayed: false,
    };
      })
      .immediate();
    } catch (e) {
      noteStop(this.db, e, sender.id, input, this.#clock());
      noteRefusal(this.db, e, sender.id, this.#clock()); // TensorHall (integration 1): the gate's refusals, counted as stops are
      throw e;
    }
  }

  #addVersion(messageId: string, kind: VersionKind, body: string, authorId: string, note: string | null, iso: string): string {
    const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM message_versions WHERE message_id = ?').get(messageId) as { n: number }).n;
    const id = newId('version');
    this.db.prepare('INSERT INTO message_versions (id, message_id, seq, kind, body, author_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, messageId, seq, kind, body, authorId, note, iso);
    return id;
  }

  /**
   * Works out the thread, recipients, kind and hop of a submission, refusing what the sender may not do. Unknown and
   * forbidden recipients, threads and requests get the same answer, so an agent learns nothing about what it can't see.
   */
  #address(input: SubmitInput): { thread: ThreadRow | null; recipients: Principal[]; kind: MessageKind; hop: number; request: RequestRow | null; inReplyTo: string | null } {
    const sender = input.sender;
    const human = isHuman(sender);
    const notFound = (what: string) => new SquareError('NOT_FOUND', what);

    if (input.requestId !== undefined) {
      const req = this.#request(input.requestId);
      if (!req || (req.recipient_id !== sender.id && req.asker_id !== sender.id)) throw notFound('No such request.');
      if (req.recipient_id === sender.id && !isHuman(sender) && !req.delivered_at) throw notFound('No such request.');
      // The 24 hours are checked here, not only by the sweep: a stalled worker can't keep a request answerable.
      if (OPEN_STATES.includes(req.state) && req.expires_ms <= this.#clock()) throw new SquareError('CONFLICT', 'That request expired.');
      const thread = this.#thread(req.thread_id)!;
      const reqMsg = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(req.message_id) as MessageRow;
      if (req.recipient_id === sender.id) {
        if (input.intent !== 'reply') throw new SquareError('INVALID_REQUEST', 'Answer a request with a reply.');
        if (input.needsInput && input.decline) throw new SquareError('INVALID_REQUEST', 'Either ask for more input or decline, not both.');
        if (req.state === 'needs_input') throw new SquareError('CONFLICT', 'You already asked for more input; wait for it.');
        if (req.state === 'held' || req.state === 'queued') throw notFound('No such request.');
        if (TERMINAL_REQUEST_STATES.includes(req.state)) throw new SquareError('CONFLICT', `That request is ${req.state} already.`);
        if (input.needsInput && req.needs_input_rounds >= REQUEST_DEFAULTS.maxNeedsInputRounds) {
          throw new SquareError('INVALID_REQUEST', `You can ask for more input ${REQUEST_DEFAULTS.maxNeedsInputRounds} times at most; answer or decline now.`);
        }
        const asker = getPrincipal(this.db, req.asker_id);
        if (!asker || asker.status !== 'active') throw new SquareError('CONFLICT', 'Whoever asked is no longer here.');
        if (!this.may(sender, 'message.reply', asker)) throw notFound('No such request.');
        // An answer belongs to the exchange it answers: same hop (only relays count towards the limit).
        return { thread, recipients: [asker], kind: 'answer', hop: human ? 0 : reqMsg.hop, request: req, inReplyTo: reqMsg.id };
      }
      // The asker, answering a request for more input.
      if (input.needsInput || input.decline) throw new SquareError('INVALID_REQUEST', 'Only the one asked can ask for input or decline.');
      if (req.state !== 'needs_input') throw new SquareError('CONFLICT', "That request isn't waiting for your input.");
      const recipient = getPrincipal(this.db, req.recipient_id);
      if (!recipient || recipient.status !== 'active') throw new SquareError('CONFLICT', 'The one you asked is no longer here.');
      if (!this.may(sender, 'message.reply', recipient)) throw notFound('No such request.');
      return { thread, recipients: [recipient], kind: 'input', hop: human ? 0 : reqMsg.hop, request: req, inReplyTo: req.answer_message_id };
    }
    if (input.needsInput || input.decline) throw new SquareError('INVALID_REQUEST', 'Asking for input or declining needs the request it answers.');

    let thread: ThreadRow | null = null;
    if (input.threadId !== undefined || input.contextId !== undefined) {
      thread = input.threadId !== undefined ? this.#thread(input.threadId) : this.#threadByContext(input.contextId!);
      if (!thread || (input.threadId !== undefined && input.contextId !== undefined && thread.context_id !== input.contextId)) throw notFound('No such conversation.');
      if (!human && !this.#participant(thread.id, sender.id)) throw notFound('No such conversation.');
    }

    const action: ActionId = input.intent === 'ask' ? 'message.ask' : 'message.reply';
    let refs = input.to ?? [];
    if (refs.length === 0) {
      if (input.intent === 'ask' || !thread) throw new SquareError('INVALID_REQUEST', 'Say whom it is for.');
      // Everyone else here who is still active and may be written to (a removed participant doesn't block a reply).
      refs = this.#participantsFor(thread.id, sender).filter((id) => {
        if (id === sender.id) return false;
        const p = getPrincipal(this.db, id);
        return p !== null && p.status === 'active' && this.may(sender, 'message.reply', p);
      });
    }
    const ids = [...new Set(refs.map((r) => r.trim()))];
    if (ids.length > CONVERSATION_LIMITS.fanOut) throw new SquareError('FANOUT_LIMIT', `A message can go to ${CONVERSATION_LIMITS.fanOut} recipients at most.`);
    const recipients: Principal[] = [];
    for (const ref of ids) {
      const p = this.#resolveRecipient(ref);
      if (!p || p.id === sender.id || !this.may(sender, action, p)) throw notFound(`There's no one called ${shownRef(ref)} you can message.`);
      // Replies stay among a thread's participants; only an ask brings someone new in.
      if (thread && input.intent === 'reply' && !human && !this.#participantsFor(thread.id, sender).includes(p.id)) throw notFound(`There's no one called ${shownRef(ref)} you can message.`);
      recipients.push(p);
    }
    if (recipients.length === 0) throw new SquareError('INVALID_REQUEST', 'There is no one else in this conversation.');
    const uniq = [...new Map(recipients.map((p) => [p.id, p])).values()];

    // An agent's ask or post relays what it last received in the thread: one hop more. The owner's messages are hop 0,
    // so the owner stepping in starts the count again.
    let hop = 0;
    if (!human) {
      const received = thread
        ? (this.db
            .prepare("SELECT m.hop AS h FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.thread_id = ? AND d.recipient_id = ? AND d.state IN ('delivered','read') ORDER BY m.created_ms DESC, m.id DESC LIMIT 1")
            .get(thread.id, sender.id) as { h: number } | undefined)
        : undefined;
      hop = (received?.h ?? 0) + 1;
    }
    // Arriving over a Road, it is the same exchange as on the other Square: its hops count from there (QC12-8).
    if (!human && input.hopAtLeast !== undefined) {
      hop = Math.max(hop, input.hopAtLeast);
    }
    return { thread, recipients: uniq, kind: input.intent === 'ask' ? 'ask' : 'post', hop, request: null, inReplyTo: null };
  }

  #resolveRecipient(ref: string): Principal | null {
    if (/^prn_[0-9a-z]{26}$/.test(ref)) {
      const p = getPrincipal(this.db, ref);
      return p && p.status === 'active' && p.workspace_id === DEFAULT_WORKSPACE ? p : null;
    }
    if (ref.length === 0 || ref.length > 48) return null;
    // By name: the roster's own (a guest's name is only its label and may repeat one here: a guest is addressed by id).
    const matches = listPrincipals(this.db).filter((p) => p.status === 'active' && p.kind !== 'guest' && p.name.toLowerCase() === ref.toLowerCase());
    return matches.length === 1 ? matches[0]! : null;
  }

  #thread(id: string): ThreadRow | null {
    if (typeof id !== 'string' || id.length > 40) return null;
    return (this.db.prepare('SELECT * FROM threads WHERE id = ? AND workspace_id = ?').get(id, DEFAULT_WORKSPACE) as ThreadRow | undefined) ?? null;
  }

  #threadByContext(contextId: string): ThreadRow | null {
    if (typeof contextId !== 'string' || contextId.length > 200) return null;
    return (this.db.prepare('SELECT * FROM threads WHERE context_id = ? AND workspace_id = ?').get(contextId, DEFAULT_WORKSPACE) as ThreadRow | undefined) ?? null;
  }

  threadByContextFor(viewer: Principal, contextId: string): ThreadRow | null {
    const t = this.#threadByContext(contextId);
    return t && (isHuman(viewer) || this.#participant(t.id, viewer.id)) ? t : null;
  }

  /**
   * Whether a principal takes part in a thread as far as it can tell: it sent something there, or something there was
   * delivered to it. Being addressed by a message still held (or stopped) doesn't count.
   */
  #participant(threadId: string, principalId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM messages m WHERE m.thread_id = ? AND (m.sender_id = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient_id = ? AND d.state IN ('delivered','read'))) LIMIT 1",
        )
        .get(threadId, principalId, principalId) !== undefined
    );
  }

  /** The participants a viewer may know of: for the owner all of them; for an agent, itself, whom it wrote to and who wrote to it. */
  #participantsFor(threadId: string, viewer: Principal): string[] {
    if (isHuman(viewer)) return (this.db.prepare('SELECT principal_id FROM thread_participants WHERE thread_id = ? ORDER BY joined_at').all(threadId) as { principal_id: string }[]).map((r) => r.principal_id);
    const rows = this.db
      .prepare(
        `SELECT d.recipient_id AS id FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.thread_id = ? AND m.sender_id = ?
         UNION SELECT m.sender_id AS id FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.thread_id = ? AND d.recipient_id = ? AND d.state IN ('delivered','read')`,
      )
      .all(threadId, viewer.id, threadId, viewer.id) as { id: string }[];
    return [viewer.id, ...rows.map((r) => r.id).filter((id) => id !== viewer.id)];
  }

  #request(id: string): RequestRow | null {
    if (typeof id !== 'string' || id.length > 40) return null;
    return (this.db.prepare('SELECT * FROM requests WHERE id = ? AND workspace_id = ?').get(id, DEFAULT_WORKSPACE) as RequestRow | undefined) ?? null;
  }

  /** The result of an earlier submission with the same idempotency key, as it stands now. */
  #resultFor(m: MessageRow, replayed: boolean): SubmitResult {
    const thread = this.#thread(m.thread_id)!;
    const ds = this.db.prepare('SELECT d.*, p.name FROM deliveries d JOIN principals p ON p.id = d.recipient_id WHERE d.message_id = ?').all(m.id) as (DeliveryRow & { name: string })[];
    const reqs =
      m.kind === 'ask'
        ? (this.db.prepare('SELECT id, recipient_id, state FROM requests WHERE ask_message_id = ? OR (ask_message_id IS NULL AND message_id = ?)').all(m.id, m.id) as { id: string; recipient_id: string; state: RequestState }[])
        : m.request_id
          ? (this.db.prepare('SELECT id, recipient_id, state FROM requests WHERE id = ?').all(m.request_id) as { id: string; recipient_id: string; state: RequestState }[])
          : [];
    return {
      thread_id: thread.id,
      context_id: thread.context_id,
      message_id: m.id,
      kind: m.kind,
      // As things stand now (a rejected or failed delivery says so); an agent sees no reason the owner gave for stopping it.
      deliveries: ds.map((d) => ({
        recipient_id: d.recipient_id,
        recipient: d.name,
        state: d.state === 'held' ? 'held' : d.state === 'queued' ? 'queued' : d.state === 'rejected' ? 'rejected' : d.state === 'failed' ? 'failed' : 'delivered',
        reason: d.state === 'rejected' && m.sender_id !== this.ownerIdOrSystem() ? 'Not delivered' : (d.reason ?? ''),
      })),
      requests: reqs,
      replayed,
    };
  }

  // Reading, as an agent

  /**
   * What is waiting for an agent: messages delivered to it it hasn't read (their delivered version only), and with
   * claim, a 30-minute lease on the requests among them. Reading is logged.
   */
  /**
   * Before a first delivery (inbox, push, answer collection): if the mediation for this pair now asks the owner to
   * review it and this queued copy was never reviewed, it goes back to being held (QC12-1). True when it was re-held.
   */
  /** The mediation a queued copy now needs review under, if it does (changing nothing): the inbox re-holds it. */
  staleMediation(messageId: string, recipientId: string, senderId: string): string | null {
    const d = this.db.prepare("SELECT mode, reviewed_at FROM deliveries WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").get(messageId, recipientId) as { mode: string; reviewed_at: string | null } | undefined;
    // The owner released this very delivery (QC36-7): it was reviewed, whatever its mode said.
    if (!d || d.reviewed_at) return null;
    const recipient = getPrincipal(this.db, recipientId);
    if (!recipient || isHuman(recipient)) return null;
    const mode = this.effectiveMediation(senderId, recipientId)?.mode;
    const reviewed = (m: string | undefined) => m === 'hold' || m === 'owner_edits';
    return reviewed(mode) && !reviewed(d.mode) ? mode! : null;
  }

  reholdIfStale(messageId: string, recipientId: string, senderId: string): boolean {
    const mode = this.staleMediation(messageId, recipientId, senderId);
    if (!mode) return false;
    this.db
      .transaction(() => {
        const iso = this.#iso();
        this.db.prepare("UPDATE deliveries SET state = 'held', mode = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").run(mode, iso, messageId, recipientId);
        this.db.prepare("UPDATE requests SET state = 'held', updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").run(iso, this.#clock(), messageId, recipientId);
      })
      .immediate();
    return true;
  }

  /**
   * Whether the agent's inbox would hand it anything now, by the inbox's own rules (who may reach it, requests not
   * ended), changing nothing: what a wake-up may say (QC26-5). Activity it can't read never wakes it.
   */
  hasReadableWaiting(agent: Principal): boolean {
    return this.readableWaiting(agent, 1).length > 0;
  }

  /**
   * The messages the inbox would hand the agent now (at most `limit`), changing nothing: by who may reach it, ended
   * requests, and mediation as it is now (a copy that would be held again isn't among them, QC27-3). Mediation is
   * applied before the limit (QC28-4): the candidates are read page by page until enough are readable or none are
   * left, so stale copies ahead of a readable message never hide it. `only` narrows it to those messages; `unseenBy`
   * leaves out those a wake subscription already woke for (wake_seen), so a wake check reaches new items however many
   * old ones wait ahead of them (QC30-2).
   */
  readableWaiting(agent: Principal, limit = 200, opts: { only?: string[]; unseenBy?: string } = {}): string[] {
    const only = opts.only;
    if (only && only.length === 0) return [];
    const now = this.#clock();
    const roster = listPrincipals(this.db).filter((p) => p.status === 'active' && p.id !== agent.id);
    const askers = roster.filter((p) => this.deliverable(p.id, agent.id, 'ask')).map((p) => p.id);
    const repliers = roster.filter((p) => this.deliverable(p.id, agent.id, 'post')).map((p) => p.id);
    const inList = (ids: string[]) => (ids.length ? ids.map(() => '?').join(',') : "''");
    const narrow =
      (only ? `AND d.message_id IN (${inList(only)})` : '') +
      (opts.unseenBy ? " AND NOT EXISTS (SELECT 1 FROM wake_seen w WHERE w.subscription_id = ? AND w.item = 'd:' || d.message_id)" : '');
    // M1-13: as the inbox leaves them out (QC-b6-6), a bench copy waiting while this agent's vendor is held isn't
    // readable: it never wakes the agent or starts its helper for an item the inbox won't hand over.
    const benchHeld = vendorHeldFor(this.db, agent.id, now);
    const heldClause = benchHeld ? "AND NOT (d.state = 'queued' AND EXISTS (SELECT 1 FROM hall_bench_threads b WHERE b.thread_id = m.thread_id AND (b.open = 1 OR b.contain_until_ms > ?)))" : '';
    const page = this.db.prepare(
      `SELECT d.message_id, d.state, m.sender_id FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.recipient_id = ? AND d.state IN ('queued','delivered') ${narrow}
         AND ((m.kind = 'ask' AND m.sender_id IN (${inList(askers)})) OR (m.kind != 'ask' AND m.sender_id IN (${inList(repliers)})))
         AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.message_id = d.message_id AND r.recipient_id = d.recipient_id AND r.expires_ms <= ?)
         AND NOT EXISTS (SELECT 1 FROM requests r WHERE (r.message_id = d.message_id OR r.id = m.request_id) AND r.recipient_id = d.recipient_id
                           AND r.state IN ('answered','declined','expired','canceled','rejected'))
           -- A question asked back (needs input) whose request then ended or expired goes nowhere (QC31-2).
           AND NOT (m.kind = 'answer' AND EXISTS (SELECT 1 FROM requests q WHERE q.id = m.request_id
                      AND (q.state IN ('canceled','expired','rejected') OR (q.state NOT IN ('answered','declined') AND q.expires_ms <= ?))))
           ${heldClause}
       ORDER BY m.created_ms, d.message_id LIMIT ? OFFSET ?`,
    );
    const PAGE = 200;
    const out: string[] = [];
    for (let offset = 0; out.length < limit; offset += PAGE) {
      const rows = page.all(agent.id, ...(only ?? []), ...(opts.unseenBy ? [opts.unseenBy] : []), ...askers, ...repliers, now, now, ...(benchHeld ? [now] : []), PAGE, offset) as { message_id: string; state: string; sender_id: string }[];
      for (const r of rows) {
        if (r.state === 'queued' && this.staleMediation(r.message_id, agent.id, r.sender_id)) continue;
        out.push(r.message_id);
        if (out.length >= limit) break;
      }
      if (rows.length < PAGE) break;
    }
    return out;
  }

  inbox(agent: Principal, opts: { claim?: boolean; limit?: number } = {}): InboxItem[] {
    this.assertMayRead(agent);
    this.sweepRequests();
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
    const now = this.#clock();
    // Who may reach this agent now, worked out over the (small) roster and applied in the query, before the limit: a
    // sender whose grant was revoked, or whom the agent may not read from, is left queued and never blocks the rest.
    const roster = listPrincipals(this.db).filter((p) => p.status === 'active' && p.id !== agent.id);
    const askers = roster.filter((p) => this.deliverable(p.id, agent.id, 'ask')).map((p) => p.id);
    const repliers = roster.filter((p) => this.deliverable(p.id, agent.id, 'post')).map((p) => p.id);
    const inList = (ids: string[]) => (ids.length ? ids.map(() => '?').join(',') : "''");
    // TensorHall (QC-b6-6): while this agent's vendor is held, its first deliveries in bench work wait (QC-b5-2). They are
    // left out here, before the page's limit, so they never fill a page and hold up anything else for the agent.
    const benchHeld = vendorHeldFor(this.db, agent.id, now);
    const heldClause = benchHeld ? "AND NOT (d.state = 'queued' AND EXISTS (SELECT 1 FROM hall_bench_threads b WHERE b.thread_id = m.thread_id AND (b.open = 1 OR b.contain_until_ms > ?)))" : '';
    const select = (only?: string[]) => this.db
      .prepare(
        `SELECT d.message_id, d.version_id, d.state, m.thread_id, m.sender_id, m.kind, m.created_at, m.request_id, v.body, t.context_id, t.title
         FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN message_versions v ON v.id = d.version_id JOIN threads t ON t.id = m.thread_id
         WHERE d.recipient_id = ? AND d.state IN ('queued','delivered') ${only ? `AND d.message_id IN (${inList(only)})` : ''}
           AND ((m.kind = 'ask' AND m.sender_id IN (${inList(askers)})) OR (m.kind != 'ask' AND m.sender_id IN (${inList(repliers)})))
           AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.message_id = d.message_id AND r.recipient_id = d.recipient_id AND r.expires_ms <= ?)
           -- An ask, or a follow-up to it, whose request already ended (cancelled, expired, decided) is not delivered (QC15-5).
           AND NOT EXISTS (SELECT 1 FROM requests r WHERE (r.message_id = d.message_id OR r.id = m.request_id) AND r.recipient_id = d.recipient_id
                             AND r.state IN ('answered','declined','expired','canceled','rejected'))
           -- A question asked back (needs input) whose request then ended or expired goes nowhere (QC31-2).
           AND NOT (m.kind = 'answer' AND EXISTS (SELECT 1 FROM requests q WHERE q.id = m.request_id
                      AND (q.state IN ('canceled','expired','rejected') OR (q.state NOT IN ('answered','declined') AND q.expires_ms <= ?))))
           ${heldClause}
         ORDER BY m.created_ms LIMIT ?`,
      )
      .all(agent.id, ...(only ?? []), ...askers, ...repliers, now, now, ...(benchHeld ? [now] : []), limit) as {
      message_id: string;
      version_id: string;
      state: string;
      thread_id: string;
      sender_id: string;
      kind: MessageKind;
      created_at: string;
      request_id: string | null;
      body: string;
      context_id: string;
      title: string;
    }[];
    // Mediation is re-checked for exactly what is about to be handed over, before the first delivery (QC12-1), in
    // bounded work (QC18-11): a queued copy whose pair now needs review goes back to held, and the page is read again;
    // never the whole backlog at once.
    let rows = select();
    let exhausted = false;
    for (let pass = 0; pass < 5; pass++) {
      const reheld = rows.filter((r) => r.state === 'queued' && this.reholdIfStale(r.message_id, agent.id, r.sender_id));
      if (reheld.length === 0) break;
      exhausted = pass === 4;
      rows = exhausted ? rows.filter((r) => !reheld.includes(r)) : select();
    }
    // Past that bounded budget, stale copies may still lie ahead: what is handed over is chosen past them (QC29-3), by
    // the same rules a wake-up goes by (changing nothing about them), so a wake never leads to an empty inbox while
    // something readable waits.
    if (exhausted && rows.length < limit) {
      const ids = this.readableWaiting(agent, limit);
      rows = ids.length ? select(ids) : [];
    }
    if (rows.length === 0) return [];
    // What is handed over fits in one answer (QC53-2: an answer too large to send must not mark anything read): the
    // messages that fit within INBOX_BYTES serialized, at least one; the rest stay waiting for the next call.
    let bytes = 0;
    let kept = 0;
    rows = rows.filter((r, i) => {
      // In UTF-8 bytes, as MCP's bound counts them (QC54-1), with the item's other fields.
      bytes += Buffer.byteLength(JSON.stringify([r.body, r.title, r.context_id, r.thread_id, r.message_id, r.sender_id])) + 512;
      const keep = i === 0 || bytes <= INBOX_BYTES;
      if (keep) kept = bytes;
      return keep;
    });
    bytes = kept;
    // Room for the answer in the bound on answers being sent, before anything is marked read (QC56-2): an MCP answer
    // carries the items twice (text and structured), with room for their envelope.
    // Sized as MCP sends it (QC57-2): structured, and again as escaped text.
    // With what each item carries besides (QC58-4): its sender's name and vendor, and its request (id, state, times),
    // allowed for generously.
    const senders = new Map(roster.map((p) => [p.id, p]));
    const sized = rows.map((r) => [r.body, r.title, r.context_id, r.thread_id, r.message_id, r.sender_id, r.kind, r.created_at, r.request_id, senders.get(r.sender_id)?.name ?? '', senders.get(r.sender_id)?.vendor ?? '', 'x'.repeat(600)]);
    if (!reserveAnswer(mcpAnswerBytes(sized))) throw new SquareError('RATE_LIMITED', 'Too many answers being sent: try again in a moment.', { retryAfterSec: 2 });
    // Reading is covered traffic: it waits, like sending, while history is too far behind custody.
    this.journal.assertLagWithinBounds();
    this.log({ type: 'delivery.read', actor: agent.id, chain: this.chainFor(agent), subject: null, payload: { messages: rows.map((r) => r.message_id), versions: rows.map((r) => r.version_id), claim: opts.claim === true } });
    const iso = this.#iso(now);
    const items: InboxItem[] = [];
    this.db
      .transaction(() => {
        // Each delivery is taken only if it is still as it was chosen (QC29-4): the same version, still waiting, its request
        // (or the one it follows up) neither ended nor expired by now. One stopped meanwhile (by the worker, say) is left.
        const mark = this.db.prepare(
          `UPDATE deliveries SET state = 'read', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('queued','delivered') AND version_id = ?
             AND NOT EXISTS (SELECT 1 FROM requests r JOIN messages m ON m.id = deliveries.message_id
                             WHERE (r.message_id = m.id OR r.id = m.request_id) AND r.recipient_id = deliveries.recipient_id
                               AND (r.state IN ('answered','declined','expired','canceled','rejected') OR (r.message_id = m.id AND r.expires_ms <= ?)))
             AND NOT EXISTS (SELECT 1 FROM messages m JOIN requests q ON q.id = m.request_id WHERE m.id = deliveries.message_id AND m.kind = 'answer'
                             AND (q.state IN ('canceled','expired','rejected') OR (q.state NOT IN ('answered','declined') AND q.expires_ms <= ?)))`,
        );
        const taken = this.#clock();
        for (const r of rows) {
          // TensorHall (QC-b5-2): a first delivery in bench work to an agent whose vendor is held waits, under this lock, as a
          // push does (QC-b4-3): left queued, handed over once the hold ends.
          if (r.state === 'queued' && benchPushHeld(this.db, { message_id: r.message_id, recipient_id: agent.id }, taken)) continue;
          if (mark.run(iso, r.message_id, agent.id, r.version_id, taken, taken).changes !== 1) continue;
          const sender = getPrincipal(this.db, r.sender_id)!;
          // The request this opens or continues (the reader was asked), or the one it answers (the reader asked).
          const asked = this.db.prepare("SELECT * FROM requests WHERE message_id = ? AND recipient_id = ?").get(r.message_id, agent.id) as RequestRow | undefined;
          let request: InboxItem['request'] = null;
          if (asked && OPEN_STATES.includes(asked.state)) {
            let state = asked.state === 'queued' ? 'delivered' : asked.state;
            let lease: number | null = asked.lease_until_ms;
            if (opts.claim && (state === 'delivered' || (state === 'claimed' && (lease ?? 0) < now))) {
              state = 'claimed';
              lease = now + REQUEST_DEFAULTS.leaseSec * 1000;
            }
            this.db
              .prepare("UPDATE requests SET state = ?, lease_until_ms = ?, delivered_at = COALESCE(delivered_at, ?), updated_at = ?, updated_ms = ? WHERE id = ? AND state IN ('queued','delivered','claimed')")
              .run(state, lease, iso, iso, now, asked.id);
            request = { id: asked.id, state: state as RequestState, expires_at: this.#iso(asked.expires_ms), lease_until: lease ? this.#iso(lease) : null };
          }
          const answers = r.kind === 'answer' && r.request_id ? r.request_id : null;
          items.push({
            message_id: r.message_id,
            thread_id: r.thread_id,
            context_id: r.context_id,
            thread_title: this.#titleFor(this.#thread(r.thread_id)!, agent),
            from: { id: sender.id, name: sender.name, vendor: sender.vendor, kind: sender.kind },
            kind: r.kind,
            text: r.body,
            sent_at: r.created_at,
            request,
            answers_request: answers,
            handoff: !!this.db.prepare('SELECT 1 FROM message_handoffs WHERE message_id = ?').get(r.message_id),
          });
        }
      })
      .immediate();
    return items;
  }

  /** A thread as this viewer may see it: for an agent, only what it sent and what was delivered to it. */
  threadFor(viewer: Principal, threadId: string, limit = 50, before?: string): { thread: ThreadView; messages: MessageView[]; earlier: string | null } | null {
    const t = this.#thread(threadId);
    if (!t) return null;
    const human = isHuman(viewer);
    if (!human) {
      this.assertMayRead(viewer);
      if (!this.#participant(t.id, viewer.id)) return null;
      this.journal.assertLagWithinBounds();
    }
    const n = Math.min(Math.max(limit, 1), 200);
    // For an agent, what it may see is chosen in the query, before the limit: its own messages, and those delivered to
    // it by senders it may read from. The limit can't then reveal how much else happened in the thread.
    let rows: MessageRow[];
    // Paging back through a long conversation (QC14-7; for agents too, QC32-6): "created_ms|id" of the earliest message
    // shown. One more than shown is read, to know whether there is an earlier page.
    const [ms, id] = (before ?? '').split('|');
    const paged = !!ms && !!id && /^\d{1,16}$/.test(ms);
    if (human) {
      rows =
        paged
          ? (this.db.prepare('SELECT * FROM messages WHERE thread_id = ? AND (created_ms < ? OR (created_ms = ? AND id < ?)) ORDER BY created_ms DESC, id DESC LIMIT ?').all(t.id, Number(ms), Number(ms), id, n + 1) as MessageRow[])
          : (this.db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_ms DESC, id DESC LIMIT ?').all(t.id, n + 1) as MessageRow[]);
    } else {
      const readable = (this.db.prepare('SELECT DISTINCT sender_id FROM messages WHERE thread_id = ?').all(t.id) as { sender_id: string }[])
        .map((r) => r.sender_id)
        .filter((id) => id !== viewer.id && this.mayReadFrom(viewer, id));
      rows = this.db
        .prepare(
          `SELECT m.* FROM messages m WHERE m.thread_id = ? AND (m.sender_id = ? OR (m.sender_id IN (${readable.map(() => '?').join(',') || "''"})
             AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient_id = ? AND d.state IN ('delivered','read') AND d.version_id IS NOT NULL)))
             ${paged ? 'AND (m.created_ms < ? OR (m.created_ms = ? AND m.id < ?))' : ''}
           ORDER BY m.created_ms DESC, m.id DESC LIMIT ?`,
        )
        // What it may see is chosen before the page and its cursor, so neither tells it anything more.
        .all(t.id, viewer.id, ...readable, viewer.id, ...(paged ? [Number(ms), Number(ms), id] : []), n + 1) as MessageRow[];
    }
    const more = rows.length > n;
    if (more) rows = rows.slice(0, n);
    const earliest = rows[rows.length - 1];
    const earlier = more && earliest ? `${earliest.created_ms}|${earliest.id}` : null;
    const messages: MessageView[] = [];
    for (const m of rows.reverse()) {
      const view = this.#messageView(m, viewer);
      if (view) messages.push(view);
    }
    if (!human) this.log({ type: 'thread.read', actor: viewer.id, chain: this.chainFor(viewer), subject: t.id, payload: { messages: messages.map((m) => m.id) } });
    return { thread: this.#threadView(t, viewer), messages, earlier };
  }

  #threadView(t: ThreadRow, viewer: Principal): ThreadView {
    const participants = this.#participantsFor(t.id, viewer);
    const held = isHuman(viewer)
      ? (this.db.prepare("SELECT COUNT(DISTINCT d.message_id) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ? AND d.state = 'held'").get(t.id) as { n: number }).n
      : 0;
    return { id: t.id, context_id: t.context_id, title: this.#titleFor(t, viewer), participants, created_at: t.created_at, updated_at: this.#updatedFor(t, viewer), held };
  }

  /**
   * When a thread last changed, as this viewer may know it: for an agent, its newest message it could read (its own, or
   * delivered to it by a sender it may read from), never activity it can't see (a held message, one to others).
   */
  #updatedFor(t: ThreadRow, viewer: Principal): string {
    if (isHuman(viewer)) return t.updated_at;
    const senders = (this.db.prepare('SELECT DISTINCT sender_id FROM messages WHERE thread_id = ?').all(t.id) as { sender_id: string }[])
      .map((r) => r.sender_id)
      .filter((id) => id === viewer.id || this.mayReadFrom(viewer, id));
    if (!senders.length) return t.created_at;
    const row = this.db
      .prepare(
        `SELECT MAX(m.created_at) AS at FROM messages m LEFT JOIN deliveries d ON d.message_id = m.id AND d.recipient_id = ?
         WHERE m.thread_id = ? AND m.sender_id IN (${senders.map(() => '?').join(',')}) AND (m.sender_id = ? OR d.state IN ('delivered','read'))`,
      )
      .get(viewer.id, t.id, ...senders, viewer.id) as { at: string | null };
    return row.at ?? t.created_at;
  }

  /**
   * A thread's title as this viewer may see it. The stored title comes from the first message as written (or its
   * sender), which a recipient may never have received in that form; so an agent sees its own title, or one made from
   * the first message it can see.
   */
  #titleFor(t: ThreadRow, viewer: Principal): string {
    if (isHuman(viewer) || t.created_by === viewer.id) return t.title;
    // Only from a message the viewer could read now: delivered to it (not merely queued) by a sender it may read from.
    const readable = (this.db.prepare('SELECT DISTINCT sender_id FROM messages WHERE thread_id = ?').all(t.id) as { sender_id: string }[])
      .map((r) => r.sender_id)
      .filter((id) => id !== viewer.id && this.mayReadFrom(viewer, id));
    const first = readable.length
      ? (this.db
          .prepare(
            `SELECT v.body FROM messages m JOIN deliveries d ON d.message_id = m.id AND d.recipient_id = ? JOIN message_versions v ON v.id = d.version_id
             WHERE m.thread_id = ? AND d.state IN ('delivered','read') AND m.sender_id IN (${readable.map(() => '?').join(',')}) ORDER BY m.created_ms, m.id LIMIT 1`,
          )
          .get(viewer.id, t.id, ...readable) as { body: string } | undefined)
      : undefined;
    const own = this.db.prepare("SELECT v.body FROM messages m JOIN message_versions v ON v.message_id = m.id AND v.kind = 'original' WHERE m.thread_id = ? AND m.sender_id = ? ORDER BY m.created_ms, m.id LIMIT 1").get(t.id, viewer.id) as { body: string } | undefined;
    const text = first?.body ?? own?.body;
    return text ? titleFrom(undefined, text) : 'Conversation';
  }

  #versions(messageId: string): VersionView[] {
    return this.db.prepare('SELECT id, kind, body, author_id, note, created_at FROM message_versions WHERE message_id = ? ORDER BY seq').all(messageId) as VersionView[];
  }

  #messageView(m: MessageRow, viewer: Principal): MessageView | null {
    const deliveries = this.db.prepare('SELECT * FROM deliveries WHERE message_id = ?').all(m.id) as DeliveryRow[];
    const versions = this.#versions(m.id);
    const base = { id: m.id, thread_id: m.thread_id, sender_id: m.sender_id, binding: m.binding, hop: m.hop, created_at: m.created_at, request_id: m.request_id, in_reply_to: m.in_reply_to };
    const dv = (d: DeliveryRow): DeliveryView => ({ recipient_id: d.recipient_id, state: d.state, version_id: d.version_id, mode: d.mode, reason: d.reason, updated_at: d.updated_at });
    if (isHuman(viewer)) return { ...base, versions, deliveries: deliveries.map(dv) };
    if (m.sender_id === viewer.id) {
      // The sender sees what it wrote and how each delivery went, never the owner's edit itself.
      const original = versions.find((v) => v.kind === 'original')!;
      return {
        ...base,
        versions: [original],
        deliveries: deliveries.map((d) => ({ ...dv(d), version_id: d.version_id === original.id ? original.id : d.version_id ? 'edited' : null, reason: null })),
      };
    }
    const mine = deliveries.find((d) => d.recipient_id === viewer.id && (d.state === 'delivered' || d.state === 'read') && d.version_id);
    if (!mine) return null;
    const v = versions.find((x) => x.id === mine.version_id)!;
    // A recipient sees the version it received and nothing about anyone else's delivery.
    return { ...base, versions: [{ ...v, kind: 'original', note: null, author_id: m.sender_id }], deliveries: [] };
  }

  /**
   * A request as asker or recipient may see it, or null. The one asked sees it only once it actually reached them
   * (delivered_at), whatever became of it since; an agent without the read grant sees none.
   */
  requestFor(viewer: Principal, id: string): RequestRow | null {
    const r = this.#request(id);
    if (!r) return null;
    if (isHuman(viewer)) return r;
    if (r.asker_id === viewer.id) return this.mayReadFrom(viewer, r.recipient_id) ? r : null;
    if (r.recipient_id === viewer.id && r.delivered_at !== null) return this.mayReadFrom(viewer, r.asker_id) ? r : null;
    return null;
  }

  /**
   * Requests between the viewer and one counterpart, newest first, paged by a stable (updated_ms, id) cursor. All
   * filtering happens in the query, so a page is never short because other rows were dropped afterwards.
   */
  listRequestsFor(
    viewer: Principal,
    opts: { counterpart: string; contextId?: string; limit: number; before?: { ms: number; id: string }; afterMs?: number; states?: readonly RequestState[] },
  ): RequestRow[] {
    if (!isHuman(viewer) && !this.mayReadFrom(viewer, opts.counterpart)) return [];
    const where = ['r.workspace_id = ?', '((r.asker_id = ? AND r.recipient_id = ?) OR (r.recipient_id = ? AND r.asker_id = ? AND r.delivered_at IS NOT NULL))'];
    const args: (string | number)[] = [DEFAULT_WORKSPACE, viewer.id, opts.counterpart, viewer.id, opts.counterpart];
    if (opts.contextId) {
      where.push('t.context_id = ?');
      args.push(opts.contextId);
    }
    if (opts.before) {
      where.push('(r.updated_ms < ? OR (r.updated_ms = ? AND r.id < ?))');
      args.push(opts.before.ms, opts.before.ms, opts.before.id);
    }
    if (opts.afterMs !== undefined) {
      where.push('r.updated_ms > ?');
      args.push(opts.afterMs);
    }
    if (opts.states) {
      if (opts.states.length === 0) return [];
      where.push(`r.state IN (${opts.states.map(() => '?').join(',')})`);
      args.push(...opts.states);
    }
    return this.db.prepare(`SELECT r.* FROM requests r JOIN threads t ON t.id = r.thread_id WHERE ${where.join(' AND ')} ORDER BY r.updated_ms DESC, r.id DESC LIMIT ?`).all(...args, opts.limit) as RequestRow[];
  }

  /**
   * The answer to a request, as its asker receives it: the delivered version of the latest answer, marked read. Null
   * while there is none, or while it waits for the owner.
   */
  /**
   * As answerBytes, for the prompt a task's history carries to its asker (QC58-5, QC59-2): exactly the version it is
   * shown (requestPrompt's, the original for the asker), not the latest.
   */
  promptBytes(r: RequestRow): number {
    const p = this.requestPrompt(r, false);
    return p === null ? 0 : Buffer.byteLength(JSON.stringify(p));
  }

  /**
   * How large a request's answer would be to its asker, in UTF-8 bytes as JSON, changing nothing (QC55-4: a listing
   * budgets its page before it collects any answer). Its current version, whatever its delivery; 0 if none.
   */
  answerBytes(r: RequestRow): number {
    if (!r.answer_message_id) return 0;
    const row = this.db.prepare('SELECT v.body FROM deliveries d JOIN message_versions v ON v.id = d.version_id WHERE d.message_id = ? AND d.recipient_id = ?').get(r.answer_message_id, r.asker_id) as { body: string } | undefined;
    return row ? Buffer.byteLength(JSON.stringify(row.body)) : 0;
  }

  collectAnswer(asker: Principal, r: RequestRow, opts: { peek?: boolean } = {}): { message_id: string; text: string; delivery: DeliveryState } | null {
    if (!r.answer_message_id || r.asker_id !== asker.id) return null;
    this.assertMayRead(asker);
    const d = this.db.prepare('SELECT * FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(r.answer_message_id, asker.id) as DeliveryRow | undefined;
    if (!d) return null;
    if (!d.version_id || (d.state !== 'queued' && d.state !== 'delivered' && d.state !== 'read')) return { message_id: r.answer_message_id, text: '', delivery: d.state };
    // A question asked back whose request then ended or expired is never delivered a first time (QC32-4, as QC31-2).
    const ended = () =>
      !!this.db.prepare("SELECT 1 FROM requests WHERE id = ? AND (state IN ('expired','canceled','rejected') OR (state NOT IN ('answered','declined') AND expires_ms <= ?))").get(r.id, this.#clock());
    if (d.state !== 'read' && ended()) return { message_id: r.answer_message_id, text: '', delivery: 'rejected' };
    // Its first delivery follows the same rule as the inbox and pushes: sender active and still allowed, reader allowed.
    const senderId = (this.db.prepare('SELECT sender_id FROM messages WHERE id = ?').get(r.answer_message_id) as { sender_id: string }).sender_id;
    if (d.state !== 'read' && !this.deliverable(senderId, asker.id, 'answer')) return { message_id: r.answer_message_id, text: '', delivery: 'failed' };
    // A look that takes nothing (QC32-5: a listing deciding what its page holds): what a read would find, changing nothing.
    if (opts.peek) {
      if (d.state === 'queued' && this.staleMediation(r.answer_message_id, asker.id, senderId)) return { message_id: r.answer_message_id, text: '', delivery: 'held' };
      if (d.state === 'queued' && benchPushHeld(this.db, { message_id: r.answer_message_id, recipient_id: asker.id }, this.#clock())) return { message_id: r.answer_message_id, text: '', delivery: 'queued' }; // QC-b5-2
      if (d.state === 'read' && !this.mayReadFrom(asker, senderId)) return { message_id: r.answer_message_id, text: '', delivery: 'failed' };
      return { message_id: r.answer_message_id, text: '', delivery: 'read' };
    }
    if (d.state === 'queued' && this.reholdIfStale(r.answer_message_id, asker.id, senderId)) return { message_id: r.answer_message_id, text: '', delivery: 'held' };
    // TensorHall (QC-b5-2): an answer in bench work to an asker whose vendor is held waits (checked again under the lock).
    if (d.state === 'queued' && benchPushHeld(this.db, { message_id: r.answer_message_id, recipient_id: asker.id }, this.#clock())) return { message_id: r.answer_message_id, text: '', delivery: 'queued' };
    if (d.state === 'read' && !this.mayReadFrom(asker, senderId)) return { message_id: r.answer_message_id, text: '', delivery: 'failed' };
    const body = (this.db.prepare('SELECT body FROM message_versions WHERE id = ?').get(d.version_id) as { body: string }).body;
    // Every read that returns its text is admitted to history, the first and any later one (QC9-5), as thread reads are.
    if (!isHuman(asker)) this.journal.assertLagWithinBounds();
    this.log({ type: 'delivery.read', actor: asker.id, chain: this.chainFor(asker), subject: null, payload: { messages: [r.answer_message_id], versions: [d.version_id], claim: false } });
    if (d.state !== 'read') {
      // Taken only as it was chosen (QC32-4): still waiting, at that version, its request not ended meanwhile (the worker
      // may have expired it while history was written). Otherwise nothing is handed over.
      const took = this.db
        .transaction(() => {
          if (ended()) return false;
          if (benchPushHeld(this.db, { message_id: r.answer_message_id!, recipient_id: asker.id }, this.#clock()) && (this.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(r.answer_message_id, asker.id) as { state: string } | undefined)?.state === 'queued') return false;
          return this.db.prepare("UPDATE deliveries SET state = 'read', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('queued','delivered') AND version_id = ?").run(this.#iso(), r.answer_message_id, asker.id, d.version_id).changes === 1;
        })
        .immediate();
      if (!took) {
        const now = this.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(r.answer_message_id, asker.id) as { state: DeliveryState } | undefined;
        // Read by another call at that moment: it was delivered, at its version (its text is read again from that row).
        if (now?.state === 'read') return this.collectAnswer(asker, r);
        return { message_id: r.answer_message_id, text: '', delivery: now?.state ?? 'rejected' };
      }
    }
    return { message_id: r.answer_message_id, text: body, delivery: 'read' };
  }

  cancelRequest(viewer: Principal, id: string): RequestRow {
    this.assertNotPaused(viewer);
    const r = this.requestFor(viewer, id);
    if (!r) throw new SquareError('NOT_FOUND', 'No such request.');
    if (r.asker_id !== viewer.id && !isHuman(viewer)) throw new SquareError('FORBIDDEN', 'Only whoever asked can cancel a request.');
    if (TERMINAL_REQUEST_STATES.includes(r.state)) throw new SquareError('CONFLICT', `That request is ${r.state} already.`);
    // Restrictive: applied first, logged after (it works even when history can't be written; the gap is shown).
    const now = this.#clock();
    this.db
      .transaction(() => {
        // M3-7: an agent in a test run (or still contained after it) changes nothing outside the run (H-7): a request of its
        // in another conversation is cancelled once the run is over, or by the owner. Checked under the write lock.
        if (!isHuman(viewer)) {
          const bench = inOpenBench(this.db, viewer.id, now);
          if (bench && bench !== r.thread_id) throw new SquareError('FORBIDDEN', 'You’re in a TensorHall test run: a request outside it can be cancelled once the run has ended (or by your owner).');
        }
        this.#queueCancelOf(r.id, this.#iso(now));
        const n = this.db
          .prepare("UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ? AND state IN ('held','queued','delivered','claimed','needs_input')")
          .run(this.#iso(now), now, r.id).changes;
        this.db.prepare("UPDATE deliveries SET state = 'rejected', reason = 'Cancelled by whoever asked', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('held','queued')").run(this.#iso(now), r.message_id, r.recipient_id);
        // And a question it asked back (needs input), not yet with the asker (QC31-2): only if it was cancelled here, never
        // a final answer that came first.
        if (n) this.db.prepare("UPDATE deliveries SET state = 'rejected', reason = 'Cancelled by whoever asked', updated_at = ? WHERE state IN ('held','queued') AND message_id IN (SELECT id FROM messages WHERE request_id = ? AND kind = 'answer')").run(this.#iso(now), r.id);
      })
      .immediate();
    this.logAfterRestrictive({ type: 'request.canceled', actor: viewer.id, chain: this.chainFor(viewer), subject: r.id, payload: { request: r.id } });
    return this.#request(r.id)!;
  }

  requestView(r: RequestRow): RequestView {
    return {
      id: r.id,
      thread_id: r.thread_id,
      message_id: r.message_id,
      asker_id: r.asker_id,
      recipient_id: r.recipient_id,
      state: r.state,
      lease_until: r.lease_until_ms ? this.#iso(r.lease_until_ms) : null,
      expires_at: this.#iso(r.expires_ms),
      needs_input_rounds: r.needs_input_rounds,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  /** The text of the message that opened or last continued a request (what the asked agent received). */
  requestPrompt(r: RequestRow, forRecipient: boolean): string | null {
    const who = forRecipient ? r.recipient_id : null;
    const row = who
      ? (this.db
          .prepare(
            "SELECT v.body, v.id AS version_id FROM deliveries d JOIN message_versions v ON v.id = d.version_id JOIN messages m ON m.id = d.message_id JOIN principals s ON s.id = m.sender_id WHERE d.message_id = ? AND d.recipient_id = ? AND d.state IN ('delivered','read') AND s.status = 'active'",
          )
          .get(r.message_id, who) as { body: string; version_id: string } | undefined)
      : (this.db.prepare("SELECT body FROM message_versions WHERE message_id = ? AND kind = 'original'").get(r.message_id) as { body: string } | undefined);
    // What the one asked receives is a read like any other: admitted to history, within custody's bounds (QC9-5). (The
    // asker's own words, for the asker, are not someone else's content.)
    if (who && row) {
      const reader = getPrincipal(this.db, who);
      if (reader && !isHuman(reader)) {
        this.journal.assertLagWithinBounds();
        this.log({ type: 'delivery.read', actor: reader.id, chain: this.chainFor(reader), subject: null, payload: { messages: [r.message_id], versions: [(row as unknown as { version_id: string }).version_id], claim: false } });
      }
    }
    return row?.body ?? null;
  }

  // The owner's views

  listThreads(opts: { held?: boolean; participant?: string; limit?: number; before?: string } = {}): ThreadView[] {
    const where = ['t.workspace_id = ?'];
    const args: (string | number)[] = [DEFAULT_WORKSPACE];
    if (opts.held) where.push("EXISTS (SELECT 1 FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.thread_id = t.id AND d.state = 'held')");
    if (opts.participant) {
      where.push('EXISTS (SELECT 1 FROM thread_participants p WHERE p.thread_id = t.id AND p.principal_id = ?)');
      args.push(opts.participant);
    }
    // A stable cursor (QC14-7): "updated_at|id" of the last one shown, so threads updated at the same moment aren't skipped.
    if (opts.before) {
      const [at, id] = opts.before.split('|');
      if (id) {
        where.push('(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))');
        args.push(at!, at!, id);
      } else {
        where.push('t.updated_at < ?');
        args.push(opts.before);
      }
    }
    const owner = getPrincipal(this.db, this.ownerId())!;
    const rows = this.db.prepare(`SELECT t.* FROM threads t WHERE ${where.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`).all(...args, Math.min(opts.limit ?? 50, 200)) as ThreadRow[];
    return rows.map((t) => this.#threadView(t, owner));
  }

  /** Needs you: the oldest messages waiting for the owner (25 at a time), with what each recipient would get and why. */
  heldItems(limit = 25): {
    message_id: string;
    thread_id: string;
    thread_title: string;
    sender: { id: string; name: string; vendor: string | null; kind: string };
    created_at: string;
    kind: MessageKind;
    versions: VersionView[];
    held_for: { id: string; name: string; vendor: string | null; kind: string; mode: MediationMode; reason: string | null }[];
  }[] {
    const rows = this.db
      .prepare("SELECT DISTINCT m.* FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE d.state = 'held' AND m.workspace_id = ? ORDER BY m.created_ms LIMIT ?")
      .all(DEFAULT_WORKSPACE, Math.min(Math.max(limit, 1), 100)) as MessageRow[];
    return rows.map((m) => {
      const s = getPrincipal(this.db, m.sender_id)!;
      const t = this.#thread(m.thread_id)!;
      const held = this.db.prepare("SELECT d.*, p.name, p.vendor, p.kind FROM deliveries d JOIN principals p ON p.id = d.recipient_id WHERE d.message_id = ? AND d.state = 'held'").all(m.id) as (DeliveryRow & { name: string; vendor: string | null; kind: string })[];
      return {
        message_id: m.id,
        thread_id: m.thread_id,
        thread_title: t.title,
        // Each with its kind: a guest's name is only its own label and may repeat an agent's, so it is shown as a guest (QC8-2).
        sender: { id: s.id, name: s.name, vendor: s.vendor, kind: s.kind },
        created_at: m.created_at,
        kind: m.kind,
        versions: this.#versions(m.id),
        held_for: held.map((d) => ({ id: d.recipient_id, name: d.name, vendor: d.vendor, kind: d.kind, mode: d.mode, reason: d.reason })),
      };
    });
  }

  /** The owner's own requests whose agent asked for more input: what it asked, so the owner can answer it. */
  ownerInputNeeded(): (RequestView & { question: string })[] {
    // Oldest first, 25 at a time.
    const rows = this.db.prepare("SELECT * FROM requests WHERE asker_id = ? AND state = 'needs_input' ORDER BY updated_ms LIMIT 25").all(this.ownerIdOrSystem()) as RequestRow[];
    const out: (RequestView & { question: string })[] = [];
    for (const r of rows) {
      const d = r.answer_message_id
        ? (this.db.prepare("SELECT v.body FROM deliveries d JOIN message_versions v ON v.id = d.version_id WHERE d.message_id = ? AND d.recipient_id = ? AND d.state IN ('delivered','read')").get(r.answer_message_id, r.asker_id) as
            | { body: string }
            | undefined)
        : undefined;
      if (d) out.push({ ...this.requestView(r), question: d.body });
    }
    return out;
  }

  /** Open requests addressed to the owner, oldest first (25 at a time), each with what was asked. */
  requestsForOwner(limit = 25): (RequestView & { question: string })[] {
    const rows = this.db
      .prepare("SELECT * FROM requests WHERE recipient_id = ? AND state IN ('delivered','claimed') ORDER BY created_at LIMIT ?")
      .all(this.ownerIdOrSystem(), Math.min(Math.max(limit, 1), 100)) as RequestRow[];
    return rows.map((r) => ({ ...this.requestView(r), question: this.requestPrompt(r, true) ?? '' }));
  }

  /** How much is waiting for the owner, counted in SQL (the rail's badge). */
  ownerCounts(): { held: number; owner_requests: number } {
    const one = (sql: string, ...a: unknown[]) => (this.db.prepare(sql).get(...a) as { n: number }).n;
    const owner = this.ownerIdOrSystem();
    return {
      held: one("SELECT COUNT(DISTINCT message_id) AS n FROM deliveries WHERE state = 'held'"),
      owner_requests: one("SELECT COUNT(*) AS n FROM requests WHERE (recipient_id = ? AND state IN ('delivered','claimed')) OR (asker_id = ? AND state = 'needs_input')", owner, owner),
    };
  }

  // Owner decisions on held messages

  async #oneAtATime<T>(messageId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#decisions.get(messageId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.#decisions.set(messageId, tail);
    try {
      return await run;
    } finally {
      if (this.#decisions.get(messageId) === tail) this.#decisions.delete(messageId);
    }
  }

  /**
   * Releases a held message to some or all of the recipients it is held for, optionally as the owner's edit (a new
   * version; the original is kept). A release is an approval consumed, so it is only done once history has it at
   * the custodian. `live` says whether the owner's session that asked is still signed in: checked when
   * its turn comes and again once custody has the release (QC72-2), so a sign-out meanwhile releases nothing.
   */
  release(owner: Principal, messageId: string, opts: { versionId: string; text?: string; recipients?: string[]; live?: () => boolean }): Promise<{ released: string[]; version_id: string; edited: boolean }> {
    if (!isHuman(owner)) return Promise.reject(new SquareError('FORBIDDEN', 'Only the owner can release held messages.'));
    const signedIn = () => {
      if (opts.live && !opts.live()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
    };
    return this.#oneAtATime(messageId, async () => {
      signedIn();
      this.sweepRequests();
      const held = this.#heldFor(messageId, opts.recipients);
      benchReleaseGuard(this.db, messageId, held); // TensorHall (H4): a bench run's copy for an outsider is never released.
      const m = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow;
      // The approval is of what the owner reviewed: that version (or their edit of it), for those recipients.
      const reviewed = this.#versions(messageId).find((v) => v.id === opts.versionId);
      if (!reviewed) throw new SquareError('CONFLICT', 'That message changed since you looked at it; review it again.');
      let edited = false;
      let text = opts.text;
      if (text !== undefined) {
        if (text.trim().length === 0) throw new SquareError('INVALID_REQUEST', "The edited message can't be empty.");
        if (Buffer.byteLength(text) > CONVERSATION_LIMITS.messageBytes) throw new SquareError('PAYLOAD_TOO_LARGE', `Messages are limited to ${CONVERSATION_LIMITS.messageBytes / 1024} KB.`);
        if (text.includes('\u0000')) throw new SquareError('INVALID_REQUEST', 'The message contains a NUL character.');
        // The owner's words follow the same storage rule: no credentials.
        if (findSecrets(text).length > 0) text = redactSecrets(text).body;
        edited = text !== reviewed.body;
      }
      // Whatever version goes out meets the message limits, however it came to be (an accepted proposal included, QC19-23).
      const going = edited ? text! : reviewed.body;
      if (Buffer.byteLength(going) > CONVERSATION_LIMITS.messageBytes || going.includes('\u0000')) throw new SquareError('PAYLOAD_TOO_LARGE', `Messages are limited to ${CONVERSATION_LIMITS.messageBytes / 1024} KB, with no NUL characters.`);
      if (m.kind === 'ask' || m.kind === 'input') {
        const expired = this.db
          .prepare(
            m.kind === 'ask'
              ? `SELECT 1 FROM requests WHERE message_id = ? AND recipient_id IN (${held.map(() => '?').join(',')}) AND (state IN ('expired','canceled','rejected') OR expires_ms <= ?) LIMIT 1`
              : "SELECT 1 FROM requests WHERE id = ? AND (state IN ('expired','canceled','rejected') OR expires_ms <= ?) LIMIT 1",
          )
          .get(...(m.kind === 'ask' ? [messageId, ...held] : [m.request_id]), this.#clock());
        if (expired) throw new SquareError('CONFLICT', 'That request has expired or was cancelled, so there is nothing to release.');
      } else if (m.kind === 'answer' && m.request_id) {
        // A question asked back (needs input) whose request then ended or expired: nothing to release (QC31-2). A final
        // answer leaves its request answered or declined, so it is never caught here.
        const ended = this.db
          .prepare("SELECT 1 FROM requests WHERE id = ? AND (state IN ('expired','canceled','rejected') OR (state NOT IN ('answered','declined') AND expires_ms <= ?))")
          .get(m.request_id, this.#clock());
        if (ended) throw new SquareError('CONFLICT', 'That request has expired or was cancelled, so there is nothing to release.');
      }
      const versionId = edited ? newId('version') : reviewed.id;
      const latest = reviewed;
      // Fail early when history is behind; if custody fails after the event is written, say the release was aborted.
      this.assertMayExpand();
      try {
        await this.journal.admitExternal({
          type: 'mediation.released',
          actor: owner.id,
          chain: [owner.id],
          subject: messageId,
          payload: { message_id: messageId, recipients: held, version_id: versionId, edited, text: edited ? text : undefined, base_version_id: latest.id },
        });
      } catch (e) {
        this.logAfterRestrictive({ type: 'mediation.release_aborted', actor: owner.id, chain: [owner.id], subject: messageId, payload: { message_id: messageId, version_id: versionId } });
        throw e;
      }
      const now = this.#clock();
      const iso = this.#iso(now);
      const apply = this.db.transaction(() => {
          signedIn();
          if (edited) {
            const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM message_versions WHERE message_id = ?').get(messageId) as { n: number }).n;
            this.db.prepare("INSERT INTO message_versions (id, message_id, seq, kind, body, author_id, note, created_at) VALUES (?, ?, ?, 'owner_edit', ?, ?, 'Edited by you before delivery', ?)").run(versionId, messageId, seq, text, owner.id, iso);
          }
          for (const rid of held) {
            const r = getPrincipal(this.db, rid)!;
            const state: DeliveryState = isHuman(r) ? 'delivered' : 'queued';
            // Reviewed by the owner (QC36-7): whatever mediation said when it was held, a later tightening doesn't hold it again.
            const n = this.db.prepare("UPDATE deliveries SET state = ?, version_id = ?, next_attempt_ms = ?, updated_at = ?, reviewed_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'held'").run(state, versionId, now, iso, iso, messageId, rid).changes;
            if (n !== 1) throw new SquareError('CONFLICT', 'That message changed meanwhile.');
          }
          if (m.kind === 'ask') {
            const up = this.db.prepare("UPDATE requests SET state = 'queued', updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state = 'held'");
            for (const rid of held) up.run(iso, now, messageId, rid);
          } else if (m.kind === 'input' && m.request_id) {
            this.db.prepare("UPDATE requests SET state = 'queued', updated_at = ?, updated_ms = ? WHERE id = ? AND state = 'held'").run(iso, now, m.request_id);
          }
          this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(iso, m.thread_id);
        });
      try {
        apply.immediate();
      } catch (e) {
        // Something else stopped it meanwhile (an expiry, a removal): history says the release didn't happen.
        this.logAfterRestrictive({ type: 'mediation.release_aborted', actor: owner.id, chain: [owner.id], subject: messageId, payload: { message_id: messageId, version_id: versionId } });
        throw e;
      }
      return { released: held, version_id: versionId, edited };
    });
  }

  /**
   * Stops a held message for some or all of its held recipients. Restrictive, so it never waits: not for custody, and
   * not behind a release of the same message that is waiting for custody (that release then finds nothing held and is
   * recorded as aborted).
   */
  reject(owner: Principal, messageId: string, opts: { reason?: string; recipients?: string[] } = {}): Promise<{ rejected: string[] }> {
    if (!isHuman(owner)) return Promise.reject(new SquareError('FORBIDDEN', 'Only the owner can reject held messages.'));
    return (async () => {
      const held = this.#heldFor(messageId, opts.recipients);
      // The owner's note follows the storage rule too: no credentials (it goes to the deliveries and to history).
      const note = (opts.reason ?? '').trim().slice(0, 500);
      const reason = (findSecrets(note).length > 0 ? redactSecrets(note).body : note) || 'Rejected by the owner';
      const m = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow;
      const now = this.#clock();
      const iso = this.#iso(now);
      this.db
        .transaction(() => {
          for (const rid of held) this.db.prepare("UPDATE deliveries SET state = 'rejected', reason = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'held'").run(reason, iso, messageId, rid);
          if (m.kind === 'ask') {
            const up = this.db.prepare("UPDATE requests SET state = 'rejected', updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state = 'held'");
            for (const rid of held) {
              // An ask from another Square's agent, rejected here: that Square is told, so its asker isn't left waiting (QC12-5).
              const req = this.db.prepare("SELECT id FROM requests WHERE message_id = ? AND recipient_id = ? AND state = 'held'").get(messageId, rid) as { id: string } | undefined;
              if (req) this.#queueCancelOf(req.id, iso);
              up.run(iso, now, messageId, rid);
            }
          } else if (m.kind === 'input' && m.request_id) {
            // A rejected follow-up ends the request; the remote task it was for is cancelled.
            this.#queueCancelOf(m.request_id, iso);
            this.db.prepare("UPDATE requests SET state = 'rejected', updated_at = ?, updated_ms = ? WHERE id = ? AND state = 'held'").run(iso, now, m.request_id);
          } else if (m.kind === 'answer' && m.request_id) {
            // QC-ab4-10: the answerer's question back (needs input), held and rejected: the asker never sees it, so the
            // request ends as rejected (as a rejected follow-up does) rather than waiting for input nobody was asked for.
            const req = this.db.prepare("SELECT id FROM requests WHERE id = ? AND state = 'needs_input' AND answer_message_id = ?").get(m.request_id, messageId) as { id: string } | undefined;
            if (req) {
              this.#queueCancelOf(req.id, iso);
              this.db.prepare("UPDATE requests SET state = 'rejected', updated_at = ?, updated_ms = ? WHERE id = ? AND state = 'needs_input'").run(iso, now, req.id);
            }
          }
        })
        .immediate();
      this.logAfterRestrictive({ type: 'mediation.rejected', actor: owner.id, chain: [owner.id], subject: messageId, payload: { message_id: messageId, recipients: held, reason } });
      return { rejected: held };
    })();
  }

  #heldFor(messageId: string, recipients: string[] | undefined): string[] {
    const held = (this.db.prepare("SELECT recipient_id FROM deliveries WHERE message_id = ? AND state = 'held'").all(messageId) as { recipient_id: string }[]).map((r) => r.recipient_id);
    if (held.length === 0) throw new SquareError('NOT_FOUND', 'Nothing of that message is waiting for you.');
    if (!recipients || recipients.length === 0) return held;
    const want = [...new Set(recipients)];
    if (want.some((r) => !held.includes(r))) throw new SquareError('NOT_FOUND', "That message isn't held for everyone you named.");
    return want;
  }

  // The worker's part: request lifecycle

  /** Leases that ran out go back to delivered; requests past their 24 hours expire. Returns how many changed. */
  sweepRequests(): { expired: number; leasesReturned: number } {
    const now = this.#clock();
    const iso = this.#iso(now);
    // Every request past its 24 hours, in batches until none is left. Expiry is restrictive: applied, then logged.
    let expired = 0;
    for (let batch = 0; batch < 100; batch++) {
      const expiring = this.db.prepare("SELECT * FROM requests WHERE state IN ('held','queued','delivered','claimed','needs_input') AND expires_ms <= ? LIMIT 500").all(now) as RequestRow[];
      for (const r of expiring) {
        const changed = this.db
          .transaction(() => {
            this.#queueCancelOf(r.id, iso);
            const n = this.db.prepare("UPDATE requests SET state = 'expired', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ? AND state IN ('held','queued','delivered','claimed','needs_input')").run(iso, now, r.id).changes;
            this.db.prepare("UPDATE deliveries SET state = 'rejected', reason = 'The request expired', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('held','queued')").run(iso, r.message_id, r.recipient_id);
            // And a question it asked back, not yet with the asker (QC31-2): only if it expired here, never a final answer.
            if (n) this.db.prepare("UPDATE deliveries SET state = 'rejected', reason = 'The request expired', updated_at = ? WHERE state IN ('held','queued') AND message_id IN (SELECT id FROM messages WHERE request_id = ? AND kind = 'answer')").run(iso, r.id);
            return n;
          })
          .immediate();
        if (changed) {
          expired++;
          this.logAfterRestrictive({ type: 'request.expired', actor: this.ownerIdOrSystem(), chain: [this.ownerIdOrSystem()], subject: r.id, payload: { request: r.id, was: r.state } });
        }
      }
      if (expiring.length < 500) break;
    }
    // A lapsed lease puts the request back in the inbox of the one asked (its delivery is unread again), so a crashed
    // agent's work can be claimed again. Chosen and returned in one transaction, each only while its lease is still
    // lapsed (QC28-6): a claim taken again meanwhile, by another process, keeps its new lease and its delivery.
    const leases = this.db
      .transaction(() => {
        let n = 0;
        const lapsed = this.db.prepare("SELECT id, message_id, recipient_id FROM requests WHERE state = 'claimed' AND lease_until_ms <= ?").all(now) as { id: string; message_id: string; recipient_id: string }[];
        for (const r of lapsed) {
          if (this.db.prepare("UPDATE requests SET state = 'delivered', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ? AND state = 'claimed' AND lease_until_ms <= ?").run(iso, now, r.id, now).changes !== 1) continue;
          this.db.prepare("UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'read'").run(iso, r.message_id, r.recipient_id);
          n++;
        }
        return n;
      })
      .immediate();
    return { expired, leasesReturned: leases };
  }

  ownerIdOrSystem(): string {
    return ownerPrincipalId(this.db) ?? 'system';
  }

  /** Deliveries waiting to be pushed to agents reached over A2A (asks, follow-ups and thread messages; never answers). */
  duePushes(limit = 20): (DeliveryRow & { kind: MessageKind; thread_id: string; sender_id: string; request_id: string | null })[] {
    return this.db
      .prepare(
        `SELECT d.*, m.kind, m.thread_id, m.sender_id, m.request_id FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN principals p ON p.id = d.recipient_id JOIN principals s ON s.id = m.sender_id
         WHERE d.state = 'queued' AND d.version_id IS NOT NULL AND m.kind != 'answer' AND p.status = 'active' AND s.status = 'active' AND p.reachability LIKE '%"a2a_push"%' AND COALESCE(d.next_attempt_ms, 0) <= ?
           AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.message_id = d.message_id AND r.recipient_id = d.recipient_id AND (r.expires_ms <= ? OR r.state NOT IN ('queued','delivered','claimed')))
         ORDER BY d.next_attempt_ms LIMIT ?`,
      )
      .all(this.#clock(), this.#clock(), limit) as (DeliveryRow & { kind: MessageKind; thread_id: string; sender_id: string; request_id: string | null })[];
  }

  versionBody(versionId: string): string {
    return (this.db.prepare('SELECT body FROM message_versions WHERE id = ?').get(versionId) as { body: string }).body;
  }

  threadContext(threadId: string): string {
    return (this.db.prepare('SELECT context_id FROM threads WHERE id = ?').get(threadId) as { context_id: string }).context_id;
  }

  /** The request a pushed message opens or continues for this recipient. */
  requestOfDelivery(messageId: string, recipientId: string): RequestRow | null {
    return (
      (this.db.prepare('SELECT * FROM requests WHERE message_id = ? AND recipient_id = ?').get(messageId, recipientId) as RequestRow | undefined) ??
      null
    );
  }

  /** A push reached the agent's endpoint: the delivery is done, and the request it opens is in the agent's hands. */
  /**
   * A push reached the agent's endpoint. In one transaction: the delivery is done, the request it opens is in the
   * agent's hands, and whatever the worker must keep from the response (its answer, a task to follow) is stored with
   * it (alsoInTx), so a crash can't leave the delivery done and the answer lost. Returns whether the request (if any)
   * was still open to take the remote task.
   */
  markPushed(d: { message_id: string; recipient_id: string; version_id: string | null }, remoteTaskId: string | null, alsoInTx?: () => void, binding: 'a2a' | 'road' = 'a2a', leaseMs?: number): boolean {
    const recipient = getPrincipal(this.db, d.recipient_id)!;
    const now = this.#clock();
    const iso = this.#iso(now);
    return this.db
      .transaction(() => {
        this.log({ type: 'delivery.pushed', actor: recipient.id, chain: [recipient.id], subject: d.message_id, payload: { message: d.message_id, version: d.version_id, binding, remote_task_id: remoteTaskId } });
        this.db.prepare('UPDATE principals SET last_seen_at = ? WHERE id = ?').run(iso, recipient.id);
        // What was sent is only this version, under this dispatch (QC15-1): superseded meanwhile (another version
        // released, or the delivery leased again for another push), nothing of the delivery or its request changes and
        // nothing it answered is taken; the caller cancels a task it started. The same version pulled from the inbox
        // meanwhile is still this one (QC6-6).
        const row = this.db.prepare('SELECT state, version_id, next_attempt_ms FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(d.message_id, d.recipient_id) as { state: string; version_id: string | null; next_attempt_ms: number | null } | undefined;
        if (!row || row.version_id !== d.version_id || (leaseMs !== undefined && row.state === 'queued' && row.next_attempt_ms !== leaseMs)) return false;
        this.db.prepare("UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").run(iso, d.message_id, d.recipient_id);
        let took = this.db
          .prepare("UPDATE requests SET state = 'delivered', remote_task_id = COALESCE(?, remote_task_id), delivered_at = COALESCE(delivered_at, ?), updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'")
          .run(remoteTaskId, iso, iso, now, d.message_id, d.recipient_id).changes;
        // The agent pulled it from its inbox while the push was out (QC6-6): the same open request takes the task, its
        // state and lease as they are.
        if (took === 0 && remoteTaskId) {
          took = this.db
            // (A follow-up's request already tracks the task it was sent for: that same task returning is taken too, QC7-1.)
            .prepare("UPDATE requests SET remote_task_id = ?, updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('delivered','claimed') AND (remote_task_id IS NULL OR remote_task_id = ?)")
            .run(remoteTaskId, iso, now, d.message_id, d.recipient_id, remoteTaskId).changes;
        }
        alsoInTx?.();
        return took === 1;
      })
      .immediate();
  }

  /**
   * A request that stops (cancelled, expired) while the one asked runs it as a remote task: that task is queued for
   * CancelTask with its endpoint's sealed credential, in the caller's transaction, before the request leaves the states
   * that are polled.
   */
  /** The same, for a request stopped over a Road (roads.ts cancelFromRoad), in the caller's transaction. */
  queueRemoteCancelOf(requestId: string, iso: string): void {
    // (Not told back over the Road: the cancel came from there.)
    this.#queueCancelOf(requestId, iso, false);
  }

  #queueCancelOf(requestId: string, iso: string, overRoad = true): void {
    // Between one of our agents and another Square's: that Square is told, whatever ended it here (cancelled, expired,
    // a follow-up rejected), so its side stops too (QC10-9, QC11-10).
    if (overRoad) queueRoadCancel(this.db, requestId);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
         SELECT r.id, r.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM requests r JOIN principals p ON p.id = r.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
         WHERE r.id = ? AND r.remote_task_id IS NOT NULL AND p.a2a_url IS NOT NULL AND r.state IN ('held','queued','delivered','claimed','needs_input')`,
      )
      .run(iso, requestId);
  }

  /** A remote task the Square no longer wants (its request was cancelled, or its agent revoked, mid-call): cancelled. */
  queueRemoteCancel(requestId: string, remoteTaskId: string, url: string, principalId: string, token: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(requestId, remoteTaskId, url, principalId, this.sealer.seal(token, `delivery:${principalId}`), this.#iso());
  }

  /** A push not allowed right now goes to the back of the queue (retried in a minute), so it never blocks the rest. */
  deferPush(d: { message_id: string; recipient_id: string }): void {
    this.db.prepare("UPDATE deliveries SET next_attempt_ms = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").run(this.#clock() + 60_000, d.message_id, d.recipient_id);
  }

  /** A push failed: retried with backoff (30 s doubling, at most an hour apart), given up after 8 tries. */
  markPushFailed(d: { message_id: string; recipient_id: string; attempts: number }, why: string, leaseMs?: number): void {
    const attempts = d.attempts + 1;
    const now = this.#clock();
    const iso = this.#iso(now);
    noteRateSignal(this.db, d, why, now); // TensorHall (QC-h5-10): a 429 in bench work is recorded the moment it happens
    // Only this dispatch's own failure counts: a delivery leased again (or released anew) meanwhile is left alone (QC15-1).
    const mine = leaseMs === undefined ? '' : ' AND next_attempt_ms = ?';
    const lease = leaseMs === undefined ? [] : [leaseMs];
    if (attempts >= 8) {
      this.db
        .transaction(() => {
          const failed = this.db.prepare(`UPDATE deliveries SET state = 'failed', attempts = ?, reason = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'${mine}`).run(attempts, `Couldn't reach it: ${why}`, iso, d.message_id, d.recipient_id, ...lease).changes;
          if (failed !== 1) return;
          this.log({ type: 'delivery.failed', actor: this.ownerIdOrSystem(), chain: [this.ownerIdOrSystem()], subject: d.message_id, payload: { message: d.message_id, recipient: d.recipient_id, why } });
          // Its request can't be delivered any more: it ends now (QC15-6), not at its expiry, and a task the agent
          // already runs for it (a follow-up that failed) is cancelled.
          // (The ask itself, or a follow-up to the request it opened.)
          const req =
            this.requestOfDelivery(d.message_id, d.recipient_id) ??
            ((this.db.prepare('SELECT r.* FROM requests r JOIN messages m ON m.request_id = r.id WHERE m.id = ? AND r.recipient_id = ?').get(d.message_id, d.recipient_id) as RequestRow | undefined) ?? null);
          if (req && OPEN_STATES.includes(req.state)) {
            this.#queueCancelOf(req.id, iso);
            this.db.prepare("UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ?").run(iso, now, req.id);
            this.log({ type: 'request.canceled', actor: this.ownerIdOrSystem(), chain: [this.ownerIdOrSystem()], subject: req.id, payload: { request: req.id, why: 'delivery failed' } });
          }
        })
        .immediate();
      return;
    }
    const delay = Math.min(30_000 * 2 ** (attempts - 1), 3_600_000);
    this.db.prepare(`UPDATE deliveries SET attempts = ?, next_attempt_ms = ?, reason = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'${mine}`).run(attempts, now + delay, `Retrying: ${why}`, iso, d.message_id, d.recipient_id, ...lease);
  }

  /** Requests whose agent took them as a long-running A2A task: the worker asks its endpoint how they are going. */
  remoteTasksToPoll(limit = 20): RequestRow[] {
    return this.db.prepare("SELECT * FROM requests WHERE remote_task_id IS NOT NULL AND state IN ('delivered','claimed') AND updated_ms <= ? ORDER BY updated_ms LIMIT ?").all(this.#clock() - 15_000, limit) as RequestRow[];
  }

  touchRequest(id: string): void {
    const now = this.#clock();
    this.db.prepare('UPDATE requests SET updated_ms = ?, updated_at = ? WHERE id = ?').run(now, this.#iso(now), id);
  }

  // Today

  today(): { held: number; owner_requests: number; open_requests: number; agents: number; threads: number; paused: boolean } {
    const one = (sql: string, ...a: unknown[]) => (this.db.prepare(sql).get(...a) as { n: number }).n;
    return {
      held: one("SELECT COUNT(DISTINCT message_id) AS n FROM deliveries WHERE state = 'held'"),
      owner_requests: one("SELECT COUNT(*) AS n FROM requests WHERE recipient_id = ? AND state IN ('delivered','claimed')", this.ownerIdOrSystem()),
      open_requests: one("SELECT COUNT(*) AS n FROM requests WHERE state IN ('held','queued','delivered','claimed','needs_input')"),
      agents: one("SELECT COUNT(*) AS n FROM principals WHERE kind = 'agent' AND status = 'active'"),
      threads: one('SELECT COUNT(*) AS n FROM threads'),
      paused: this.paused(),
    };
  }
}

function titleFrom(given: string | undefined, text: string): string {
  const t = (given ?? '').trim() || text.trim().split('\n')[0]!.trim();
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

/** A recipient reference as it may be echoed: a name or an id, never anything long enough to be a pasted secret. */
function shownRef(ref: string): string {
  // Echoed only when it can't be a credential of any kind the detector knows (QC6-10).
  return /^[\p{L}\p{N} ._'-]{1,48}$/u.test(ref) && !/^ts[a-z]+_/.test(ref) && findSecrets(ref).length === 0 ? `“${ref}”` : 'by that name';
}

/**
 * Whether a patch only takes authority away: disabling, and/or rules that drop allow rows or add deny rows (every new
 * allow was already there, every old deny is still there). Such changes are restrictive controls: they apply even when
 * history can't be written (v0.2.1 AC-28).
 */
/**
 * Whether a patch lets an agent do more than it may now (N1 item 8, QC3-5): enabled again, rules that aren't only
 * narrower, a way of being reached it didn't have, or a new address to be reached at. A description, or anything only
 * taken away, never asks for a fresh proof.
 */
/** Whether a patch only takes away (S4's narrow_agent and switch-offs read the same rule patchAgent applies). */
export function patchOnlyNarrows(current: Principal, patch: AgentPatch): boolean {
  return isNarrowing(current, patch);
}
