// The web server: the screens, a small JSON API for them, and the agents' door. Loopback only; Tailscale puts https in front.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import zlib from 'node:zlib';
import { http } from './core/http.ts';
import type { Bus, Topic } from './core/types.ts';
import { num, oneOf, sha, str, UserError } from './core/util.ts';
import type { Connections } from './connections.ts';
import type { Secrets } from './secrets.ts';
import { FIRST_WORDS, ONLY_ME, type Bank } from './bank/bank.ts';
import { asText } from './bank/text-out.ts';
import { firstWords } from './mcp.ts';
import { Push } from './push.ts';
import { T3Memory } from './t3memory.ts';
import { lastQuestion, yesDoes } from './square/asks.ts';
import { trouble } from './square/trouble.ts';
import { OneLine } from './oneline.ts';
import { allowedMore } from './claudehelpers.ts';
import { findT3 } from './t3look.ts';
import { copyOf, keyMark, sendCopy, showKey } from './copy.ts';
import { reachedBy, settledFor, type Setup } from './setup.ts';
import type { Use } from './use.ts';
import type { Parts } from './square/parts.ts';
import { Agents, type By } from './agents.ts';
import type { Caller } from './core/types.ts';
import { Guides } from './how.ts';
import { byWhom, via } from './square/hand.ts';
import { KINDS, OLDER } from './square/share.ts';
import { OWNER } from './square/learn.ts';
import { maxBytes } from './square/files.ts';
import { endSession, listSessions, redeem, sessionOf } from './pairing.ts';
import { along, scrub, unnamed } from './square/scrub.ts';
import { keepGone, listBackups, keyPath, runBackup } from './backup.ts';
import { FREE } from './settings.ts';
import type { Mention } from './mention.ts';
import { Report } from './report.ts';
import type { Updates } from './updates.ts';

const WEB: Record<string, string> = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2', ttf: 'font/ttf', webmanifest: 'application/manifest+json' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const SAFE = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin' };

/** What a page shows, and how each part is asked for to begin with: the same words as the `query` of that part in web/ (test/square-first.test.ts holds them together). */
export const OPENING: Record<Topic, string> = { make: '', share: 'older=30', hear: 'older=100', learn: 'older=60', five: '', night: 'older=20', blocks: '', loop: 'older=30', github: '', site: '', tests: '', packs: '', bank: 'part=facts&limit=30', settings: '' };
const EVERY = Object.keys(OPENING) as Topic[];
/** The two longest lists, which the first screen does not show. The page asks for them as soon as it stands. */
const LATER = new Set<Topic>(['github', 'bank']);

/** What the five minutes turned into depends on the agent and the draft, what stands beside an idea on what is settled, and a wish and a block show how the task for them goes. So they follow. */
const FOLLOW: Partial<Record<Topic, Topic[]>> = { make: ['five', 'loop', 'hear', 'blocks'], share: ['five', 'loop'], bank: ['loop'] };
const follow = (t: Topic): Topic[] => [t, ...(FOLLOW[t] ?? [])];

/** Tells open screens which part to draw again. Many changes at once become one message. */
export class ScreenBus implements Bus {
  /** Each open screen, and the sign-in it belongs to. */
  private readonly out = new Map<ServerResponse, string>();
  private readonly due = new Set<Topic>();
  private timer: NodeJS.Timeout | null = null;
  /** How often something changed since this process began, and when each part did last. A page says up to where it knows. */
  private readonly born = Date.now().toString(36);
  private n = 0;
  private readonly last = new Map<Topic, number>();
  onCount: (n: number) => void = () => undefined;
  now(): string {
    return `${this.born}.${this.n}`;
  }
  emit(topic: Topic, alone = false): void {
    this.n++;
    for (const t of alone ? [topic] : follow(topic)) this.last.set(t, this.n), this.due.add(t);
    this.timer ??= setTimeout(() => {
      const msg = `id: ${this.now()}\ndata: ${JSON.stringify([...this.due])}\n\n`;
      this.due.clear();
      this.timer = null;
      for (const r of this.out.keys()) r.write(msg);
    }, 60);
  }
  /** What changed since a moment that a page knows. From another process nobody knows, so everything may have. */
  changed(since: string | null): Topic[] {
    const [born, n] = (since ?? '').split('.');
    return !since ? [] : born === this.born ? [...this.last].filter(([, at]) => at > Number(n)).map(([t]) => t) : EVERY;
  }
  add(res: ServerResponse, session: string, since: string | null = null): void {
    this.out.set(res, session);
    const missed = this.changed(since);
    if (missed.length) res.write(`id: ${this.now()}\ndata: ${JSON.stringify(missed)}\n\n`);
    this.onCount(this.out.size);
    const beat = setInterval(() => res.write(': here\n\n'), 25_000);
    res.on('close', () => {
      clearInterval(beat);
      this.out.delete(res);
      this.onCount(this.out.size);
    });
  }
  /** A screen whose sign-in ended hears it at once: every part is read again, and refused. */
  ended(prefix: string): void {
    for (const [r, s] of this.out) if (s.startsWith(prefix)) r.end(`data: ${JSON.stringify(['settings'])}\n\n`);
  }
  close(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const r of this.out.keys()) r.end();
  }
}

export interface AppOptions {
  secrets: Secrets;
  push: Push;
  /** When the owner last looked at a page of this app. */
  looked: { at: number };
  /** Filled here, for the command line: it takes the memory out of T3 Code before everything is removed. */
  memory: { now: T3Memory | null };
  setup: Setup;
  mention: Mention;
  /** Somebody really does something here (src/use.ts). */
  use: Use;
  /** Filled here too: what the owner's agents reach the Square through. The tools for it are made before this app is. */
  agents: { now: Agents | null };
  /** A task that must know nothing. */
  silent: (c: Caller) => boolean;
  /** The folder with the guides. */
  docs: string;
  /** The folder of Claude Code's settings of this user, or null: then they are not touched. */
  claude: string | null;
  /** The same for Codex. */
  codex: string | null;
  /** Where it is installed, or null when it runs from its source folder. */
  home: string | null;
  parts: Parts; connections: Connections; bus: ScreenBus; updates: Updates; webDir: string; version: string; demo: boolean;
  publicOrigin: string | null; mcp: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** A program that turns a recording into text on this machine, if the owner set one up. */
  transcriber: string | null;
  connector: string;
  /** The port the bot door opens on. */
  botPort: number;
  /** Whether it is open, and why not. `doors` opens or shuts it to match the switch, and is done when that is known. */
  door: () => { on: boolean; error: string | null };
  doors: () => Promise<void>;
}
type Body = Record<string, any>;

