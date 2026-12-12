import { BankUnavailable } from '../../src/bank/link.js';

// A fake TensorBank for the plan's tests: the Bank tools the built-in assistant calls, as the real one answers them.
// A look (a token without work:write) holds nothing; a take holds the item for the plan (the real Bank's 30-minute
// lease). Submissions follow the verdicts given; a voice distillation needs guide_md as the Bank's validator does. The
// admin routes the card reads (the work list, the routing, OpenRouter's settings) are here too.

export interface FakeItem {
  work_id: string;
  task: string;
  params?: Record<string, unknown> | null;
  records?: Record<string, unknown>[];
  fixture?: boolean;
  version?: number;
  sha?: string;
  /** Held by another worker (not handed to the plan), or ended in the Bank. */
  heldByOther?: boolean;
  status?: 'pending' | 'done' | 'cancelled';
}

export interface BankCall {
  name: string;
  args: Record<string, unknown>;
  /** A look without taking (the token had no work:write). */
  look: boolean;
}

export const SHA = 'a'.repeat(64);

export function fakeBank(queue: FakeItem[], verdicts: string[] = [], o: { openRouter?: { enabled: boolean; has_key: boolean }; routes?: Record<string, string[]> } = {}) {
  const calls: BankCall[] = [];
  const held = new Set<string>();
  const routes = new Map(Object.entries(o.routes ?? {}));
  const state = {
    down: false,
    holdFails: false,
    onTake: null as null | ((workId: string) => void),
    /** A mismatched Bank: answers missing a field ('read_limits', 'has_key', 'connections'), or a routing write it ignores. */
    omit: new Set<string>(),
    ignorePut: false,
  };
  /** Read limits on a connection, by its id (the Bank's Access screen). */
  const limits = new Map<string, string>();
  /** The principals the Square synced (the Bank lists them as connections), and admin reads made to fail. */
  const known = new Set<string>();
  const failing = new Set<string>();
  const offered = (q: FakeItem) => !q.heldByOther && (q.status ?? 'pending') === 'pending';
  const out = (o: unknown) => ({ structuredContent: o });
  const batch = (task: string, item: FakeItem | undefined) => ({
    task,
    playbook: { task, version: item?.version ?? 3, sha256: item?.sha ?? SHA, title: 'Summaries', instructions: 'Summarise.' },
    items: item ? [{ work_id: item.work_id, fixture: !!item.fixture, params: item.params ?? null, records: item.records ?? [{ record_id: 'rec_1', source: 'manual', origin: 'owner', review_state: 'confirmed', body: 'x' }] }] : [],
    remaining_after_batch: 0,
  });
  const bank = {
    calls,
    held,
    routes,
    state,
    queue,
    limits,
    known,
    failing,
    syncPrincipals: async (db?: { prepare: (s: string) => { all: () => { id: string }[] } }) => {
      for (const p of db?.prepare("SELECT id FROM principals WHERE kind = 'agent'").all() ?? []) known.add(p.id);
      return 'synced' as const;
    },
    admin: async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
      if (state.down) throw new BankUnavailable('TensorBank is not answering.');
      if (method === 'GET' && failing.has(path)) return { status: 503, body: {} };
      if (method === 'GET' && path === '/work') return { status: 200, body: { ...(state.omit.has('items') ? {} : { items: queue.map((q, i) => ({ id: q.work_id, task: q.task, status: q.status ?? 'pending', is_fixture: q.fixture ? 1 : 0, ...(state.omit.has('created_at') ? {} : { created_at: `2026-11-20T00:00:${String(i).padStart(2, '0')}.000Z` }) })) }), submissions: [], held: [] } };
      if (method === 'GET' && path === '/connections') return { status: 200, body: state.omit.has('connections') ? null : { connections: [...new Set([...known, ...limits.keys()])].map((id) => ({ id, kind: 'assistant', ...(state.omit.has('read_limits') ? {} : { read_limits: limits.get(id) || null }) })) } };
      if (method === 'GET' && path === '/workers') return { status: 200, body: { tasks: ['digest', 'summarize', 'brief', 'librarian'].map((task) => ({ task, ...(state.omit.has('route') ? {} : { route: { task, workers: routes.get(task) ?? [], fallback_minutes: 60 } }) })), workers: [] } };
      if (method === 'GET' && path === '/openrouter') return { status: 200, body: { settings: { enabled: !!o.openRouter?.enabled, ...(state.omit.has('has_key') ? {} : { has_key: !!o.openRouter?.has_key }), principal_id: 'prn_openrouter' }, ...(state.omit.has('or_tasks') ? {} : { tasks: ['digest', 'summarize', 'brief', 'answer'].map((task) => (state.omit.has('effective') ? { task } : state.omit.has('row_task') && task === 'digest' ? { effective: 'some/model' } : state.omit.has('row_task_blank') && task === 'digest' ? { task: '', effective: 'some/model' } : { task, effective: task === 'answer' ? null : 'some/model' })) }) } };
      const m = /^\/workers\/([a-z-]+)$/.exec(path);
      if (method === 'PUT' && m) {
        if (!state.ignorePut) routes.set(m[1]!, (body as { workers: string[] }).workers);
        return { status: 200, body: { task: m[1], workers: routes.get(m[1]!) } };
      }
      return { status: 404, body: {} };
    },
    callTool: async (_pid: string, name: string, args: Record<string, unknown>, authorize: () => void = () => undefined, opts: { scopes?: readonly string[] } = {}) => {
      authorize();
      if (state.down) throw new BankUnavailable('TensorBank did not answer the call.');
      const look = !!opts.scopes && !opts.scopes.includes('work:write');
      calls.push({ name, args, look });
      let answer: Record<string, unknown> = out({});
      if (name === 'tensorbank_next_work') {
        const item = args.work_id ? queue.find((q) => q.work_id === args.work_id && offered(q)) : queue.find((q) => q.task === args.task && offered(q));
        if (item && !look) {
          held.add(item.work_id);
          state.onTake?.(item.work_id);
        }
        // The item may have gone while it was being taken (onTake): then nothing is handed out.
        answer = out(batch(item?.task ?? String(args.task), item && queue.includes(item) ? item : undefined));
      } else if (name === 'tensorbank_submit_result') {
        const item = queue.find((q) => q.work_id === args.work_id);
        let v = verdicts.shift() ?? 'accepted';
        if (item?.task === 'voice-distill' && typeof args.guide_md !== 'string') v = 'rejected';
        if (v === 'accepted') {
          const i = queue.findIndex((q) => q.work_id === args.work_id);
          if (i >= 0) queue.splice(i, 1);
          answer = out({ status: 'accepted', work_id: args.work_id, record_id: 'rec_new' });
        } else if (v === 'already') answer = out({ status: 'already_completed', work_id: args.work_id, record_id: 'rec_new' });
        else answer = out({ status: 'rejected', work_id: args.work_id, errors: [item?.task === 'voice-distill' ? 'guide_md must be 1-20000 characters.' : 'Cite a record.'] });
      } else if (name === 'tensorbank_hold_work') {
        if (state.holdFails) return out({ status: 'rejected', error: 'Not now.' });
        const i = queue.findIndex((q) => q.work_id === args.work_id);
        if (i >= 0) queue.splice(i, 1);
        answer = out({ status: 'held' });
      }
      authorize();
      return answer;
    },
  };
  return bank;
}

export type FakeBank = ReturnType<typeof fakeBank>;
