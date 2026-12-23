// A stand-in for T3 Code, for the demo and the tests. It answers the few tools we use, in the shapes the real 0.1.17 gave us.
// No agent runs here and nothing leaves this computer.
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

interface Item { type: string; text?: string; position: number; messageId?: string; createdBy: string; creationSource: string; updatedAt: string }
export interface FakeThread { threadId: string; projectId: string; title: string; status: string; waitingForInput: boolean; settled: boolean; providerInstanceId: string; model: string; link: string; createdAt: string; updatedAt: string; items: Item[]; schema?: any; prompt?: string; output?: unknown; until?: number; env: string; turns: { startedAt: string; completedAt: string | null; executedModel: string }[] }
const iso = (t = Date.now()) => new Date(t).toISOString();

const refusal = (code: string, message: string) => new Error(JSON.stringify({ _tag: 'OrchestratorMcpFailure', code, message }));

export class FakeT3 {
  readonly token = `demo_${randomUUID()}`;
  readonly environmentId = 'demo-laptop';
  readonly projects: { id: string; title: string; workspaceRoot: string; repositoryIdentity?: { canonicalKey: string }; env: string }[] = [];
  readonly threads = new Map<string, FakeThread>();
  readonly requests = new Map<string, { threadId: string; questions: any[] }>();
  readonly calls: { name: string; args: any }[] = [];
  links: { environmentId: string; label: string; status: string }[] = [];
  /** Seconds of pretend work. Tests set it to 0. */
  work = 14;
  /** What a helper hands back. Replace it in a test to send something wrong. */
  reply: (t: FakeThread) => unknown = canned;
  /** Holds one call up for as long as a test needs, as a slow connection would. */
  wait: (name: string, args: any) => Promise<void> | void = () => undefined;
  /** Does the work and then loses the answer, as a connection that breaks at the wrong moment would. */
  lose: (name: string, args: any) => boolean = () => false;
  /** What the owner says when an app asks to be let in: the scopes, or null for no. Tests set it. Nobody is asked: the page of approval sends the browser straight back. */
  approves: string | null = 'orchestration:read orchestration:operate';
  private readonly asks = new Map<string, URLSearchParams>();
  private readonly named = new Map<string, FakeThread>();
  /** Threads T3 Code would refuse to change for this app, and the code it gives. Tests set it. */
  readonly deny = new Map<string, string>();
  private server: http.Server | null = null;
  base = '';

