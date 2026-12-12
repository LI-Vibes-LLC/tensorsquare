import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { seal, unseal } from './google/seal.js';
import { openRouterMayDo, validModel } from './routing.js';
import { listPlaybookTasks, loadPlaybook, type Playbook } from './playbooks.js';
import { createPrincipal, currentPrincipal, getPrincipal, type Principal } from './principals.js';
import { findSecrets, safeErrorText } from './secrets.js';
import { aiPaused } from './settings.js';
import { newId, nowIso } from './util.js';
import { nextWork, submitResult, type NextWorkBatch, type SubmitInput } from './work.js';
import { EVAL_TASK } from './evals.js';
import { getTrial, noteTrialCall, noteTrialError, pendingTrialWork } from './lab.js';

// The OpenRouter worker: TensorBank doing AI work itself, through OpenRouter (https://openrouter.ai),
// with a model chosen per task, as its own connection ("OpenRouter"): routing (Operations → Workers),
// read limits and disabling apply to it as to any app, and its results are checked like ChatGPT's.
//
// Spend is capped per calendar month (UTC), hard: before each call its worst-case cost (worstCase: the
// prompt at a token per byte, plus the most it may write, at the model's listed prices) is reserved
// against the cap, and a call that would pass it is not made. Each call is then settled at the cost
// OpenRouter reports. A call whose outcome is unknown (the connection dropped) keeps its reservation.
// The API key is sealed under the connector key (google/seal.ts), never shown again or logged.

const API = 'https://openrouter.ai/api/v1';
const AAD_KEY = 'openrouter-api-key';

export const OPENROUTER_LIMITS = {
  capMaxUsd: 1000,
  everyMin: 5,
  everyMax: 1440,
  /** The most a call may write (reasoning included). */
  maxOutputTokens: 4000,
  itemsPerRun: 20,
  /** Failed calls (rejected or unreadable) for one item before this worker leaves it to others. */
  failuresPerItem: 3,
  callTimeoutMs: 180_000,
  /** The largest prompt sent (a playbook and an item's records are far smaller). */
  promptBytesMax: 600_000,
  /** The most a Model Lab trial's call may write (reasoning included): trials try efforts that reason at length. */
  trialMaxOutputTokens: 16_000,
};

/** Tasks the OpenRouter worker never does: a memory import is ChatGPT recalling what it knows of you. */
// A voice distillation's result has fields of its own (guide, rules, exemplars) that only the MCP worker submits.
// Tasks it never does: routing.ts openRouterMayDo (one list for routing, the worker list and this).

/** A task set to this model isn't done by OpenRouter. */
export const TASK_OFF = 'off';

export class OpenRouterError extends Error {}

interface Row {
  key_sealed: string | null;
  principal_id: string | null;
  enabled: number;
  monthly_cap_usd: number;
  default_model: string;
  task_models: string;
  no_data_retention: number;
  every_minutes: number;
  last_run_at: string | null;
  last_error: string | null;
}

export interface OpenRouterSettings {
  has_key: boolean;
  principal_id: string | null;
  enabled: boolean;
  monthly_cap_usd: number;
  default_model: string;
  task_models: Record<string, string>;
  no_data_retention: boolean;
  every_minutes: number;
  last_run_at: string | null;
  last_error: string | null;
}

function row(db: DB): Row {
  db.prepare('INSERT INTO openrouter (id, updated_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING').run(nowIso());
  return db.prepare('SELECT * FROM openrouter WHERE id = 1').get() as Row;
}