/** Each of these is about one version of a draft or an episode, so it has to say which. */
const VERSIONED = new Set(['share/edit', 'share/vouch', 'share/revise', 'share/keepvoice', 'share/pick', 'share/open', 'share/posted', 'share/guess', 'night/edit', 'night/vouch', 'night/keepvoice', 'night/approve', 'night/posted', 'share/bin', 'night/bin', 'night/reopen']);
/** These also decide about a recording or a film: they take it along, call it right, or say it is the one that went out. So they name it too. */
const WITH_TAKES = new Set(['share/bin', 'share/pick', 'share/keepvoice', 'share/posted', 'night/bin', 'night/reopen', 'night/keepvoice', 'night/posted']);
/** These decide about one idea, so they name the one that was on the screen: with its goal, and what the owner settled that it comes near. */
const STAMPED = new Set(['queue', 'unqueue', 'try', 'keep', 'later', 'no', 'back', 'again', 'shipped', 'stop', 'tell', 'end'].map((x) => `loop/${x}`));
/** And these about one finding of a look. */
const FINDINGS = new Set(['loop/remember', 'loop/skip']);
/** Presses that change nothing anybody would miss: an open page says that it is there, a notice is put away. */
const NO_USE = new Set(['look/here', 'trouble/hide', 'copy/key', 'copy/make', 'updates/look', 'updates/install', 'updates/back']);
/** How long a quiet connection stays open. Tailscale's own door keeps one for 90 seconds; hanging up before that loses whatever is sent at that moment. */
export const QUIET_MS = 120_000;
export function createApp(o: AppOptions): Server {
  const { parts: d, connections, bus } = o;
  const pub = o.publicOrigin ? new URL(o.publicOrigin) : null;
  const okHost = (h: string | undefined) => {
    const name = String(h ?? '').toLowerCase();
    return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(name) || (!!pub && (name === pub.host || name === pub.hostname));
  };
  const secure = (req: IncomingMessage) => !!pub && String(req.headers.host).toLowerCase().startsWith(pub.hostname) && pub.protocol === 'https:';
  const originOf = (req: IncomingMessage) => `${secure(req) ? 'https' : 'http'}://${req.headers.host}`;
  const sameSite = (req: IncomingMessage) => {
    const from = req.headers.origin, site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') return false;
    return from === originOf(req);
  };
  /** Sends a text, packed where the browser can unpack it. It costs a millisecond here and saves most of the way to a phone. */
  const send = (res: ServerResponse, status: number, text: string | Buffer, headers: Record<string, string>, quality = 4) => {
    // A proxy or a virus scanner in between may take only the older way.
    const takes = String(res.req.headers['accept-encoding'] ?? ''), how = text.length < 1400 ? null : /\bbr\b/.test(takes) ? 'br' : /\bgzip\b/.test(takes) ? 'gzip' : null;
    const body = how === 'br' ? zlib.brotliCompressSync(text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: text.length } }) : how ? zlib.gzipSync(text) : Buffer.from(text);
    res.writeHead(status, { ...SAFE, ...headers, vary: 'accept-encoding', ...(how ? { 'content-encoding': how } : {}), 'content-length': body.length });
    res.end(res.req.method === 'HEAD' ? undefined : body);
  };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => text(res, status, JSON.stringify(body), headers);
  const text = (res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => send(res, status, body, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'", ...headers });
  // A browser sends its cookies to every port of a machine. Each copy of this app has its own name for its own, so the demo never signs anyone out of the real one.
  const COOKIE = `ts_${sha(path.resolve(d.db.file)).slice(0, 10)}`, mine = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{20,100})`);
  const cookie = (req: IncomingMessage) => mine.exec(String(req.headers.cookie ?? ''))?.[1];
  /** How far back a list goes. More is asked for with ?older=, or by the name of the list where there are several. */
  const older = (q: URLSearchParams, usual: number, name = 'older') => (q.get(name) ? num(q.get(name), 'How many', usual, 100_000) : usual);

  const memory = o.memory.now = new T3Memory(d.hub, o.connections, o.secrets, () => ({ dataDir: path.dirname(d.db.file), home: o.home, connector: o.connector, port: (server.address() as { port: number }).port, publicOrigin: reached(), claude: o.claude, codex: o.codex }));
  const ownConnector = createHash('sha256').update(fs.readFileSync(o.connector, 'utf8').replace(/\r/g, '')).digest('hex').slice(0, 12);
  // A new key for the same computer is no way past what the owner set for the old one, and an agent that may only look does not get another one in that may more. The strictest of them holds.
  connections.follows = (made, was) => {
    const r = d.settings.get('agentRights'), had = was.map((c) => r.conns[c]), limit = had.includes('none') ? 'none' : had.includes('look') ? 'look' : null;
    if (limit) d.settings.set({ agentRights: { ...r, conns: { ...r.conns, [made]: limit } } });
  };
  const oneLine = new OneLine(o.connections, o.connector, () => d.hub.machines() as { id: string; label: string }[]);
  if (!o.demo) d.hub.onLook(async () => void (await memory.follow().catch(() => null)));
  /** What the owner settled already about what an agent asks. Only an answer that is in force, never a near one. */
  const settledOn = (question: string, project: string | null) => {
    const a = project ? d.bank.ask(question.slice(0, 1000), { projects: d.bank.readable(project) }) : null;
    return a?.state === 'current' ? a.sentence : null;
  };
  // ---- what the screens read ----
  // Everything here and in `acts` is said once more in src/catalog.ts, for the owner's agents. `by`: one of them asks, and not the owner's own screen.
  const reads: Record<string, (q: URLSearchParams, session: string, by: By | null) => unknown | Promise<unknown>> = {
    make: () => ({
      machines: d.hub.machines(), questions: d.hub.openQuestions().map((q) => ({ ...q, asked: q.asked.map((a: { question: string }) => ({ ...a, settled: settledOn(a.question, q.project) })) })), helpers: d.hub.helpers(12), helpersToday: d.hub.helpersToday(), projects: d.hub.t3Projects(), leftovers: d.leftovers.state(), wants: agents.waiting(),
      tasks: d.db.all(`SELECT t.machine, t.thread_id, t.project, t.title, t.status, t.waiting, t.agent, t.model, t.link, t.updated_at, t.tried, (SELECT e.text FROM bank_evidence e WHERE e.id = t.asks) AS words, m.label AS machine_label, m.status AS machine_status , t.waiting AND t.status IN ('starting','running','waiting') AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.machine = t.machine AND q.thread_id = t.thread_id AND (q.state NOT IN ('answered','gone') OR q.answered_at > ?)) AS permit FROM tasks t JOIN machines m ON m.id = t.machine WHERE t.helper = 0 AND (t.settled = 0 OR t.updated_at > ?) ORDER BY t.waiting DESC, t.updated_at DESC LIMIT 80`, Date.now() - d.hub.hush, Date.now() - 86_400_000).map(({ words, ...t }) => ((q) => (q && ['completed', 'idle'].includes(t.status) ? { ...t, asks: q, yes: yesDoes(q) } : t))(lastQuestion(words))),
      // An answer that was to hold from now on, and is too long to settle as it is.
      shorter: d.hub.tooLong((x) => d.marks.get(`trouble:${x}`) !== null).map((x) => ({ ...x, standing: d.bank.standing(x.project, x.subject) })),
      report: report.waits(), erased: erased(), unnamed: d.hub.unnamed(), trouble: trouble({ db: d.db, connections: o.connections, lastBackup, hidden: (x) => d.marks.get(`trouble:${x}`) !== null }), // `other`: its tasks reach the memory over a connection that somebody set up by hand, so nobody is asked to press for it.
      memory: o.demo ? [] : memory.state().map((m) => ({ ...m, other: m.on ? null : reachedBy(d.db, m.machine) })), offered: d.marks.get('trouble:memory') !== null, quiet: d.marks.get('trouble:rules') !== null, proven: d.bank.proven() || d.marks.get('trouble:proof') !== null, settled: settledFor(d.db, o.demo ? null : o.setup.rooms()).reduce((n, r) => n + r.n, 0),
      tasksTotal: d.db.get(`SELECT COUNT(*) n FROM tasks t JOIN machines m ON m.id = t.machine WHERE t.helper = 0 AND (t.settled = 0 OR t.updated_at > ?)`, Date.now() - 86_400_000)!.n,
    }),
    share: (q) => ({ pieces: d.share.list(older(q, OLDER)), postedTotal: d.share.postedTotal() }),
    piece: (q) => d.share.get(str(q.get('id'), 'Draft', 80)),
    episode: (q) => d.night.get(str(q.get('id'), 'Episode', 80)),
    hear: (q) => ({ heard: ((all) => d.hear.list(older(q, 100)).map((h) => ({ ...h, idea: [h, ...h.others].map((x: any) => all.get(`heard:${x.id}`)).find(Boolean) ?? null, test: h.topic === 'model test' ? (d.db.get('SELECT id FROM model_tests WHERE heard = ?', h.id)?.id ?? null) : null })))(d.loop.refs()), hidden: d.hear.hidden(older(q, 100)), old: d.hear.old().length, visits: d.stranger.list(), projects: d.hub.t3Projects() }),
    learn: (q) => ({ calls: d.learn.calls(older(q, 60)), closedTotal: d.learn.closedTotal(), scores: d.learn.scores(), days: d.learn.dayScores(), models: d.settings.get('contenders'), board: d.learn.board().stamp, stops: d.learn.stops(), patterns: d.learn.patterns(), goals: d.learn.goals(), ripple: d.learn.ripple(), account: d.db.all(`SELECT name, value, at FROM measures WHERE piece IS NULL AND at > ? ORDER BY at`, Date.now() - 92 * 86_400_000) }),
    bank: (q, _, by) => ((page) => ({ projects: d.bank.projects(), ...page, facts: ((mine) => page.facts.map((f) => (mine[f.id] ? { ...f, yours: mine[f.id] } : f)))(d.bank.behind(page.facts)), reached: d.bank.reached(page.facts.map((f) => f.id), Date.now() - 7 * 86_400_000), changes: d.bank.changes(60), missing: d.bank.missing().slice(0, 12), notes: d.db.get(`SELECT COUNT(*) n FROM bank_evidence WHERE source IN ('note','bot') AND role != 'owner' AND at > ?`, Date.now() - 14 * 86_400_000)!.n, evidence: d.db.get('SELECT COUNT(*) n FROM bank_evidence')!.n, unread: d.hub.unread() }))(d.bank.page({ part: q.get('part'), project: theirs(q.get('project'), by), limit: q.get('limit') })),
    five: (q) => d.five.day((q.get('keep') ?? '').split(',').filter(Boolean).slice(0, 10)),
    night: (q) => ({ episodes: d.night.list(older(q, 20)), olderTotal: d.night.olderTotal(), projects: d.hub.t3Projects() }),
    blocks: () => ({ size: d.settings.get('blockSize'), title: d.settings.get('blockTitle'), blocks: d.blocks.list() }),
    loop: (q) => d.loop.list(older(q, 30), older(q, 300, 'finds'), older(q, 100, 'none')),
    idea: (q) => d.loop.one(q.get('id')),
    site: () => ({ ...d.site.view(), board: d.learn.boardChanged() }),
    tests: () => ({ tests: d.tests.list(), models: d.settings.get('contenders'), projects: d.hub.t3Projects(), machines: d.hub.machines() }),
    test: (q) => d.tests.get(str(q.get('id'), 'Test', 80)),
    packs: () => ({ packs: d.packs.list() }),
    github: () => ({ repos: d.github.overview(), roads: d.github.roads(), key: d.github.hasKey(), projects: d.hub.t3Projects().map((p) => ({ ...p, repo: d.loop.repoOf(p.machine, p.id) ?? d.db.get('SELECT repo FROM aims WHERE machine = ? AND t3_project = ? AND repo IS NOT NULL', p.machine, p.id)?.repo ?? null })) }),
    /** What somebody asked for, whole. Read from GitHub when the owner opens it. */
    issue: async (q) => ({ text: o.demo ? '' : await d.github.text(q.get('repo'), num(q.get('n'), 'Number', 1, 1e9)) }),
    settings: (_, session) => ({ memory: o.demo ? [] : memory.state().map((m) => (d.marks.get(`trouble:line:${m.machine}`) !== null ? { ...m, line: [] } : m)), more: o.demo ? [] : allowedMore(o.claude), settings: d.settings.all(), doors: { app: (server.address() as { port?: number } | null)?.port ?? null, bot: o.botPort || null }, door: { ...o.door() }, did: d.db.get('SELECT MAX(MAX(at, COALESCE(ended, 0))) at FROM agent_acts')!.at, connections: connections.list().map((c) => ({ ...c, old: !!connections.has.get(c.id) && connections.has.get(c.id) !== ownConnector })), sessions: listSessions(d.db).map((s) => ({ ...s, here: session.startsWith(s.id) })), machines: d.hub.machines(), note: JSON.parse(d.marks.get('nightNote') ?? 'null'), version: o.version, demo: o.demo, address: o.publicOrigin, addressIs: o.setup.known(), transcribes: !!o.transcriber, backup: lastBackup(), copied: Number(d.marks.get('copied')) || null, keyKept: d.marks.get('keykept') !== null && d.marks.get('keykept') === keyMark(path.dirname(d.db.file)), updates: { ...o.updates.view(), quiet: o.mention.quiet() !== null } }),
    /** Asked again and again while a new version is being installed. */
    updates: () => ({ ...o.updates.view(), quiet: o.mention.quiet() !== null, versions: o.updates.versions() }),
    /** What stays and what goes on the way back to an older version. The owner reads it before the press. */
    wayback: (q) => o.updates.wayback(str(q.get('to'), 'Version', 60)),
    agents: (q) => d.hub.agents(str(q.get('machine'), 'Machine', 200)),
    // Why it did what it did: which of the owner's decisions it had.
    heard: (q) => d.bank.heardBy(str(q.get('thread'), 'Task', 200)),
    talk: async (q) => {
      const lines = await d.hub.conversation(str(q.get('machine'), 'Machine', 200), str(q.get('thread'), 'Task', 200)), mark = sha(JSON.stringify(lines)).slice(0, 12);
      return q.get('was') === mark ? { same: true } : { mark, lines };
    },
    given: (q, _, by) => (mineOnly(q.get('fact'), by), d.bank).given(str(q.get('fact'), 'Fact', 80)).map((g) => ({ ...g, title: d.db.get('SELECT title FROM tasks WHERE thread_id = ?', g.threadId)?.title ?? null })),
    /** What would go along if this were forgotten. Looked at before the owner says yes, and `seen` names exactly that list. */
    forgets: (q, _, by) => (mineOnly(q.get('evidence') ?? q.get('fact'), by), along(d.db, d.bank, target(q.get('evidence'), q.get('fact')))),
    // With a subject: what is in force on it, for the screen to show before something replaces it.
    source: (q, _, by) => (q.get('subject') !== null ? { standing: d.bank.standing(theirs(str(q.get('project'), 'Project', 120), by)!, str(q.get('subject'), 'About', 200)) } : d.bank.get(str(q.get('id'), 'Source', 80), { projects: every(by) })),
    // Only while nothing is connected: after that nobody needs it.
    // `again`: one that was connected and wants a new sign-in. `linux`: the page wants to know whether it stands on this very machine, or only looks like it, through a tunnel.
    t3here: async () => {
      const ms = o.demo ? [] : d.hub.machines().filter((m) => !m.via);
      return { ...(o.demo || ms.length ? { here: null, private: null } : await findT3()), again: (ms.find((m) => !m.signedIn) ?? ms.find((m) => m.canAct === false))?.base ?? null, linux: process.platform === 'linux' };
    },
    /** What is done and what is next, for somebody who has just begun. */
    setup: () => o.setup.state(),
    /** What an agent wrote about a problem with TensorSquare, whole, as it would stand on GitHub. For the owner alone: what was taken out says what is private. */
    report: () => ({ draft: report.read(), erased: erased() }),
    // Word for word what an agent of the owner reads when it starts in this project.
    told: (q, _, by) => ({ text: firstWords(d.bank.brief(theirs(str(q.get('project'), 'Project', 120), by)!, undefined, FIRST_WORDS), true) }),
    // What agents and bots wrote into the memory by themselves. Other agents find it, so the owner should be able to read it in one place.
    notes: () => ({ notes: d.db.all(`SELECT id, project, author, role, at, text FROM bank_evidence WHERE source IN ('note','bot') AND role != 'owner' ORDER BY at DESC LIMIT 60`).map((r) => ({ ...r, text: String(r.text).slice(0, 600) })) }),
    // For the notice on a phone, and for the switch that turns it on.
    waiting: () => o.push.waiting(),
    pushkey: (_, session) => ({ key: o.push.key(), on: o.push.devices().some((x) => x.id === session.slice(0, 12)) }),
    // How much of that there is, for the form that starts a task.
    knows: (q, _, by) => { theirs(q.get('project'), by); const n = d.db.all(`SELECT kind, COUNT(*) n FROM bank_facts WHERE project IN (?, 'everywhere') AND status = 'current' AND level = 'settled' GROUP BY kind`, str(q.get('project'), 'Project', 120)); return { rules: n.find((x) => x.kind === 'rule')?.n ?? 0, decisions: n.filter((x) => x.kind === 'decision' || x.kind === 'promise').reduce((a, x) => a + x.n, 0) }; },
    asks: (q, _, by) => (mineOnly(q.get('fact'), by), d.bank.asksOf(str(q.get('fact'), 'Fact', 80))),
    search: (q, _, by) => d.bank.search(str(q.get('q'), 'Search', 300), { projects: every(by), limit: 12 }),
    find: (q, _, by) => find(str(q.get('q'), 'Search', 200), by),
    // What the owner's agents may do here, what waits for a word of the owner's, and what they did.
    rights: () => agents.view(),
    how: (q) => { const r = guides.find(str(q.get('q'), 'The question', 400), 1, 4); return { guide: r.guides[0] ?? null, doing: r.doing }; },
  };
  /** Several parts in one answer. `was` in a part's words is the mark of what the page has already: the same again is only said, not sent. One part that fails does not take the others with it. */
  const several = (asked: Iterable<[string, string]>, session: string): string => {
    const out: string[] = [];
    for (const [t, words] of asked) if (Object.hasOwn(OPENING, t)) {
      const q = new URLSearchParams(words), was = q.get('was');
      let part: string;
      try {
        const text = JSON.stringify(reads[t]!(q, session, null)), mark = sha(text).slice(0, 12);
        part = was === mark ? '{"same":true}' : `{"mark":"${mark}","data":${text}}`;
      } catch (e) {
        if (!(e instanceof UserError)) console.error(`${t}: ${(e as Error).stack ?? e}`);
        part = JSON.stringify({ error: e instanceof UserError ? e.message : 'Something went wrong here. It is in the log.' });
      }
      out.push(`"${t}":${part}`);
    }
    return `{${out.join(',')}}`;
  };
  const target = (evidence: unknown, fact: unknown) => (evidence ? { evidenceId: str(evidence, 'Words', 80) } : { factId: str(fact, 'Fact', 80) });
  /** What the owner marked "only me" is not there for an agent, and an agent hears no more than that. */
  const every = (by: By | null = null) => d.bank.projects().map((p) => p.key).filter((k) => !by || k !== ONLY_ME);
  // Without the space somebody left around it, which the bank does not mind either.
  const theirs = (project: string | null, by: By | null) => {
    const key = project?.trim() ?? null;
    if (by && key === ONLY_ME) throw new UserError('There is no such project here.', 404);
    return key;
  };
  const mineOnly = (id: string | null, by: By | null) => {
    const x = id?.trim();
    if (by && x && d.db.get('SELECT project FROM bank_facts WHERE id = ? UNION SELECT project FROM bank_evidence WHERE id = ?', x, x)?.project === ONLY_ME) throw new UserError('Nothing with that id here.', 404);
  };
  const lastBackup = () => {
    return listBackups(path.dirname(d.db.file))[0]?.at ?? null;
  };
  /** Written beside the database too, so an older backup restored later forgets the same things and keeps the same doors shut. */
  const never = (marks?: string[]) => keepGone(d.db, marks);
  /** Ctrl K: one box over everything. */
  const find = (q: string, by: By | null = null) => {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    return {
      // Only when it is asked like a question. Names of things are found below.
      how: /^(?:how|where|can i|what is the way)\b.{4,}|.{6,}\?$/i.test(q) ? guides.find(q, 1, 1).guides[0]?.title ?? null : null,
      tasks: d.db.all(`SELECT machine, thread_id, title, status, link FROM tasks WHERE helper = 0 AND title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 5`, like),
      pieces: d.db.all(`SELECT id, title, kind, status FROM pieces WHERE status != 'making' AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT 25`, like, like).filter((p) => !d.share.early(p.id)).slice(0, 5),
      heard: d.db.all(`SELECT id, handle, kind, url, at, text FROM heard WHERE text LIKE ? ESCAPE '\\' OR handle LIKE ? ESCAPE '\\' ORDER BY at DESC LIMIT 4`, like, like),
      ideas: d.db.all(`SELECT id, title, state FROM ideas WHERE title LIKE ? ESCAPE '\\' OR what LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 4`, like, like),
      github: d.db.all(`SELECT repo, n, kind, title, state FROM gh_items WHERE title LIKE ? ESCAPE '\\' ORDER BY state = 'closed', updated_at DESC LIMIT 4`, like),
      tests: d.db.all(`SELECT id, title, state FROM model_tests WHERE title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 3`, like, like),
      episodes: d.db.all(`SELECT id, n, title, status FROM episodes WHERE status != 'none' AND status != 'making' AND (title LIKE ? ESCAPE '\\' OR beats LIKE ? ESCAPE '\\') ORDER BY n DESC LIMIT 3`, like, like),
      memory: d.bank.search(q, { projects: every(by), limit: 5 }).map((h) => ({ id: h.id, type: h.type, text: h.text.slice(0, 160), project: h.project, outdated: !!h.outdated, level: h.level })),
    };
  };

  // ---- what the owner does. Every one is a press in the app. ----
  const S = (b: Body, k = 'id') => str(b[k], k, 200);
  /** The demo has a pretend T3 Code. A real one would run real, paid work from a tour. */
  const real = (): undefined => {
    if (o.demo) throw new UserError('This is the demo, with a pretend T3 Code. Install TensorSquare to connect yours.', 409);
  };
  const away = (): undefined => {
    if (o.demo) throw new UserError('This is the demo, with example repositories. It asks GitHub nothing, and it has no website.', 409);
  };
  // `by`: an agent of the owner does it, at the owner's word or because it may (src/agents.ts). Whatever is written down then is that agent's, never the owner's.
  const acts: Record<string, (b: Body, req: IncomingMessage | null, by: By | null) => unknown | Promise<unknown>> = {
    'question/answer': (b, _, by) => d.hub.answer(S(b), b.answers, null, !by && b.holds === true, by?.name ?? null),
    'question/undo': (b) => ({ undone: d.hub.undoAnswer(S(b)) }),
    'question/later': (b) => d.hub.later(S(b), Date.now() + num(b.hours, 'Hours', 1, 168) * 3_600_000),
    'task/start': async (b, _, by) => {
      // One that an agent starts asks as much as possible, unless the owner said otherwise.
      const mode = b.mode ? oneOf(b.mode, 'How freely', FREE) : by ? 'approval-required' : undefined, r = await d.hub.startTask({ mode, machine: S(b, 'machine'), t3Project: str(b.t3Project, 'Project', 200, { optional: true }) || null, title: str(b.message, 'What to do', 20_000, { multiline: true }).split('\n')[0]!.slice(0, 90), message: str(b.message, 'What to do', 20_000, { multiline: true }), own: by ? '' : str(b.message, 'What to do', 20_000, { multiline: true }), agent: str(b.agent, 'Agent', 80, { optional: true }) || undefined, model: str(b.model, 'Model', 120, { optional: true }) || undefined, worktree: b.worktree === true });
      if (mode && !by) d.settings.set({ startMode: mode }); // the next task starts the same way
      return r;
    },
    // In a task every message looks like the owner's. So one from an agent says whose it is, unless the owner said yes to these very words.
    'task/say': (b, _, by) => ((text) => d.hub.say(S(b, 'machine'), S(b, 'thread'), by && !by.word ? `[From ${byWhom(via(by))}, another agent of the owner. The owner did not type this.]\n\n${text}` : text, !by))(str(b.text, 'Your message', 20_000, { multiline: true })),
    'task/stop': (b) => d.hub.stopTask(S(b, 'machine'), S(b, 'thread')),
    'wish/add': (b, _, by) => d.leftovers.wish(b.text, by),
    'wish/drop': (b) => d.leftovers.drop(S(b)),
    'plan/type': (b, _, by) => d.leftovers.type(b, by ? `Said by ${by.name}` : undefined),
    't3/connect': (b, req) => {
      real();
      // The owner's browser has to open T3 Code to approve this. From another device, "this machine" would be the wrong one.
      const here = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/;
      if (here.test(str(b.address, 'Address', 300)) && !here.test(seat(req))) throw new UserError('That address only opens on the machine itself, and you are on another one. Use the https:// address you open T3 Code with.');
      return d.hub.connect(b.address, `${seat(req)}/connect/t3`);
    },
    't3/finish': async (b) => { real(); const r = await d.hub.finish(str(b.state, 'State', 300), str(b.code, 'Code', 2000)); o.setup.connected(); bus.emit('make'); return r; },
    // It goes to the address the owner's browser uses, because that is the one that works from where they sit.
    // Who came in by an agent's line never may more than that agent.
    'connections/line': (b, req, by) => real() ?? oneLine.make({ name: str(b.name, 'Name', 80), allow: b.allow === true, address: o.publicOrigin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(seat(req)) ? o.publicOrigin : seat(req), ...(by ? { maker: by.connection } : {}) }),
    'look/here': () => void (o.looked.at = Date.now()),
    'push/on': (b, req) => { real(); const s = sessionOf(d.db, cookie(req!))!; o.push.on(s.hash.slice(0, 12), str(s.name ?? 'This device', 'Name', 120), b.endpoint); },
    'push/off': (_, req) => o.push.off(sessionOf(d.db, cookie(req!))!.hash.slice(0, 12)),
    'trouble/hide': (b) => d.marks.set(`trouble:${S(b)}`, String(Date.now())),
    't3/memory': async (b) => real() ?? (b.on === false ? { out: await memory.off(S(b, 'machine')) } : memory.on(S(b, 'machine'))),
    // `file` names this very backup, so that the download is that one and no other.
    'copy/make': async () => { const dir = path.dirname(d.db.file), b = await runBackup(d.db, dir, keyPath(dir)); return { at: b.at, file: path.basename(b.file) }; },
    // Handing it out proves nothing. `seen` names the key, and comes back when the owner says that it is put away. `file`: they say that this copy lies where they saved it. It counts only when all of it was sent.
    'copy/key': (b) => {
      const dir = path.dirname(d.db.file);
      if (b.seen === undefined && b.file === undefined) return { key: showKey(dir), seen: keyMark(dir) };
      if (b.file === undefined) {
        if (str(b.seen, 'Which key', 40) !== keyMark(dir)) throw new UserError('That is not the key that lies here now. Copy it once more.', 409);
        d.marks.set('keykept', b.seen);
      } else {
        const c = copyOf(dir, str(b.file, 'Which copy', 80));
        if (!went.has(path.basename(c.file))) throw new UserError('Not all of that copy has left your Square. Wait until your browser says that it is saved, or save it once more.', 409);
        d.marks.set('copied', String(c.at));
      }
      for (const t of ['settings', 'make'] as Topic[]) bus.emit(t, true);
      return { ok: true };
    },
    // Sent by nobody but the owner. An agent hears where it waits, and what is known about its own words.
    'report/make': async (b, _, by) => (by ? report.told(await report.write(b, { connection: by.connection, thread: by.thread ?? null }), home()) : report.write(b, null)),
    'report/drop': (b) => report.drop(S(b)),
    'setup/skip': (b) => { o.setup.skip(b.step); bus.emit('make'); },
    'setup/again': () => { o.setup.again(); bus.emit('make'); },
    // Its key goes first: once T3 Code is disconnected, nobody could take TensorBank out of it from here.
    't3/disconnect': async (b) => { if (!o.demo && memory.state().some((x) => x.machine === b.id && x.on)) await memory.off(S(b)).catch(() => null); d.hub.disconnect(S(b)); },
    // What the owner types is material. What an agent says it should be about is a direction, and proves nothing.
    'share/make': async (b, _, by) => ({ id: await d.share.make(oneOf(b.kind, 'Kind', KINDS), { ...(by ? { angle: b.about } : { about: b.about }), count: b.count === undefined ? 1 : num(b.count, 'How many', 1, 3) }) }),
    // `rev` is the version the owner was looking at. A press on an older one is refused, never applied to words they have not seen.
    'share/retry': async (b) => ({ id: await d.share.retry(S(b)) }),
    'share/edit': (b) => d.share.edit(S(b), b.patch ?? {}, b.rev),
    'share/vouch': (b) => d.share.vouch(S(b), b.rev),
    // `change` is what the owner typed, or the number of a suggestion they chose.
    'share/revise': (b, _, by) => d.share.revise(S(b), b.change, b.rev, by),
    'share/keepvoice': (b) => d.share.keepVoice(S(b), b.rev, b.takes),
    'share/pick': (b) => d.share.pick(S(b), b.rev, b.takes),
    'share/open': (b) => d.share.openToBots(S(b), b.on, b.rev),
    'share/posted': (b) => d.share.posted(S(b), b.url, b.rev, b.takes),
    'share/link': (b) => d.share.link(S(b), b.url),
    'share/bin': (b) => d.share.bin(S(b), b.rev, b.takes),
    'share/guess': (b, _, by) => {
      d.share.seen(S(b), b.rev);
      return d.learn.guess(`piece:${S(b)}`, by?.actor ?? OWNER, b.views, str(b.because, 'Why', 400, { optional: true }));
    },
    'share/number': (b, _, by) => d.learn.measure({ piece: S(b), name: b.name, value: b.value, source: by?.name ?? 'You' }),
    'hear/add': (b, _, by) => d.hear.add(b, by?.name ?? 'You'),
    'hear/task': (b, _, by) => d.hear.makeTask(S(b), { machine: b.machine, t3Project: b.t3Project, note: b.note, by: by?.name }),
    'hear/shipped': (b) => d.hear.shipped(S(b), b.what),
    'hear/reply': (b) => d.hear.draftReply(S(b)),
    'hear/done': (b) => d.hear.done(S(b)),
    'hear/old': () => d.hear.close(d.hear.old()),
    'hear/back': (b) => d.hear.back(b.were),
    'stranger/visit': async () => ({ id: await d.stranger.visit() }),
    'stranger/fix': (b, _, by) => d.stranger.fix(S(b), b.i, { machine: b.machine, t3Project: b.t3Project, note: b.note, by: by?.name }),
    'learn/call': (b, _, by) => d.learn.create({ what: b.what, unit: b.unit, closesAt: b.closesAt, family: b.family, mine: b.mine, because: b.because, shown: b.shown, market: b.market }, by?.actor),
    'learn/ask': (b) => d.learn.askModels(S(b)),
    'learn/show': (b) => d.learn.show(S(b), { shown: b.shown, market: b.market }),
    'learn/site': (b) => d.learn.toSite(b.seen),
    'learn/guess': (b, _, by) => d.learn.guess(S(b), by?.actor ?? OWNER, b.value, str(b.because, 'Why', 400, { optional: true })),
    'learn/close': (b) => d.learn.close(S(b), b.result),
    'learn/drop': (b) => d.learn.letGo(S(b)),
    'learn/account': (b, _, by) => d.learn.measure({ name: b.name, value: b.value, source: by?.name ?? 'You' }),
    'ripple/tell': (b) => d.learn.tellTasks(S(b)),
    'ripple/done': (b) => d.learn.settleRipple(S(b)),
    'five/answer': (b) => d.five.answer(S(b), { text: b.text, audio: b.audio ? d.files.open(str(b.audio, 'Recording', 80)).row : null, tell: b.tell !== false, lesson: b.lesson, draft: b.draft === true }),
    'five/skip': (b) => d.five.skip(S(b)),
    'five/unrecord': (b) => d.five.unrecord(S(b)),
    'five/words': async (b) => ({ text: await transcribe(str(b.audio, 'Recording', 80)) }),
    'night/make': async () => ({ id: await d.night.make() }),
    'night/blank': () => ({ id: d.night.blank() }),
    'night/edit': (b) => d.night.edit(S(b), b.patch ?? {}, b.rev),
    'night/vouch': (b) => d.night.vouch(S(b), b.rev),
    'night/keepvoice': (b) => d.night.keepVoice(S(b), b.rev, b.takes),
    'night/approve': (b) => d.night.approve(S(b), b.rev),
    'night/reopen': (b) => d.night.reopen(S(b), b.rev, b.takes),
    'night/posted': (b) => d.night.posted(S(b), b.url, b.rev, b.takes),
    'night/votes': (b, _, by) => d.night.votes(S(b), b, by?.name ?? 'You'),
    'night/close': async (b) => {
      // The newest count from the website, if it says one. What people chose on X is typed or comes from the bot.
      if (d.night.get(S(b)).site?.onSite != null) await d.site.collect().catch(() => undefined);
      return d.night.closeVote(S(b), b.pick);
    },
    'night/start': (b) => d.night.startWinner(S(b), { machine: b.machine, t3Project: b.t3Project }),
    'night/site': (b) => d.night.toSite(S(b), b.rev),
    'night/tellsite': (b) => away() ?? d.night.tellSite(S(b)),
    'night/bin': (b) => d.night.bin(S(b), b.rev, b.takes),
    'loop/aim': (b) => d.loop.saveAim(b),
    'loop/active': (b) => d.loop.activeAim(S(b), b.on),
    'loop/open': (b) => d.loop.openAim(S(b), b.on),
    'loop/dropaim': (b) => ({ back: d.loop.dropAim(S(b)) }),
    'loop/unmove': (b) => d.loop.unmove(b.id),
    'loop/bring': (b, _, by) => d.loop.paste(b.text, b.aim, b.one === true, by?.name),
    'loop/fill': (b, _, by) => d.loop.fill(S(b), b.text, by?.name),
    'loop/remember': (b, _, by) => d.loop.remember(S(b), b.n, undefined, by),
    'loop/skip': (b, _, by) => d.loop.skip(S(b), b.n, b.on, by),
    'loop/queue': (b, _, by) => d.loop.approve(S(b), by),
    'loop/unqueue': (b) => d.loop.unqueue(S(b)),
    'loop/order': (b) => d.loop.order(S(b), b.up),
    'loop/now': (b) => d.loop.testNow(str(b.queue, 'Which ones you saw', 80)),
    'loop/again': (b, _, by) => d.loop.again(S(b), { machine: b.machine, t3Project: b.t3Project, by }),
    'loop/place': (b, _, by) => d.loop.place(b, by),
    'loop/sort': async () => ({ id: await d.loop.sort() }),
    'loop/dropfind': (b) => d.loop.dropFind(S(b)),
    'loop/look': async (b) => ({ id: await d.loop.look(str(b.aim, 'Goal', 80, { optional: true }) || null) }),
    'loop/try': (b, _, by) => d.loop.try(S(b), { machine: b.machine, t3Project: b.t3Project, about: b.about, by }),
    'loop/keep': (b, _, by) => d.loop.keep(S(b), { note: b.note, by }),
    'loop/later': (b, _, by) => d.loop.later(S(b), by),
    'loop/no': (b, _, by) => d.loop.no(S(b), b.why, by),
    'loop/back': (b) => d.loop.back(S(b)),
    'loop/shipped': (b) => d.loop.shipped(S(b)),
    'loop/stop': (b, _, by) => d.loop.stop(S(b), b.why, by),
    'loop/link': (b, _, by) => d.loop.link(S(b), b.pr, by),
    'loop/tell': async (b) => ({ id: await d.loop.tell(S(b)) }),
    'loop/picture': (b) => ({ id: d.loop.picture(S(b)) }),
    'loop/quiet': (b) => d.loop.quiet(S(b)),
    'loop/end': (b, _, by) => d.loop.end(S(b), b.worth, by),
    'loop/public': (b) => d.loop.public(S(b), b.on),
    'loop/heard': async (b, _, by) => {
      const h = d.hear.get(S(b));
      if (h.status !== 'new') throw new UserError('That is being dealt with already.', 409);
      return d.loop.ask({ title: h.topic || h.text, text: h.text, ref: `heard:${h.id}`, url: h.url, who: h.handle, checked: 'found in their message', repo: d.loop.repoOf(b.machine, b.t3Project) }, { machine: b.machine, t3Project: b.t3Project, by });
    },
    'loop/issue': async (b, _, by) => {
      const x = d.github.item(b.repo, b.n);
      if (x.kind !== 'issue' || x.state !== 'open') throw new UserError('That is not an open issue.', 409);
      return d.loop.ask({ title: x.title, text: o.demo ? '' : await d.github.text(x.repo, x.n).catch(() => ''), ref: `issue:${x.repo}#${x.n}`, url: `https://github.com/${x.repo}/issues/${x.n}`, who: x.who, checked: 'found in the issue', repo: x.repo }, { machine: b.machine, t3Project: b.t3Project, by });
    },
    'github/add': (b) => away() ?? d.github.add(b.repo),
    'github/remove': (b) => d.github.remove(b.id),
    'github/read': (b) => away() ?? d.github.look(S(b)),
    'github/seen': (b) => d.github.seen(b.id),
    'github/lane': (b) => d.github.lane(b.repo, b.n, b.lane),
    'github/key': (b) => away() ?? d.github.setKey(b.key),
    // The website. The Square writes there. For a bot no tool leads here. An agent of the owner needs the owner's word for everything that leaves this machine or is public (src/catalog.ts).
    'site/connect': (b) => away() ?? d.site.connect(b),
    'site/disconnect': () => d.site.disconnect(),
    'site/mailkey': () => away() ?? d.site.mailKey(),
    /** Asks the site now: does it speak, and what did people write? */
    'site/collect': async () => away() ?? (await d.site.look(), d.site.collect()),
    'site/page': (b) => d.site.page(b),
    'site/edit': (b) => d.site.edit(S(b), b, b.rev),
    'site/send': (b) => away() ?? d.site.send(S(b), b.rev),
    'site/publish': (b) => away() ?? d.site.publish(S(b), b.rev),
    'site/back': (b) => away() ?? d.site.back(S(b), b.rev),
    'site/drop': (b) => d.site.drop(S(b), b.rev),
    // Model tests. No tool for bots leads here. An agent of the owner needs the owner's word for every step on the website.
    'tests/make': (b) => d.tests.make(b),
    'tests/edit': (b) => d.tests.edit(S(b), b, b.rev),
    'tests/start': (b) => d.tests.start(S(b), b.rev),
    'tests/resume': (b) => d.tests.resume(S(b), b.rev),
    'tests/end': (b) => d.tests.end(S(b), b.letter, b.rev),
    'tests/again': (b) => d.tests.again(S(b), b.rev),
    'tests/write': (b) => d.tests.write(S(b), b.rev),
    'tests/vouch': (b) => d.tests.vouch(S(b), b.rev),
    'tests/show': (b) => d.tests.show(S(b), b, b.rev),
    'tests/loop': (b) => d.tests.loop(S(b), b, b.rev),
    'tests/unshow': (b) => d.tests.unshow(S(b), b.n, b.rev),
    'tests/site': (b) => d.tests.toSite(S(b), b.rev),
    'tests/reveal': (b) => away() ?? d.tests.reveal(S(b), b.rev),
    'tests/close': (b) => away() ?? d.tests.close(S(b), b.rev),
    'tests/bin': (b) => d.tests.bin(S(b), b.rev),
    // Feedback for an app somebody else makes. It reads from GitHub when the owner presses, and writes nothing there. No tool for bots leads here.
    'packs/make': (b) => d.packs.make(b),
    'packs/edit': (b) => d.packs.edit(S(b), b, b.rev),
    'packs/add': (b) => d.packs.add(S(b), b, b.rev),
    'packs/idea': (b) => d.packs.idea(S(b), b.idea, b, b.rev),
    'packs/drop': (b) => d.packs.drop(S(b), b.idea, b.rev),
    'packs/look': (b) => away() ?? d.packs.look(S(b), b.idea, b.words, b.rev),
    'packs/none': (b) => d.packs.none(S(b), b.idea, b.on, b.rev),
    'packs/out': (b) => d.packs.out(S(b), b.url, b.rev),
    'packs/came': (b) => d.packs.came(S(b), b.idea, b, b.rev),
    'packs/bin': (b) => d.packs.bin(S(b), b.rev),
    'blocks/add': (b) => d.blocks.add({ handle: b.handle, platform: b.platform, why: b.why, consent: b.consent, heard: b.heard }),
    'blocks/remove': (b) => {
      const n = num(b.n, 'Block', 1, 400), who = d.db.get('SELECT handle FROM blocks WHERE n = ?', n)?.handle;
      never([d.blocks.remove(n, str(b.id, 'Whose block', 60))]);
      if (who) unnamed(d.db, String(who));
      agents.forget();
      report.forget();
    },
    'bank/ask': (b, _, by) => d.bank.ask(str(b.q, 'Your question', 600), { projects: b.project ? [theirs(str(b.project, 'Project', 120), by)!] : every(by), asOf: b.asOf === undefined || b.asOf === null ? undefined : num(b.asOf, 'Date', 0, Date.now() + 3650 * 86_400_000) }),
    // value, exception and due: left out keeps, null or '' clears. The bank checks each.
    'bank/settle': (b, _, by) => d.bank.settle({ through: by?.name, project: b.project, kind: b.kind ?? (by ? 'decision' : undefined), subject: b.subject, statement: b.statement, value: b.value, exception: b.exception, because: b.because, due: b.due, replaces: b.replaces || undefined, standing: b.standing, evidenceId: b.evidenceId || undefined, quote: b.quote || undefined, asks: b.asks, asksRev: b.asksRev }),
    // The owner's own pick for a question that had no answer.
    'bank/learn': (b) => d.bank.learn(str(b.q, 'Your question', 600), S(b), b.head === undefined ? undefined : str(b.head, 'Which version', 80)),
    'bank/unmiss': (b) => d.bank.gaps.letGo((Array.isArray(b.ids) ? b.ids : [b.id]).slice(0, 50).map((x: unknown) => str(x, 'id', 80))),
    'bank/retire': (b, _, by) => d.bank.retire(S(b), str(b.why, 'Why', 300), by?.name),
    'bank/undo': (b) => {
      d.bank.undo(S(b));
      d.loop.tidy();
    },
    'bank/forget': (b) => {
      const what = target(b.evidence, b.fact);
      // The owner said yes to a list. If something was made since, they see the new list first.
      if (along(d.db, d.bank, what, false).seen !== b.seen) throw new UserError('Something changed since you looked. Look at the list again.', 409);
      const r = d.bank.forget(what, { clean: false });
      // The copy a restore kept aside still holds the words.
      fs.rmSync(path.join(path.dirname(d.db.file), 'before-restore'), { recursive: true, force: true });
      scrub(d.db, d.files, d.bank);
      agents.forget();
      report.forget();
      never();
      for (const t of ['share', 'five', 'night', 'make', 'hear', 'learn', 'loop', 'site', 'tests', 'packs'] as Topic[]) bus.emit(t);
      return r;
    },
    'bank/project': (b) => d.bank.updateProject(S(b, 'key'), { name: b.name, shareable: b.shareable, savingPaused: b.savingPaused }),
    'bank/link': (b) => d.bank.link(S(b, 'a'), S(b, 'b'), b.on === true),
    /** Looks for a new version now. */
    'updates/look': () => o.updates.look().then(() => o.updates.view()),
    /** Installs the version that was on the screen. */
    'updates/install': (b) => o.updates.begin(str(b.version, 'Version', 60)),
    /** The owner's no to one version: agents do not mention it any more. */
    'updates/quiet': (b) => { o.mention.set(str(b.version, 'Version', 60), b.on === true); bus.emit('settings'); },
    /** Goes back to an older one that is kept here. `seen`: which list of what goes was read. */
    'updates/back': (b) => o.updates.back(str(b.version, 'Version', 60), str(b.seen, 'What you saw', 40)),
    'settings/set': async (b) => {
      if (b.patch && typeof b.patch === 'object' && Object.hasOwn(b.patch, 'agentRights')) throw new UserError('What your agents may do has its own place: rights/set.');
      const unsaid = d.settings.get('neverSay'), s = d.settings.set(b.patch ?? {});
      await o.doors();
      bus.emit('settings');
      // What may be copied or posted hangs on this list, also on a page that is open already.
      if (d.settings.get('neverSay') !== unsaid) for (const t of ['share', 'packs'] as Topic[]) bus.emit(t);
      return s;
    },
    /** What the owner's agents may do. Only a press on the owner's own screen comes here. */
    // Only what was changed is sent, one thing or a few, and it is put into what stands here now. So two quick choices, or two devices, never undo each other. Nothing (null) takes an exception away. The whole Square at once begins anew.
    'rights/set': (b) => {
      const p = b.patch, r = d.settings.get('agentRights') as unknown as Body, some = (x: unknown): x is Body => !!x && typeof x === 'object' && !Array.isArray(x);
      if (!some(p) || Object.keys(p).some((k) => !['all', 'areas', 'acts', 'conns', 'word'].includes(k))) throw new UserError('Say what should change.');
      const next: Body = { ...r, ...(p.all === undefined ? {} : { all: p.all, areas: {} }), ...(p.word === undefined ? {} : { word: p.word }) };
      for (const k of ['areas', 'acts', 'conns']) if (p[k] !== undefined) {
        if (!some(p[k])) throw new UserError('Say what should change.');
        const all = new Map<string, unknown>(Object.entries(next[k] as Body));
        for (const [x, v] of Object.entries(p[k])) if (v === null) all.delete(x); else all.set(x, v);
        next[k] = Object.fromEntries(all);
      }
      d.settings.set({ agentRights: next });
      bus.emit('settings');
      bus.emit('make', true);
      return agents.view();
    },
    'rights/answer': (b) => agents.answer(S(b), b.yes),
    'rights/undo': (b) => agents.undo(S(b)),
    'connections/add': (b) => {
      const made = connections.create({ name: b.name, kind: b.kind, projects: b.projects });
      bus.emit('settings');
      return made;
    },
    'connections/revoke': (b) => {
      connections.revoke(S(b));
      bus.emit('settings');
    },
    'sessions/end': (b) => {
      const gone = endSession(d.db, S(b));
      o.push.off(S(b).slice(0, 12)); // a browser that is signed out hears nothing more
      never(gone);
      if (gone.length) bus.ended(S(b));
      return { ended: gone.length };
    },
  };
  const transcribe = async (fid: string): Promise<string> => {
    if (!o.transcriber) throw new UserError('No transcriber is set up on this machine. Type it, or use the microphone key on your phone keyboard.', 409);
    const f = d.files.open(fid);
    if (!f.row.mime.startsWith('audio/')) throw new UserError('That is not a recording.', 415);
    const out = await new Promise<string>((ok, no) => execFile(o.transcriber!, [f.path], { timeout: 120_000, maxBuffer: 1_000_000 }, (e, so) => (e ? no(new UserError('The transcriber failed on that recording. Type it instead.', 502)) : ok(so))));
    return str(out, 'The transcript', 6000, { multiline: true });
  };

  /** Where the owner sits. For an agent that acts for them, that is the private address, or this machine. */
  const seat = (req: IncomingMessage | null) => (req ? originOf(req) : home());
  /** The address the app was told, unless it was seen not to lead here just now. */
  const reached = () => (['off', 'taken'].includes(o.setup.known() ?? '') ? null : o.publicOrigin);
  const home = () => reached() ?? `http://127.0.0.1:${(server.address() as { port: number } | null)?.port ?? 0}`;
  const guides = new Guides(o.docs), erased = () => Number(d.db.get('SELECT COUNT(*) n FROM bank_erased')!.n);
  const report: Report = new Report({ db: d.db, bank: d.bank as Bank, settings: d.settings, version: o.version, demo: o.demo,
    install: () => (!o.home ? 'source' : process.env.INVOCATION_ID ? 'service' : 'hand'), beside: () => { const ms = d.hub.machines().filter((m) => !m.via); return ms.length ? [`T3 Code: ${ms.some((m) => m.status === 'ok' && m.signedIn) ? `connected, ${ms.some((m) => m.canAct) ? 'may act' : 'only looks'}` : 'known, and does not answer or wants a new sign-in'}`] : ['T3 Code: not connected']; },
    machines: () => [...d.hub.machines().flatMap((m) => [String(m.label ?? ''), ...(m.base ? [new URL(m.base).hostname] : [])]), ...(o.publicOrigin ? [new URL(o.publicOrigin).hostname] : [])].filter((x) => x && !/^(?:localhost|127\.0\.0\.1)$/.test(x)),
    newer: () => { const r = o.updates.view().ready; return r && !r.failed ? r.version : null; }, guide: (q) => guides.near(q, 'known.md'), changed: () => bus.emit('make') });
  /** A press, by whoever presses, with everything that has to be said along with it. Each of these answers with what the thing is after it, so that an Undo is about exactly that and never about something that came later. */
  const perform = async (name: string, b: Body, req: IncomingMessage | null, by: By | null): Promise<any> => {
    if (VERSIONED.has(name) && (typeof b?.rev !== 'string' || (WITH_TAKES.has(name) && typeof b.takes !== 'string'))) throw new UserError('Say which version this is about.');
    const idea = STAMPED.has(name) || (name === 'loop/place' && b.what === 'idea'), finding = FINDINGS.has(name) || (name === 'loop/place' && b.what === 'finding');
    if ((idea || finding) && typeof b.seen !== 'string') throw new UserError('Say which version of it you saw.');
    if (name === 'loop/aim' && b.id && !Number.isInteger(b.rev)) throw new UserError('Say which version of the goal you changed.');
    if (name === 'loop/place' && b.aim && !Number.isInteger(b.aimRev)) throw new UserError('Say which version of the goal you saw.');
    if (idea) d.loop.seen(b.id, b.seen);
    if (finding) d.loop.seenFinding(b.id, b.n, b.seen);
    const out = (await acts[name]!(b, req, by)) as any;
    return idea || finding ? { ...(out ?? { ok: true }), seen: idea ? d.loop.stampNow(b.id) : d.loop.findingStamp(b.id, b.n) } : out;
  };
  const agents = o.agents.now = new Agents({
    parts: d, connections, guides, address: home, silent: o.silent, fromT3: (c) => memory.fromT3(c), names: { looks: Object.keys(reads), acts: Object.keys(acts) },
    look: (what, q, by) => reads[what]!(q, '', by),
    // What the owner takes back needs no version said along: it was looked at when it was done.
    act: async (name, b, by) => (by ? perform(name, b, null, by) : acts[name]!(b, null, null)),
  });

  // ---- plumbing ----
  const flying = new Map<string, Promise<unknown>>();
  /** Copies of which every byte left this machine. */
  const went = new Set<string>();
  const body = async (req: IncomingMessage, max: number): Promise<Buffer> => {
    const said = Number(req.headers['content-length'] ?? 0);
    if (said > max) throw new UserError('That is too large.', 413);
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      if ((n += c.length) > max) throw new UserError('That is too large.', 413);
      parts.push(c);
    }
    return Buffer.concat(parts);
  };
  const serveFile = (req: IncomingMessage, res: ServerResponse, fid: string, download: boolean) => {
    const { row, path: p } = d.files.open(fid), size = fs.statSync(p).size;
    const head: Record<string, string | number> = { ...SAFE, 'content-type': row.mime, 'cache-control': 'private, max-age=3600', 'accept-ranges': 'bytes', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${String(row.name).replace(/[^\w .-]+/g, '_')}"` };
    const r = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (r && (r[1] || r[2])) {
      const start = r[1] ? Number(r[1]) : Math.max(0, size - Number(r[2])), end = r[1] && r[2] ? Math.min(size - 1, Number(r[2])) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { ...SAFE, 'content-range': `bytes */${size}` });
        return void res.end();
      }
      res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
      return void fs.createReadStream(p, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...head, 'content-length': size });
    if (req.method === 'HEAD') return void res.end();
    fs.createReadStream(p).pipe(res);
  };
  const POLICY = { 'content-security-policy': CSP, 'permissions-policy': 'microphone=(self), camera=(), geolocation=()' };
  /** The name of these very files: another one as soon as one of them changes. They are served under it, so a browser may keep them for good and never has to ask. */
  let known = { at: 0, name: '' };
  const edition = () => {
    if (Date.now() - known.at > 2000) known = { at: Date.now(), name: sha(fs.readdirSync(o.webDir).sort().map((f) => { const s = fs.statSync(path.join(o.webDir, f)); return `${f} ${s.size} ${s.mtimeMs}`; }).join('\n') + o.version).slice(0, 12) };
    return known.name;
  };
  const serveWeb = (res: ServerResponse, name: string, asked: string | null = null) => {
    const ext = name.split('.').pop()!, file = path.join(o.webDir, name);
    if (!/^[\w-]+(\.[\w-]+)*$/.test(name) || !WEB[ext] || !fs.existsSync(file)) throw new UserError('There is nothing at that address.', 404);
    const head = { 'content-type': WEB[ext]!, ...POLICY, 'cache-control': asked !== null && asked === edition() ? 'private, max-age=31536000, immutable' : 'no-cache' };
    if (/^(html|css|js|svg|webmanifest)$/.test(ext)) return send(res, 200, fs.readFileSync(file), head, 6);
    res.writeHead(200, { ...SAFE, ...head });
    fs.createReadStream(file).pipe(res);
  };
  /** The page. For a browser that is signed in, all it shows to begin with stands in it already, so there is nothing to wait for. */
  const servePage = (res: ServerResponse, who: { hash: string } | null) => {
    const at = `/w/${edition()}`, files = fs.readdirSync(o.webDir).filter((f) => f.endsWith('.js'));
    const first = who ? `<script type="application/json" id="first">${`{"me":${JSON.stringify(me(who))},"asked":${JSON.stringify(OPENING)},"parts":${several(Object.entries(OPENING).filter(([t]) => !LATER.has(t as Topic)), who.hash)}}`.replace(/</g, '\\u003c')}</script>\n` : '';
    const page = fs.readFileSync(path.join(o.webDir, 'index.html'), 'utf8').replace(/(href|src)="\/((?:app|icon)\.(?:css|js|svg))"/g, `$1="${at}/$2"`)
      .replace('</head>', () => `<link rel="preload" href="${at}/inter.woff2" as="font" type="font/woff2" crossorigin fetchpriority="low">\n${files.map((f) => `<link rel="modulepreload" href="${at}/${f}">`).join('\n')}\n</head>`).replace('</body>', () => `${first}</body>`);
    send(res, 200, page, { 'content-type': WEB.html!, ...POLICY, 'cache-control': who ? 'no-store' : 'no-cache' }, 5);
  };
  const me = (who: object | null) => (who ? { paired: true, settings: d.settings.all(), demo: o.demo, version: o.version, machines: d.hub.machines().length, at: bus.now() } : { paired: false, demo: o.demo });

  const server = http.createServer((req, res) => void handle(req, res).catch((e) => {
    if (!(e instanceof UserError)) console.error(`${req.method} ${String(req.url).split('?')[0]}: ${(e as Error).stack ?? e}`);
    if (res.headersSent) return void res.destroy();
    json(res, e instanceof UserError ? e.status : 500, { error: e instanceof UserError ? e.message : 'Something went wrong here. It is in the log.' });
  }));
  server.requestTimeout = 180_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = QUIET_MS;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!okHost(req.headers.host)) throw new UserError('This address is not one of mine.', 421);
    const url = new URL(req.url ?? '/', 'http://local'), p = url.pathname, get = req.method === 'GET' || req.method === 'HEAD';
    if (p === '/healthz') {
      d.db.get('SELECT 1 x');
      res.writeHead(200, { ...SAFE, 'content-type': 'text/plain' });
      return void res.end('ok');
    }
    if (p === '/mcp') return o.mcp(req, res);
    if (req.method === 'POST' && p === '/connect/done') {
      // The one line is through, and says on which machine of T3 Code it ran. Its key is the sign-in.
      const who = connections.callerFrom(req), on = String(req.headers['x-tensorbank-machine'] ?? '');
      if (!who || who.kind !== 'agent') throw new UserError('Missing or wrong key.', 401);
      if (on && !o.demo) await memory.byLine(on.slice(0, 200), who.connectionId);
      res.writeHead(204, SAFE);
      return void res.end();
    }
    if (req.method === 'GET' && p.startsWith('/connect/line/')) {
      // No sign-in: the code in the address is the permission. It works once.
      const script = oneLine.take(p.slice(14)) ?? `console.error('\\nThis line was used already, or is older than ten minutes. Make a new one: Settings, Add an agent.\\n'); process.exitCode = 1;`;
      res.writeHead(200, { ...SAFE, 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return void res.end(script);
    }
    if (get && !p.startsWith('/api/') && !p.startsWith('/files/') && p !== '/blocks-page' && p !== '/roadmap-page' && p !== '/tensorbank.mjs' && p !== '/copy' && p !== '/memory.md') {
      if (p === '/' || p === '/connect/t3') return servePage(res, sessionOf(d.db, cookie(req)));
      const kept = /^\/w\/([0-9a-f]{12})\/([^/]+)$/.exec(p);
      return kept ? serveWeb(res, kept[2]!, kept[1]!) : serveWeb(res, p.slice(1));
    }
    if (!get && req.method !== 'POST') throw new UserError('That is not how this address is used.', 405);
    if (!get && !sameSite(req)) throw new UserError('That did not come from this app.', 403);

    if (p === '/api/pair' && !get) {
      const b = JSON.parse((await body(req, 2000)).toString('utf8') || '{}');
      const s = redeem(d.db, b.code, String(b.name ?? 'A browser').replace(/[^\w ,.()/-]/g, '').slice(0, 60));
      // A server mostly runs on UTC, and its owner does not. Until they choose one, the first browser says where they are.
      if (typeof b.zone === 'string' && !d.settings.chosen('timeZone')) try { d.settings.set({ timeZone: b.zone.slice(0, 60) }); } catch { /* not one that is known here */ }
      return json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=${s.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${90 * 86_400}${secure(req) ? '; Secure' : ''}` });
    }
    const who = sessionOf(d.db, cookie(req));
    if (p === '/api/me') return json(res, 200, me(who));
    if (!who) throw new UserError('This browser is not paired yet.', 401);

    if (get) {
      if (p === '/api/events') {
        res.writeHead(200, { ...SAFE, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        res.write(': hello\n\n');
        return bus.add(res, who.hash, String(req.headers['last-event-id'] ?? url.searchParams.get('since') ?? '') || null);
      }
      if (p === '/api/several') return text(res, 200, several(url.searchParams, who.hash));
      if (p.startsWith('/files/')) return serveFile(req, res, p.slice(7), url.searchParams.has('download'));
      if (p === '/memory.md') {
        res.writeHead(200, { ...SAFE, 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="tensorbank-${d.bank.dayOf(Date.now())}.md"`, 'cache-control': 'no-store' });
        return void res.end(asText(d.bank as Bank));
      }
      if (p === '/copy') {
        const name = url.searchParams.get('file'), all = await sendCopy(res, path.dirname(d.db.file), SAFE, name);
        return void (all && name && went.add(name));
      }
      if (p === '/tensorbank.mjs') {
        res.writeHead(200, { ...SAFE, 'content-type': 'text/javascript; charset=utf-8', 'content-disposition': 'attachment; filename="tensorbank.mjs"' });
        return void fs.createReadStream(o.connector).pipe(res);
      }
      if (p === '/blocks-page' || p === '/roadmap-page') {
        const road = p === '/roadmap-page', body = road ? d.github.page(url.searchParams.get('repo') || null) : d.blocks.page();
        res.writeHead(200, { ...SAFE, 'content-type': WEB.html!, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", ...(url.searchParams.has('download') ? { 'content-disposition': `attachment; filename="${road ? 'roadmap' : 'square'}.html"` } : {}) });
        return void res.end(body);
      }
      const r = p.startsWith('/api/') && Object.hasOwn(reads, p.slice(5)) ? reads[p.slice(5)] : null;
      if (!r) throw new UserError('There is nothing at that address.', 404);
      return json(res, 200, await r(url.searchParams, who.hash, null));
    }
    if (p === '/api/logout') {
      never(endSession(d.db, who.hash.slice(0, 12)));
      bus.ended(who.hash.slice(0, 12));
      return json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }
    if (p === '/api/upload') {
      const mime = String(req.headers['content-type'] ?? ''), role = oneOf(url.searchParams.get('role'), 'Role', ['voice', 'video', 'picture', 'scene'] as const), owner = str(url.searchParams.get('for'), 'For', 80), rev = url.searchParams.get('rev') ?? undefined, takes = url.searchParams.get('takes') ?? undefined, keep = url.searchParams.get('keep') === '1', max = maxBytes(mime);
      if (!max) throw new UserError('That kind of file is not used here.', 415);
      // Look before the bytes arrive, so a wrong target costs nothing.
      const [kind] = owner.split('_');
      if ((kind === 'test') !== (role === 'picture') || (kind === 'pack') !== (role === 'scene')) throw new UserError('That kind of file does not belong there.', 415);
      o.use.now();
      if (role === 'scene') {
        d.packs.get(owner);
        return json(res, 200, d.packs.picture(owner, { idea: url.searchParams.get('idea'), beat: url.searchParams.get('beat'), side: url.searchParams.get('side'), rev: Number(rev) }, mime.split(';')[0]!.trim().toLowerCase(), await body(req, Math.min(max, 12_000_000))));
      }
      if (role === 'picture') {
        d.tests.get(owner);
        return json(res, 200, d.tests.picture(owner, { on: url.searchParams.get('on'), alt: url.searchParams.get('alt'), rev: Number(rev) }, mime.split(';')[0]!.trim().toLowerCase(), await body(req, Math.min(max, 8_000_000))));
      }
      if (kind === 'ep') d.night.get(owner);
      else if (kind === 'five') {
        if (role !== 'voice' || !d.db.get(`SELECT 1 x FROM five WHERE id = ? AND state = 'open'`, owner)) throw new UserError('That question is not open any more.', 404);
      } else d.share.get(owner);
      const f = d.files.save(owner, `${role}-${new Date().toISOString().slice(0, 10)}.${mime.includes('mp4') ? 'mp4' : 'webm'}`, mime, await body(req, max));
      try {
        return json(res, 200, kind === 'ep' ? d.night.attach(owner, role, f, rev, takes, keep) : kind === 'five' ? d.five.took(owner, f) : d.share.attach(owner, role, f, rev, takes, keep));
      } catch (e) {
        d.files.drop(f.id); // refused, so nothing points at it
        throw e;
      }
    }
    if (!p.startsWith('/api/') || !Object.hasOwn(acts, p.slice(5))) throw new UserError('There is nothing at that address.', 404);
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new UserError('Send JSON.', 415);
    let b: Body;
    const raw = (await body(req, p === '/api/site/page' || p === '/api/tests/loop' ? 8_000_000 : 1_000_000)).toString('utf8'); // a page may bring its picture, and a test a short film
    try {
      b = JSON.parse(raw);
    } catch {
      throw new UserError('That was not readable.');
    }
    if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new UserError('That was not readable.');
    // The same press twice, while the first is still under way, is one press.
    const press = `${p}\n${raw}`, doing = flying.get(press) ?? (NO_USE.has(p.slice(5)) ? perform(p.slice(5), b, req, null) : o.use(() => perform(p.slice(5), b, req, null))).finally(() => flying.delete(press));
    flying.set(press, doing);
    const out = JSON.stringify((await doing) ?? { ok: true }), page = req.headers['x-page'];
    if (typeof page !== 'string') return text(res, 200, out);
    // The page said what it shows and up to where it knows. What came of the press, and of anything else since then, goes back with the answer, so it stands there one trip earlier.
    const shows = new URLSearchParams(page), now = bus.now(), all = bus.changed(shows.get('known'));
    text(res, 200, `{"$page":{"at":"${now}","rest":${JSON.stringify(all.filter((t) => !shows.has(t)))},"parts":${several([...shows].filter(([t]) => all.includes(t as Topic)), who.hash)}},"out":${out}}`);
  }
  return server;
}