  async start(port = 0): Promise<this> {
    this.server = http.createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
    await new Promise<void>((ok) => this.server!.listen(port, '127.0.0.1', ok));
    this.base = `http://127.0.0.1:${(this.server.address() as any).port}`;
    return this;
  }
  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
  add(t: Partial<FakeThread> & { title: string; projectId: string }, said: [who: 'you' | 'agent', text: string][] = []): FakeThread {
    const threadId = t.threadId ?? `thread:${randomUUID()}`, at = t.updatedAt ?? iso();
    const x: FakeThread = { threadId, status: 'running', waitingForInput: false, settled: false, providerInstanceId: 'claudeAgent', model: 'example-model', link: `t3-thread://${this.environmentId}/${threadId}`, createdAt: at, updatedAt: at, env: this.projects.find((p) => p.id === t.projectId)?.env ?? this.environmentId, items: [], turns: [], ...t };
    x.turns = [{ startedAt: x.createdAt, completedAt: ['completed', 'idle'].includes(x.status) ? x.updatedAt : null, executedModel: x.model }];
    said.forEach(([who, text]) => this.push(x, who, text, at));
    this.threads.set(threadId, x);
    return x;
  }
  /** `from` is how T3 Code marks a message that a program sent for someone, instead of one typed into T3 Code itself. */
  push(t: FakeThread, who: 'you' | 'agent', text: string, at = iso(), from = 'web'): void {
    t.items.push({ type: who === 'you' ? 'user_message' : 'assistant_message', text, position: t.items.length, createdBy: who === 'you' && from === 'web' ? 'user' : 'agent', creationSource: from, updatedAt: at });
  }
  ask(t: FakeThread, questions: { id: string; header?: string; question: string; options: { label: string; description?: string }[]; multiSelect?: boolean }[]): string {
    const rid = `req-${randomUUID().slice(0, 8)}`;
    this.requests.set(rid, { threadId: t.threadId, questions });
    Object.assign(t, { status: 'waiting', waitingForInput: true });
    return rid;
  }
  /** What an agent did in a task: commands and changed files, as T3 Code lists them. */
  readonly steps = new Map<string, object[]>();
  did(threadId: string, ...l: ([file: string] | [cmd: string, out: string])[]): void {
    this.steps.set(threadId, l.map((x, position) => x.length === 1 ? { position, type: 'file_change', status: 'completed', text: `${x[0]}\n--- a\n+++ b` } : { position, type: 'command_execution', status: 'completed', commandInput: x[0], commandOutput: x[1] }));
  }
  /** Servers it gives its agents: for all projects under '', else under the project. */
  readonly servers: Record<string, Record<string, any>> = {};
  /** Projects in which nobody chose a model, as the real one makes them. */
  noModel = false;
  private step(): void {
    for (const t of this.threads.values()) if (t.until && Date.now() >= t.until) {
      t.until = undefined;
      t.updatedAt = iso();
      t.status = 'completed';
      t.turns.at(-1)!.completedAt = t.updatedAt;
      if (t.schema) t.output = this.reply(t);
      else this.push(t, 'agent', 'Done. I kept the change small and checked it. (Example data: no agent ran.)');
    }
  }
  private tool(name: string, a: any): unknown {
    this.calls.push({ name, args: a });
    this.step();
    const env = a.environmentId ?? this.environmentId, thread = () => {
      const t = this.threads.get(a.threadId);
      if (!t || t.env !== env) throw new Error('Thread not found.');
      return t;
    };
    const no = this.deny.get(a.threadId);
    if (no && (['t3_thread_launch', 't3_thread_send', 't3_thread_interrupt'].includes(name) || a.action === 'respond')) throw refusal(no, 'Runs in full-access/default, above this caller\'s auto/default limit.');
    const show = ({ items, schema, prompt, output, until, turns, env: _, ...t }: FakeThread) => t;
    switch (name) {
      case 't3_environment_read': return { environmentId: this.environmentId, label: 'Example laptop' };
      case 't3_environment_links': return { links: this.links };
      case 't3_mcp_servers_read': return { servers: this.servers[a.projectId ?? ''] ?? {} };
      case 't3_mcp_server_update': {
        if (env !== this.environmentId && !this.links.some((l) => (l as { environmentId: string }).environmentId === env)) throw new Error('This environment is not linked to that one.');
        const at = (this.servers[a.projectId ?? ''] ??= {});
        if (a.server) at[a.name] = a.server; else delete at[a.name];
        return { servers: at };
      }
      case 't3_project_list': return { projects: this.projects.filter((p) => p.env === env).map(({ env: _, ...p }) => p), nextCursor: null };
      case 't3_thread_list': {
        const all = [...this.threads.values()].filter((t) => t.env === env && (!a.statuses || a.statuses.includes(t.status))).sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1));
        const from = a.cursor ?? 0, to = from + (a.limit ?? 50);
        return { threads: all.slice(from, to).map(show), nextCursor: to < all.length ? to : null, total: all.length };
      }
      case 't3_thread_read': {
        if (a.view === 'activity') return { thread: show(thread()), items: this.steps.get(a.threadId) ?? [], hasMore: false };
        const t = thread(), max = a.limit ?? 50, all = t.items.filter((i) => i.position > (a.afterPosition ?? -1));
        // From a position it goes forward, otherwise it gives the newest. Its turns come newest first.
        return a.afterPosition === undefined ? { thread: show(t), recentRuns: [...t.turns].reverse().slice(0, a.runLimit ?? 1), items: all.slice(-max), hasMore: all.length > max } : { thread: show(t), items: all.slice(0, max), hasMore: all.length > max };
      }
      case 't3_pending_request': {
        const t = thread();
        if (a.action === 'list') return { requestIds: [...this.requests].filter(([, r]) => r.threadId === t.threadId).map(([k]) => k) };
        const r = this.requests.get(a.requestId);
        if (!r) throw refusal('invalid_request', 'The pending user-input request was not found.');
        if (a.action === 'read') return { questions: r.questions };
        this.requests.delete(a.requestId);
        // The real one writes the question and the answer into the task, as something a program sent.
        this.push(t, 'you', r.questions.map((q) => `${q.question}\n${[a.answers[q.id]].flat().join(', ')}`).join('\n\n'), iso(), 'mcp');
        t.items.at(-1)!.messageId = `async-answer:${a.requestId}`;
        Object.assign(t, { status: 'running', waitingForInput: false, updatedAt: iso(), until: Date.now() + this.work * 1000 });
        return { sequence: this.calls.length };
      }
      case 't3_thread_launch': {
        if (this.noModel && !a.modelSelection) throw refusal('invalid_request', 'Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.');
        if (a.projectId && a.scratch) throw refusal('invalid_request', 'Pass projectId or scratch, not both.');
        // The same request again is the same thread, as in the real one.
        const had = this.named.get(a.clientRequestId);
        if (had) return { threadId: had.threadId, status: had.status, link: had.link, modelSelection: { instanceId: had.providerInstanceId, model: had.model } };
        const t = this.add({ title: a.title ?? 'New task', projectId: a.projectId ?? 'scratch', status: 'running', providerInstanceId: a.modelSelection?.instanceId ?? 'claudeAgent', model: a.modelSelection?.model ?? 'example-model', env, schema: a.outputSchema, prompt: a.message, until: Date.now() + (a.outputSchema && this.work < 900 ? Math.min(this.work, 6) : this.work) * 1000 });
        this.push(t, 'you', a.message, iso(), 'mcp');
        if (a.clientRequestId) this.named.set(a.clientRequestId, t);
        return { threadId: t.threadId, status: 'queued', link: t.link, modelSelection: { instanceId: t.providerInstanceId, model: t.model } };
      }
      case 't3_thread_wait': {
        const t = thread();
        return t.output !== undefined ? { status: t.status, output: t.output } : { status: t.status, timedOut: !!t.until };
      }
      case 't3_thread_send': {
        const t = thread();
        this.push(t, 'you', a.message, iso(), 'mcp');
        t.turns.push({ startedAt: iso(), completedAt: null, executedModel: t.model });
        Object.assign(t, { status: 'running', updatedAt: iso(), until: Date.now() + this.work * 1000 });
        return { ok: true };
      }
      case 't3_thread_interrupt': thread().turns.at(-1)!.completedAt = iso(); return Object.assign(thread(), { status: 'interrupted', until: undefined, updatedAt: iso() }) && { ok: true };
      case 't3_thread_organize': return Object.assign(thread(), { settled: true }) && { ok: true };
      case 'orchestrator_capabilities': return { providers: [{ providerInstanceId: 'claudeAgent', displayName: 'Claude Code', canRunChildTask: true, models: [{ id: 'example-model' }] }, { providerInstanceId: 'codex', displayName: 'Codex', canRunChildTask: true, models: [{ id: 'example-model' }] }] };
      default: throw new Error(`Unknown tool ${name}`);
    }
  }
  /** The sign-in for outside apps, in the shape of the real one. */
  private async signIn(u: URL, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: object, head = {}) => void res.writeHead(status, { 'content-type': 'application/json', ...head }).end(JSON.stringify(body));
    let raw = '';
    for await (const c of req) raw += c;
    if (u.pathname.startsWith('/.well-known/')) return send(200, { scopes_supported: ['orchestration:read', 'orchestration:operate'] });
    if (u.pathname === '/oauth/mcp/register') return send(201, { client_id: `app-${randomUUID()}` });
    if (u.pathname === '/oauth/mcp/authorize') {
      const code = randomUUID(), to = new URL(u.searchParams.get('redirect_uri')!);
      this.asks.set(code, u.searchParams);
      to.search = new URLSearchParams({ state: u.searchParams.get('state')!, ...(this.approves ? { code } : { error: 'access_denied' }) }).toString();
      return send(302, {}, { location: to.toString() });
    }
    const q = new URLSearchParams(raw), was = this.asks.get(q.get('code') ?? '');
    this.asks.delete(q.get('code') ?? '');
    if (!was || createHash('sha256').update(q.get('code_verifier') ?? '').digest('base64url') !== was.get('code_challenge') || q.get('redirect_uri') !== was.get('redirect_uri')) return send(400, { error: 'invalid_grant' });
    send(200, { access_token: this.token, expires_in: 30 * 86_400, scope: this.approves });
  }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const at = new URL(req.url ?? '/', 'http://local');
    if (/^\/(oauth|\.well-known)\//.test(at.pathname)) return this.signIn(at, req, res);
    if (req.headers.authorization !== `Bearer ${this.token}`) return void res.writeHead(401).end();
    let raw = '';
    for await (const c of req) raw += c;
    const m = JSON.parse(raw);
    if (m.id === undefined) return void res.writeHead(202).end();
    const say = (body: object) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...body }));
    };
    if (m.method === 'initialize') return say({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '0' } } });
    try {
      await this.wait(m.params.name, m.params.arguments ?? {});
      const out = this.tool(m.params.name, m.params.arguments ?? {});
      if (this.lose(m.params.name, m.params.arguments ?? {})) return void res.destroy();
      say({ result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out } });
    } catch (e) {
      say({ result: { isError: true, content: [{ type: 'text', text: (e as Error).message }] } });
    }
  }
}