function parseModels(text: string): Record<string, string> {
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

export function openRouterSettings(db: DB): OpenRouterSettings {
  const r = row(db);
  return {
    has_key: !!r.key_sealed,
    principal_id: r.principal_id,
    enabled: r.enabled === 1,
    monthly_cap_usd: r.monthly_cap_usd,
    default_model: r.default_model,
    task_models: parseModels(r.task_models),
    no_data_retention: r.no_data_retention === 1,
    every_minutes: r.every_minutes,
    last_run_at: r.last_run_at,
    last_error: r.last_error,
  };
}

/** An OpenRouter API key as OpenRouter issues them. */
export function validKey(key: string): boolean {
  return /^sk-or-[A-Za-z0-9_-]{20,200}$/.test(key);
}

/**
 * Stores the API key (sealed) and makes sure the OpenRouter connection exists. A disabled or removed
 * connection isn't revived: the owner turns it back on in Connections.
 */
/** Changes on every key saved or removed: a save checked against an older one is dropped (keyGeneration). */
export function keyGeneration(db: DB): number {
  row(db);
  return (db.prepare('SELECT key_gen FROM openrouter WHERE id = 1').get() as { key_gen: number }).key_gen;
}

export function saveKey(db: DB, sealKey: Buffer, apiKey: string, expectedGen?: number): Principal {
  if (!validKey(apiKey)) throw new OpenRouterError('That does not look like an OpenRouter API key (sk-or-…).');
  return db
    .transaction(() => {
      // Removed or replaced while this one was being checked with OpenRouter: not saved over that.
      if (expectedGen !== undefined && keyGeneration(db) !== expectedGen) throw new OpenRouterError('The key was changed or removed while it was being checked; this one was not saved.');
      const r = row(db);
      let p = r.principal_id ? getPrincipal(db, r.principal_id) : undefined;
      if (!p || p.removed_at) p = createPrincipal(db, { kind: 'assistant', name: 'OpenRouter' });
      db.prepare('UPDATE openrouter SET key_sealed = ?, principal_id = ?, last_error = NULL, key_gen = key_gen + 1, updated_at = ? WHERE id = 1').run(seal(apiKey, sealKey, AAD_KEY), p.id, nowIso());
      return p;
    })
    .immediate();
}

export function clearKey(db: DB): void {
  row(db);
  db.prepare('UPDATE openrouter SET key_sealed = NULL, enabled = 0, key_gen = key_gen + 1, updated_at = ? WHERE id = 1').run(nowIso());
}

function apiKeyOf(db: DB, sealKey: Buffer): string | null {
  const r = row(db);
  return r.key_sealed ? unseal(r.key_sealed, sealKey, AAD_KEY) : null;
}

// (validModel is in routing.ts, shared with Model Lab.)
export { validModel };

export interface SettingsPatch {
  enabled?: boolean | undefined;
  monthly_cap_usd?: number | undefined;
  default_model?: string | undefined;
  task_models?: Record<string, string> | undefined;
  no_data_retention?: boolean | undefined;
  every_minutes?: number | undefined;
}

export function saveSettings(db: DB, patch: SettingsPatch, tasks: string[]): OpenRouterSettings {
  const cur = openRouterSettings(db);
  const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as OpenRouterSettings;
  const cap = next.monthly_cap_usd;
  if (!Number.isFinite(cap) || cap < 0 || cap > OPENROUTER_LIMITS.capMaxUsd) throw new OpenRouterError(`The monthly cap is $0 to $${OPENROUTER_LIMITS.capMaxUsd}.`);
  if (next.default_model && !validModel(next.default_model)) throw new OpenRouterError('The default model is not an OpenRouter model id (provider/model).');
  const models: Record<string, string> = {};
  for (const [task, m] of Object.entries(next.task_models)) {
    // Only a task the server knows is named back: anything else could be whatever was pasted in (a key, a password).
    if (!tasks.includes(task)) throw new OpenRouterError('One of the tasks is not a task TensorBank has.');
    if (!openRouterMayDo(task)) throw new OpenRouterError(`OpenRouter can't do the task ${task}.`);
    if (!m) continue;
    if (m !== TASK_OFF && !validModel(m)) throw new OpenRouterError(`The model for ${task} is not an OpenRouter model id (provider/model).`);
    models[task] = m;
  }
  const every = next.every_minutes;
  if (!Number.isInteger(every) || every < OPENROUTER_LIMITS.everyMin || every > OPENROUTER_LIMITS.everyMax) {
    throw new OpenRouterError(`It runs every ${OPENROUTER_LIMITS.everyMin} minutes to once a day.`);
  }
  if (next.enabled && !cur.has_key) throw new OpenRouterError('Add an API key first.');
  if (findSecrets(`${next.default_model}\n${Object.values(models).join('\n')}`).length) throw new OpenRouterError('Model ids must not contain credentials.');
  db.prepare(
    'UPDATE openrouter SET enabled = ?, monthly_cap_usd = ?, default_model = ?, task_models = ?, no_data_retention = ?, every_minutes = ?, updated_at = ? WHERE id = 1',
  ).run(next.enabled ? 1 : 0, Math.round(cap * 100) / 100, next.default_model, JSON.stringify(models), next.no_data_retention ? 1 : 0, every, nowIso());
  return openRouterSettings(db);
}

/** The model a task uses: its own, else the default; null when OpenRouter doesn't do it. */
export function modelFor(s: Pick<OpenRouterSettings, 'default_model' | 'task_models'>, task: string): string | null {
  if (!openRouterMayDo(task)) return null;
  const m = s.task_models[task] || s.default_model;
  return m && m !== TASK_OFF ? m : null;
}

export function currentMonth(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

/** Spent this month: settled calls at their cost, unsettled ones at their reservation. */
export function monthSpend(db: DB, month = currentMonth()): number {
  const r = db.prepare('SELECT COALESCE(SUM(COALESCE(cost_usd, reserved_usd)), 0) AS usd FROM openrouter_calls WHERE month = ?').get(month) as { usd: number };
  return r.usd;
}

// ---- Prices ----

export interface ModelPrice {
  id: string;
  name: string;
  /** USD per token. */
  prompt: number;
  completion: number;
  /** USD per request, if the model charges one. */
  request: number;
  /** USD per reasoning token, where listed apart from output (else 0). */
  reasoning: number;
  context_length: number | null;
}

let priceCache: { at: number; models: Map<string, ModelPrice> } | null = null;

/** OpenRouter's model list with prices (public; refreshed every 6 hours). */
export async function modelPrices(fetchImpl: typeof fetch, nowMs = Date.now()): Promise<Map<string, ModelPrice>> {
  if (priceCache && nowMs - priceCache.at < 6 * 3600_000) return priceCache.models;
  const res = await fetchImpl(`${API}/models`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new OpenRouterError(`OpenRouter's model list is unavailable (HTTP ${res.status}).`);
  // Never the response's text in an error (QC-b1-rc-16).
  const j = (await res.json().catch(() => {
    throw new OpenRouterError("OpenRouter's model list is not JSON.");
  })) as { data?: { id?: unknown; name?: unknown; context_length?: unknown; pricing?: Record<string, unknown> }[] };
  const num = (v: unknown) => {
    const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  };
  const models = new Map<string, ModelPrice>();
  for (const m of j.data ?? []) {
    if (typeof m.id !== 'string' || !m.pricing) continue;
    const prompt = num(m.pricing.prompt);
    const completion = num(m.pricing.completion);
    if (Number.isNaN(prompt) || Number.isNaN(completion)) continue; // unknown price: can't be capped
    const request = num(m.pricing.request);
    const reasoning = num(m.pricing.internal_reasoning);
    models.set(m.id, {
      id: m.id,
      name: typeof m.name === 'string' ? m.name.slice(0, 120) : m.id,
      prompt,
      completion,
      request: Number.isNaN(request) ? 0 : request,
      reasoning: Number.isNaN(reasoning) ? 0 : reasoning,
      context_length: typeof m.context_length === 'number' ? m.context_length : null,
    });
  }
  priceCache = { at: nowMs, models };
  return models;
}

/** For tests. */
export function clearPriceCache(): void {
  priceCache = null;
}

/**
 * A call's worst case: no tokenizer makes more tokens of a text than it has UTF-8 bytes (byte-level
 * vocabularies and byte fallback alike), plus each message's framing; the most the model may write
 * (max_tokens, reasoning included) at the dearer of its output and reasoning prices; any per-request
 * charge; and a 25% margin.
 */
export function worstCase(price: ModelPrice, promptBytes: number, messages = 2, maxOutput = OPENROUTER_LIMITS.maxOutputTokens): number {
  const promptTokens = promptBytes + 16 * messages + 64;
  return (promptTokens * price.prompt + maxOutput * Math.max(price.completion, price.reasoning) + price.request) * 1.25;
}

type Gate = { apiKey: string; principal: Principal; item: NextWorkBatch['items'][number]; noRetention: boolean } | { stop: boolean; why: string };

/**
 * Whether the next call may be made, read fresh: still on, the task still set to this model, keyed, the
 * connection active, and the item still pending and this worker's, with the inputs it may read now (the
 * caller sends nothing unless they are exactly what it built its messages from). With the key, the
 * connection and the current provider privacy setting.
 */
function callGate(db: DB, sealKey: () => Buffer, who: Principal, pb: Playbook, workId: string, model: string): Gate {
  const cur = openRouterSettings(db);
  if (!cur.enabled) return { stop: true, why: 'turned off' };
  if (aiPaused(db)) return { stop: true, why: 'AI work paused' };
  if (modelFor(cur, pb.task) !== model) return { stop: false, why: 'model changed' };
  const apiKey = apiKeyOf(db, sealKey());
  if (!apiKey) return { stop: true, why: 'API key removed' };
  const principal = currentPrincipal(db, who);
  if (principal.status !== 'active' || principal.removed_at) return { stop: true, why: 'connection disabled' };
  const item = nextWork(db, pb, 1, { workId, principal, noLease: true }).items[0];
  if (!item) return { stop: false, why: 'item no longer available to this worker' };
  return { apiKey, principal, item, noRetention: cur.no_data_retention };
}

/** Reserves a call's worst case against the month's cap; null (and no call) if it would pass it. */
export function reserve(db: DB, task: string, workId: string | null, model: string, usd: number, nowMs = Date.now()): string | null {
  return db
    .transaction(() => {
      const cap = row(db).monthly_cap_usd;
      const month = currentMonth(nowMs);
      if (monthSpend(db, month) + usd > cap) return null;
      const id = newId('orc');
      db.prepare('INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, new Date(nowMs).toISOString(), month, task, workId, model, usd);
      return id;
    })
    .immediate();
}

function settle(db: DB, id: string, s: { outcome: 'accepted' | 'rejected' | 'error'; cost?: number | null; prompt?: number | null; completion?: number | null; seconds?: number | null; error?: string | null }): void {
  db.prepare('UPDATE openrouter_calls SET outcome = ?, cost_usd = COALESCE(?, cost_usd), prompt_tokens = ?, completion_tokens = ?, seconds = ?, error = ? WHERE id = ?').run(
    s.outcome,
    s.cost ?? null,
    s.prompt ?? null,
    s.completion ?? null,
    s.seconds === undefined || s.seconds === null ? null : Math.round(s.seconds * 10) / 10,
    s.error ? safeErrorText(s.error).slice(0, 300) : null,
    id,
  );
}

// ---- Calls ----

interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface Reply {
  text: string;
  cost: number | null;
  prompt: number | null;
  completion: number | null;
}

/** Thrown for a refused call (nothing was charged); `stop` when no further call this run can succeed. */
class CallRefused extends Error {
  constructor(
    message: string,
    readonly stop: boolean,
  ) {
    super(message);
  }
}

/** Thrown for a failed call that may still have been charged: its reservation stands and the run stops. */
class CallUncertain extends Error {}

async function chat(
  fetchImpl: typeof fetch,
  apiKey: string,
  model: string,
  messages: Message[],
  noRetention: boolean,
  price: ModelPrice,
  opts: { maxOutput?: number; effort?: string | null } = {},
): Promise<Reply> {
  const res = await fetchImpl(`${API}/chat/completions`, {
    method: 'POST',
    // No HTTP-Referer: OpenRouter's attribution header is optional, and a fixed one would name one deployment's address
    // for every installation. The product's title is enough.
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'X-Title': 'TensorBank' },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: opts.maxOutput ?? OPENROUTER_LIMITS.maxOutputTokens,
      // A Model Lab trial's effort (lab.ts OPENROUTER_EFFORTS), as OpenRouter takes it for models that reason.
      ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}),
      response_format: { type: 'json_object' },
      usage: { include: true },
      // Never above the prices the call's reservation was made at (USD per million tokens, and per request): OpenRouter
      // routes only to providers within them, so the reserved worst case bounds what the call can cost.
      provider: {
        ...(noRetention ? { data_collection: 'deny' } : {}),
        max_price: { prompt: price.prompt * 1e6, completion: Math.max(price.completion, price.reasoning) * 1e6, request: price.request },
      },
    }),
    signal: AbortSignal.timeout(OPENROUTER_LIMITS.callTimeoutMs),
  });
  if (!res.ok) {
    const why: Record<number, string> = {
      401: 'OpenRouter refused the API key',
      402: 'the OpenRouter account is out of credit',
      403: 'OpenRouter refused the request',
      404: `OpenRouter has no provider for ${model} under these settings`,
      429: 'OpenRouter is rate-limiting',
    };
    // A server or gateway error doesn't show the request wasn't processed (and charged): its reservation stands.
    if (res.status >= 500) throw new CallUncertain(`OpenRouter failed (HTTP ${res.status}); what it cost is unknown, so its reservation stays counted`);
    throw new CallRefused(`${why[res.status] ?? 'OpenRouter refused the request'} (HTTP ${res.status})`, [401, 402, 403, 429].includes(res.status));
  }
  // A reply that can't be read as JSON: never its text in an error (it may hold the owner's words, QC-b1-14). It was
  // answered, so it may have been charged: its reservation stands, as for a server error.
  const j = (await res.json().catch(() => {
    throw new CallUncertain('OpenRouter answered with something that is not JSON; what it cost is unknown, so its reservation stays counted');
  })) as { choices?: { message?: { content?: unknown } }[]; usage?: { cost?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown }; error?: { message?: unknown } };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const text = j.choices?.[0]?.message?.content;
  return { text: typeof text === 'string' ? text : '', cost: n(j.usage?.cost), prompt: n(j.usage?.prompt_tokens), completion: n(j.usage?.completion_tokens) };
}

const RESULT_FIELDS = ['title', 'summary_md', 'quotes', 'project', 'items', 'people', 'edits'] as const;

/** The JSON object a model replied with (fences and chatter around it ignored), as submit fields. */
export function parseReply(text: string): Omit<SubmitInput, 'work_id' | 'playbook_version' | 'model'> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let v: unknown;
  try {
    v = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.title !== 'string' || typeof o.summary_md !== 'string') return null;
  const out: Record<string, unknown> = {};
  for (const f of RESULT_FIELDS) if (o[f] !== undefined && o[f] !== null) out[f] = o[f];
  if (out.quotes !== undefined && !Array.isArray(out.quotes)) delete out.quotes;
  if (Array.isArray(out.quotes)) out.quotes = (out.quotes as unknown[]).filter((q): q is { record_id: string; text: string } => !!q && typeof (q as { record_id?: unknown }).record_id === 'string' && typeof (q as { text?: unknown }).text === 'string');
  if (out.project !== undefined && typeof out.project !== 'string') delete out.project;
  return out as Omit<SubmitInput, 'work_id' | 'playbook_version' | 'model'>;
}

export function systemPrompt(pb: Playbook): string {
  return [
    `You are doing TensorBank AI work. Follow this playbook exactly.`,
    '',
    `# Playbook: ${pb.title} (task ${pb.task}, version ${pb.version})`,
    pb.instructions,
    '',
    '# How to answer',
    'You cannot call tools here. Where the playbook says to call tensorbank_submit_result, reply instead with ONE JSON object',
    'holding the fields it would take for this one work item: "title" and "summary_md" always, and "quotes", "project", "items",',
    '"people" or "edits" when the playbook asks for them. Leave out work_id, playbook_version and model (TensorBank adds them).',
    'Use only the records in the work item, cite them inline as [rec_...] with their exact record_id, and copy quotes',
    'character for character. Never include a credential. Reply with the JSON object only.',
  ].join('\n');
}