const BARS = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1080" width="1080" height="1080" font-family="Inter, sans-serif"><rect width="1080" height="1080" fill="#060b14"/><text x="100" y="220" fill="#ecf3fc" font-size="84" font-weight="700">Search got faster</text><text x="100" y="420" fill="#96a8c0" font-size="44">Before</text><rect x="100" y="450" width="880" height="120" rx="18" fill="#24476b"/><text x="950" y="528" text-anchor="end" fill="#ecf3fc" font-size="56" font-weight="700">2.4 seconds</text><text x="100" y="690" fill="#96a8c0" font-size="44">Now</text><rect x="100" y="720" width="37" height="120" rx="12" fill="#ffb45e"/><text x="170" y="798" fill="#ffb45e" font-size="56" font-weight="700">0.1 seconds</text><text x="100" y="960" fill="#64758c" font-size="36">Example data</text></svg>';
/** Builds a plausible, correctly sourced result from the material in the prompt, for whatever shape was asked for. */
function canned(t: FakeThread): unknown {
  const p = t.schema?.properties ?? {}, mat = [...String(t.prompt).matchAll(/<material ref="([^"]+)" title="([^"]*)">\n([\s\S]*?)\n<\/material>/g)].map((m) => ({ ref: m[1]!, title: m[2]!, text: m[3]! }));
  const slow = p.pieces?.items.properties.svg ? mat.find((m) => m.text.includes('2.4 seconds')) : undefined, first = slow ?? (mat[0] ?? { ref: 'none', title: 'Your work', text: 'Nothing yet.' });
  const lines = first.text.split('\n').map((l) => l.replace(/^(Agent|Asked): /, '').trim()).filter((l) => l.length > 20), said = lines.at(-1) ?? first.text, line = said.slice(0, 220).replace(/(?<=[.!?])[^.!?]*$/, '');
  if (p.pieces) {
    const one = p.pieces.items.properties, many = /two|2 different/.test(String(p.pieces.description)) ? 2 : Number(/^(\d) different/.exec(p.pieces.description)?.[1] ?? 1);
    if (slow) return { pieces: [{ title: 'Search, before and after', text: 'Search took 2.4 seconds. Now it takes 0.1 seconds.\n\nIt was reading every line of every invoice.', alt: 'A long bar marked 2.4 seconds above a tiny bar marked 0.1 seconds.', svg: BARS, sources: [{ claim: 'Search took 2.4 seconds. Now it takes 0.1 seconds.', ref: first.ref, quote: line }], guessed: [{ question: 'Say how many invoices?', chose: 'Leave it out', instead: 'Put the number under the long bar' }], guess: { views: 780, because: 'Before and after pictures did best for you so far.' } }] };
    const receipt = first.text.includes('Two receipts went out'), whole = (n: number) => line.slice(0, n).replace(/[^.!?]*$/, '') || line.slice(0, n);
    const q = (claim: string, quote: string) => ({ claim, ref: first.ref, quote }), sources = receipt ? [q('Two receipts for one payment', 'Two receipts went out when the payment page was reloaded.'), q('The first fix hid the problem', 'it hid the second receipt but still charged the work twice'), q('14 old cases checked', '14 old cases were checked and all of them send one receipt.')] : [q(whole(200), whole(200))];
    const guessed = [{ question: 'Say what the customer paid for?', chose: 'Leave it out', instead: 'Say it was an invoice' }];
    const texts = receipt ? ['A customer paid once and got two receipts.\n\nMy agent fixed it. The fix was wrong. It hid the second receipt and still did the work twice.\n\nSo we undid it and gave every payment one number. One number, one receipt.\n\n14 old cases checked. All of them send one.', 'My agent fixed a bug by hiding it.\n\nI only noticed because the work still ran twice.'] : [whole(400), whole(140)];
    return { pieces: Array.from({ length: many }, (_, i) => ({
      title: receipt ? ['The fix that hid the bug', 'Fixed by hiding it'][i] ?? first.title : i ? `${first.title}, shorter` : first.title, text: texts[i] ?? texts[0],
      ...(one.svg ? { svg: BARS.replace('Search got faster', 'One small thing'), alt: 'Two bars, a long one and a short one.' } : {}),
      ...(one.markdown ? { headline: receipt ? 'My agent fixed a bug by hiding it' : first.title, markdown: receipt ? 'A customer paid once and got two receipts.\n\n## The obvious fix\n\nMy agent found it quickly. When the payment page was reloaded, a second receipt went out. So it hid the second receipt.\n\nThat looked right. It was not. The work behind it still ran twice.\n\n## The boring fix\n\nWe undid all of it. Now every payment has one number, and a receipt is sent once for that number.\n\nThen it checked 14 old cases. All of them send one receipt.\n\n## What I took from it\n\n- If the fix makes the problem invisible, look again.\n- Give things a number before you count them.' : `## What happened\n\n${whole(600)}` } : {}),
      ...(one.beats ? { script: receipt ? 'A customer paid once and got two receipts. My agent built the obvious fix. It was wrong. It hid the second receipt, and still did the work twice. So it undid all of it, and gave every payment one number. Fourteen old cases checked. One receipt each.' : whole(400), beats: receipt ? [{ act: 'walk', line: 'Paid once. Got two receipts.', small: '', text: '', secs: 3 }, { act: 'build', line: 'My agent built the obvious fix.', small: '', text: 'FIX', secs: 3.5 }, { act: 'wrong', line: 'It only hid the second one.', small: '', text: 'Still runs twice', secs: 3.5 }, { act: 'rewind', line: 'So it undid all of it.', small: '', text: '', secs: 2.5 }, { act: 'count', line: 'Old cases checked', small: 'One receipt each', text: '14', secs: 3.5 }, { act: 'happy', line: 'One payment. One receipt.', small: '', text: '', secs: 3 }] : [{ act: 'walk', line: 'I asked for one small thing.', small: '', text: '', secs: 3 }, { act: 'build', line: 'It built it.', small: 'Example data', text: 'DONE', secs: 3.5 }, { act: 'happy', line: 'It worked.', small: '', text: '', secs: 3 }] } : {}),
      sources, guessed, guess: { views: 640 - i * 180, because: 'It opens with something that went wrong.' },
    })) };
  }
  if (p.beats) return { worth: true, title: 'The second receipt', beats: [
    { act: 'walk', line: 'Two receipts. One sale.', small: '', text: '', secs: 3 }, { act: 'build', line: 'My agent built the obvious fix.', small: '', text: 'FIX', secs: 3.5 }, { act: 'wrong', line: 'It was wrong.', small: '', text: 'Same sale, sent twice', secs: 3 },
    { act: 'rewind', line: 'So it undid all of it.', small: '', text: '', secs: 2.5 }, { act: 'happy', line: 'One receipt. Every time.', small: '', text: '', secs: 3 }, { act: 'vote', line: 'What should it fix next?', small: '', text: '', secs: 5 }],
    facts: [{ shows: 'Two receipts. One sale.', ref: first.ref, quote: line }], options: [{ label: 'The slow search page', task: 'Find out why search is slow and fix the biggest cause.' }, { label: 'The empty start screen', task: 'Design a better first screen for someone with no data.' }] };
  if (p.looked) {
    // Only what was brought in is quoted, so the demo never opens a page.
    const found = [...String(t.prompt).matchAll(/<found ref="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/found>/g)].map((m) => ({ ref: m[1]!, text: m[2]! })), long = found.filter((m) => m.text.length > 20), kinds = p.ideas.items.properties.kind.enum as string[], goals = (p.ideas.items.properties.goal?.enum ?? []) as string[];
    const e = long.find((m) => /invoice/i.test(m.text)) ?? long[0], next = long.find((m) => m !== e), goal = goals[0] ? { goal: goals[0] } : {}, one = (m: { text: string }) => m.text.split(/(?<=[.!?])\s/)[0]!, kind = kinds.includes('build') ? 'build' : 'words', proof = (m: { ref: string; text: string }) => ({ ref: m.ref, url: '', quote: one(m) });
    return { skipped: '', findings: next ? [{ ...goal, says: `This was in what you brought in: ${one(next)}`, means: 'Example data. A real agent says here what it means for your goal.', recommended: true, ...proof(next) }] : [], ideas: e ? [{ ...goal, kind, ...(kinds.includes('words') ? { format: kind === 'words' ? 'post' : 'none', counted: 'none' } : {}), title: kind === 'build' ? 'Fill in the client from the last invoice' : 'Show the old way first', what: kind === 'build' ? 'A new invoice starts with the client, price and due date of the last one. You change what is different.' : 'A post that opens with how it used to be done, in one line, before saying what changed.', why: 'Most invoices repeat the one before.', hopes: 'A new invoice takes half as many steps.', effort: 'small', recommended: true, against: '', evidence: [proof(e)] }] : [], ...(p.rest ? { rest: found.filter((m) => m !== e && m !== next).map((m) => ({ ref: m.ref, why: 'Example data. A real agent says in a few words why.' })) } : {}), looked: 'Example data: no agent ran.' };
  }
  // The demo has one result to show, and shows it only for the idea it belongs to.
  if (p.worked && !String(t.prompt).includes('Fill in the client from the last invoice')) return { worked: 'unclear', summary: 'This is the demo, so no agent built it. A real one makes the smallest version in a copy of your project and shows here what it changed.', measured: false, before: 0, after: 0, unit: '', better: 'higher', yours: 'none', how: 'Nothing was counted. Example data.', branch: '', risk: '' };
  if (p.worked) return { worked: 'yes', summary: 'A new invoice now starts from the last one for that client. You change what is different and send it.', measured: true, before: 9, after: 4, unit: 'steps to send a second invoice', better: 'lower', how: 'Counted every press and field from "New invoice" to "Sent", before and after, for the same client.', branch: 'try/repeat-last-invoice', risk: 'It copies an old price if you raised it since.' };
  if (p.day) return { day: new Date(Date.now() + (String(t.title).length % 5 + 30) * 86_400_000).toISOString().slice(0, 10), because: 'Example data. A real model says here why.' };
  if (p.entries) {
    const letters = mat.filter((m) => m.ref.length === 1), first = (m: { text: string }) => m.text.split(/(?<=[.!?])\s/)[0]!.slice(0, 200);
    return { entries: letters.map((m) => ({ letter: m.ref, summary: `${m.ref} says: ${first(m)}`, wrong: [], sources: [{ claim: first(m), ref: m.ref, quote: first(m) }] })), posts: letters.length < 2 ? [] : [{ title: 'Same job, two models', text: 'I gave the same job to two AI models.\n\nSame words, one try each. Tomorrow you see both and vote, without knowing who made which.', sources: [], guessed: [], guess: { views: 300, because: 'Example data.' } }] };
  }
  if (p.reply) return { reply: 'Thank you for asking. Not yet, but it is on my list for this week. What would you import first?' };
  if (p.ten_seconds) return { ten_seconds: 'An invoicing app for one person.', gave_up: 'At the pricing table. I could not tell what is free.', steps_done: 3, steps_total: 5, problems: [{ what: 'The page never says what happens after the free month.', page: '', quote: '', fix: 'Add one line under the button.' }], good: 'The first sentence says what it does.', rival: 'Show a finished invoice before asking for an email.' };
  return { title: 'Result', text: 'Example data. A real helper would write its answer here.' };
}