export function itemPrompt(item: NextWorkBatch['items'][number]): string {
  return JSON.stringify({ work_id: item.work_id, params: item.params, records: item.records });
}

// ---- The run ----

export interface RunReport {
  ran: boolean;
  accepted: number;
  rejected: number;
  errors: number;
  stopped: string | null;
}

let running = false;

/** Whether a run is going on now (the card refreshes while one is). */
export function openRouterRunning(): boolean {
  return running;
}

function failures(db: DB, workId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM openrouter_calls WHERE work_id = ? AND outcome IN ('rejected', 'error')").get(workId) as { n: number }).n;
}

function noteError(db: DB, message: string | null): void {
  db.prepare('UPDATE openrouter SET last_error = ? WHERE id = 1').run(message ? safeErrorText(message).slice(0, 300) : null);
}

/**
 * Does pending work as the OpenRouter connection: due every `every_minutes` (or now, with force), up to
 * a batch of items per run, each with one retry when TensorBank rejects the result. Stops at the cap.
 */
export async function openRouterRun(
  db: DB,
  opts: { sealKey: () => Buffer; playbooksDir: string; fetchImpl?: typeof fetch; force?: boolean; onAccepted?: () => void; nowMs?: number },
): Promise<RunReport> {
  const report: RunReport = { ran: false, accepted: 0, rejected: 0, errors: 0, stopped: null };
  if (running) return report;
  const s = openRouterSettings(db);
  if (!s.enabled || !s.has_key || !s.principal_id || aiPaused(db)) return report;
  const now = opts.nowMs ?? Date.now();
  if (!opts.force && s.last_run_at && now - Date.parse(s.last_run_at) < (s.every_minutes - 1) * 60_000) return report;
  const stored = getPrincipal(db, s.principal_id);
  if (!stored) return report;
  const who = currentPrincipal(db, stored);
  if (who.status !== 'active' || who.removed_at) return report;
  running = true;
  report.ran = true;
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    // Inside the try: a write failing (the database busy) still clears running in finally, so later runs aren't stopped.
    db.prepare('UPDATE openrouter SET last_run_at = ? WHERE id = 1').run(new Date(now).toISOString());
    const prices = await modelPrices(fetchImpl, now);
    const tried = new Set<string>();
    // Items left for other workers this run (a doc-press item too long to send whole): their reason stays shown (QC377-6).
    let skipped = 0;
    let done = 0;
    for (const task of listPlaybookTasks(opts.playbooksDir)) {
      const model = modelFor(s, task);
      if (!model) continue;
      const price = prices.get(model);
      if (!price) {
        report.errors++;
        noteError(db, `OpenRouter lists no price for ${model}, so it can't be kept under the cap; choose another model for ${task}.`);
        continue;
      }
      const pb = loadPlaybook(opts.playbooksDir, task);
      // Items this worker leaves alone: tried this run, or failed too often (never in the way of later ones).
      const exclude = (id: string) => tried.has(id) || failures(db, id) >= OPENROUTER_LIMITS.failuresPerItem;
      let playbookChanged = false;
      while (done < OPENROUTER_LIMITS.itemsPerRun && !playbookChanged) {
        // As the connection is now: disabled, retired or limited since the last item, it stops.
        const fresh = currentPrincipal(db, who);
        if (fresh.status !== 'active' || fresh.removed_at) return report;
        // The built-in worker holds nothing (work.ts NextWorkOptions.noLease) and still leaves items others hold.
        const item = nextWork(db, pb, 1, { principal: fresh, exclude, noLease: true }).items[0];
        if (!item) break;
        tried.add(item.work_id);
        // A Doc Press item must be read whole (its edits name its sections, the release its evidence): one cut short to fit
        // is left to a worker that can fetch the rest, never sent here, where no tool can (QC373-10).
        if (task === 'doc-press' && item.records.some((r) => r.truncated)) {
          skipped++;
          noteError(db, 'A doc-press item is too long to send whole through OpenRouter; it is left to a worker that can read it in parts.');
          continue;
        }
        done++;
        const messages: Message[] = [
          { role: 'system', content: systemPrompt(pb) },
          { role: 'user', content: itemPrompt(item) },
        ];
        for (let attempt = 0; attempt < 2; attempt++) {
          // Never past the per-item limit, a retry included.
          if (failures(db, item.work_id) >= OPENROUTER_LIMITS.failuresPerItem) break;
          // Before every call, the retry included: still on, still keyed, the connection still active,
          // and the item still pending and this worker's to do with inputs it may read.
          const gate = callGate(db, opts.sealKey, who, pb, item.work_id, model);
          if ('stop' in gate) {
            if (gate.stop) {
              report.stopped = gate.why;
              return report;
            }
            break;
          }
          // The inputs as this worker may read them now must be exactly those the messages hold; otherwise
          // nothing cached (the item, an earlier reply) is sent again, and the item waits for the next run.
          if (itemPrompt(gate.item) !== messages[1]!.content) break;
          const bytes = messages.reduce((a, m) => a + Buffer.byteLength(m.content, 'utf8'), 0);
          if (bytes > OPENROUTER_LIMITS.promptBytesMax) {
            report.errors++;
            noteError(db, `A ${task} item is too large to send through OpenRouter; it is left to other workers.`);
            break;
          }
          const callId = reserve(db, task, item.work_id, model, worstCase(price, bytes, messages.length), opts.nowMs ?? Date.now());
          if (!callId) {
            report.stopped = 'monthly cap reached';
            noteError(db, `Stopped at the monthly cap ($${row(db).monthly_cap_usd.toFixed(2)}).`);
            return report;
          }
          let reply: Reply;
          const started = Date.now();
          try {
            reply = await chat(fetchImpl, gate.apiKey, model, messages, gate.noRetention, price);
          } catch (err) {
            report.errors++;
            if (err instanceof CallRefused) {
              settle(db, callId, { outcome: 'error', cost: 0, seconds: (Date.now() - started) / 1000, error: err.message });
              noteError(db, err.message);
              if (err.stop) {
                report.stopped = err.message;
                return report;
              }
            } else {
              // Sent, outcome unknown: the reservation (an upper bound) stands.
              settle(db, callId, { outcome: 'error', seconds: (Date.now() - started) / 1000, error: safeErrorText(err) });
              noteError(db, err instanceof CallUncertain ? err.message : `OpenRouter call failed: ${safeErrorText(err)}`);
              if (err instanceof CallUncertain) {
                report.stopped = err.message;
                return report;
              }
            }
            break;
          }
          const usage = { cost: reply.cost, prompt: reply.prompt, completion: reply.completion, seconds: (Date.now() - started) / 1000 };
          const fields = parseReply(reply.text);
          if (!fields) {
            report.errors++;
            settle(db, callId, { outcome: 'error', ...usage, error: 'The reply was not the JSON object asked for.' });
            break;
          }
          // The playbook may have changed while the model worked (an edit, a promotion or a revert): a result written under
          // the old one isn't submitted, and the task waits for the next run (which starts from the playbook as it is then).
          if (loadPlaybook(opts.playbooksDir, task).sha256 !== pb.sha256) {
            settle(db, callId, { outcome: 'error', ...usage, error: 'The playbook changed while the model worked; the item waits for the next run.' });
            playbookChanged = true;
            break;
          }
          const out = submitResult(db, pb, gate.principal, { ...fields, work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model: `openrouter/${model}` });
          if (out.status === 'rejected') {
            report.rejected++;
            settle(db, callId, { outcome: 'rejected', ...usage, error: out.errors.join(' ') });
            messages.push({ role: 'assistant', content: reply.text }, { role: 'user', content: `TensorBank rejected that result:\n- ${out.errors.join('\n- ')}\nReply with the corrected JSON object only.` });
            continue;
          }
          // Accepted only when this call's result was the one kept: another worker's finishing first (already completed) leaves
          // it a charged call that produced nothing (QC372-1).
          settle(db, callId, out.status === 'accepted' ? { outcome: 'accepted', ...usage } : { outcome: 'error', ...usage, error: 'Another worker finished the item first.' });
          if (out.status === 'accepted') {
            report.accepted++;
            opts.onAccepted?.();
          }
          break;
        }
      }
    }
    if (!report.stopped && report.errors === 0 && !skipped) noteError(db, null);
    return report;
  } catch (err) {
    noteError(db, safeErrorText(err));
    report.errors++;
    return report;
  } finally {
    running = false;
    if (report.accepted || report.rejected || report.errors) {
      audit(db, { actor: s.principal_id, action: 'openrouter.run', outcome: report.stopped ? 'error' : 'ok', detail: { accepted: report.accepted, rejected: report.rejected, errors: report.errors, stopped: report.stopped } });
    }
  }
}

// ---- Model Lab trials ----

const trialsRunning = new Set<string>();

/** Whether this trial's calls are being made now. */
export function openRouterTrialRunning(id: string): boolean {
  return trialsRunning.has(id);
}

/**
 * Does a Model Lab trial that runs through OpenRouter (lab.ts): each of its pending items, once, with the trial's model
 * and effort, under the playbook the item carries, each call reserved against the month's cap as any other (and none
 * made past it), with one retry when TensorBank rejects the result. Started by the owner (starting the trial, or
 * continuing it); the scheduled worker never does trial work. The trial's items wait for the OpenRouter connection
 * alone (work.ts itemRoute), and are given to it as to any worker (its limits and disabling apply).
 */
export async function openRouterTrial(db: DB, trialId: string, opts: { sealKey: () => Buffer; playbooksDir: string; fetchImpl?: typeof fetch }): Promise<RunReport> {
  const report: RunReport = { ran: false, accepted: 0, rejected: 0, errors: 0, stopped: null };
  if (trialsRunning.has(trialId)) return report;
  const t = getTrial(db, trialId);
  if (t.via !== 'openrouter' || t.status !== 'running' || !t.model) return report;
  const model = t.model;
  trialsRunning.add(trialId);
  report.ran = true;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const stop = (why: string) => {
    report.stopped = why;
    noteTrialError(db, trialId, why);
    return report;
  };
  try {
    const s = openRouterSettings(db);
    if (!s.has_key) return stop('The OpenRouter key was removed.');
    if (s.principal_id !== t.worker_id) return stop('The OpenRouter connection changed since this trial began; start a new trial.');
    if (aiPaused(db)) return stop('AI work is paused (Settings).');
    const stored = getPrincipal(db, t.worker_id);
    if (!stored) return stop('The OpenRouter connection was removed.');
    const prices = await modelPrices(fetchImpl);
    const price = prices.get(model);
    if (!price) return stop(`OpenRouter lists no price for ${model}, so it can't be kept under the cap.`);
    const pb = loadPlaybook(opts.playbooksDir, EVAL_TASK);
    noteTrialError(db, trialId, null);
    for (const workId of pendingTrialWork(db, trialId)) {
      if (getTrial(db, trialId).status !== 'running') return stop('The trial was cancelled.');
      const who = currentPrincipal(db, stored);
      if (who.status !== 'active' || who.removed_at) return stop('The OpenRouter connection is disabled.');
      const first = nextWork(db, pb, 1, { workId, principal: who, noLease: true }).items[0];
      if (!first) continue; // withdrawn (its records changed or went), or no longer this worker's
      const carriedPb = (first.params?.eval as { playbook?: { task?: unknown; version?: unknown; title?: unknown; instructions?: unknown } } | undefined)?.playbook;
      if (!carriedPb || typeof carriedPb.instructions !== 'string' || typeof carriedPb.title !== 'string') continue;
      const messages: Message[] = [
        { role: 'system', content: systemPrompt({ title: carriedPb.title, task: String(carriedPb.task ?? ''), version: Number(carriedPb.version ?? 0), instructions: carriedPb.instructions } as Playbook) },
        { role: 'user', content: itemPrompt(first) },
      ];
      for (let attempt = 0; attempt < 2; attempt++) {
        // Before every call: still on, keyed, the connection active, the trial running, and the item still pending and
        // this worker's with the inputs the messages were built from.
        if (aiPaused(db)) return stop('AI work is paused (Settings).');
        if (getTrial(db, trialId).status !== 'running') return stop('The trial was cancelled.');
        const apiKey = apiKeyOf(db, opts.sealKey());
        if (!apiKey) return stop('The OpenRouter key was removed.');
        const fresh = currentPrincipal(db, stored);
        if (fresh.status !== 'active' || fresh.removed_at) return stop('The OpenRouter connection is disabled.');
        const again = nextWork(db, pb, 1, { workId, principal: fresh, noLease: true }).items[0];
        if (!again || itemPrompt(again) !== messages[1]!.content) break;
        const bytes = messages.reduce((a, m) => a + Buffer.byteLength(m.content, 'utf8'), 0);
        if (bytes > OPENROUTER_LIMITS.promptBytesMax) {
          report.errors++;
          noteTrialError(db, trialId, 'An item is too large to send through OpenRouter.');
          break;
        }
        const callId = reserve(db, EVAL_TASK, workId, model, worstCase(price, bytes, messages.length, OPENROUTER_LIMITS.trialMaxOutputTokens));
        if (!callId) return stop(`Stopped at the monthly cap ($${row(db).monthly_cap_usd.toFixed(2)}); raise it in Workers › OpenRouter, then continue the trial.`);
        let reply: Reply;
        const started = Date.now();
        try {
          reply = await chat(fetchImpl, apiKey, model, messages, openRouterSettings(db).no_data_retention, price, { maxOutput: OPENROUTER_LIMITS.trialMaxOutputTokens, effort: t.effort });
        } catch (err) {
          report.errors++;
          if (err instanceof CallRefused) {
            settle(db, callId, { outcome: 'error', cost: 0, seconds: (Date.now() - started) / 1000, error: err.message });
            if (err.stop) return stop(err.message);
            noteTrialError(db, trialId, err.message);
          } else {
            settle(db, callId, { outcome: 'error', seconds: (Date.now() - started) / 1000, error: safeErrorText(err) });
            if (err instanceof CallUncertain) return stop(err.message);
            noteTrialError(db, trialId, `OpenRouter call failed: ${safeErrorText(err)}`);
          }
          break;
        }
        const usage = { cost: reply.cost, prompt: reply.prompt, completion: reply.completion, seconds: (Date.now() - started) / 1000 };
        const fields = parseReply(reply.text);
        if (!fields) {
          report.errors++;
          settle(db, callId, { outcome: 'error', ...usage, error: 'The reply was not the JSON object asked for.' });
          noteTrialError(db, trialId, 'A reply was not the JSON object asked for.');
          break;
        }
        if (loadPlaybook(opts.playbooksDir, EVAL_TASK).sha256 !== pb.sha256) {
          settle(db, callId, { outcome: 'error', ...usage, error: 'The playbook changed while the model worked.' });
          return stop('The evaluation playbook changed while the model worked; continue the trial.');
        }
        const out = submitResult(db, pb, fresh, { ...fields, work_id: workId, playbook_version: pb.version, playbook_sha256: pb.sha256, model: `openrouter/${model}`, ...(t.effort ? { effort: t.effort } : {}) });
        if (out.status === 'rejected') {
          report.rejected++;
          settle(db, callId, { outcome: 'rejected', ...usage, error: out.errors.join(' ') });
          messages.push({ role: 'assistant', content: reply.text }, { role: 'user', content: `TensorBank rejected that result:\n- ${out.errors.join('\n- ')}\nReply with the corrected JSON object only.` });
          continue;
        }
        settle(db, callId, out.status === 'accepted' ? { outcome: 'accepted', ...usage } : { outcome: 'error', ...usage, error: 'Another worker finished the item first.' });
        if (out.status === 'accepted') {
          report.accepted++;
          noteTrialCall(db, workId);
        }
        break;
      }
    }
    return report;
  } catch (err) {
    report.errors++;
    noteTrialError(db, trialId, safeErrorText(err));
    return report;
  } finally {
    trialsRunning.delete(trialId);
    audit(db, { actor: t.worker_id, action: 'lab.trial_run', target: trialId, outcome: report.stopped ? 'error' : 'ok', detail: { accepted: report.accepted, rejected: report.rejected, errors: report.errors, stopped: report.stopped } });
  }
}

/** Tasks OpenRouter may be given (every playbook but the memory import). */
export function openRouterTasks(playbooksDir: string): string[] {
  return listPlaybookTasks(playbooksDir).filter((t) => openRouterMayDo(t));
}
