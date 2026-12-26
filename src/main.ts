// Starts everything: one process, one database file.
import fs from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import { flushCompileCache } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Db } from './core/db.ts';
import type { Area } from './catalog.ts';
import type { Caller } from './core/types.ts';
import type { T3Memory } from './t3memory.ts';
import { Push } from './push.ts';
import { createPairingCode, listSessions } from './pairing.ts';
import { Bank, bankMigrations, FIRST_WORDS } from './bank/bank.ts';
import { http } from './core/http.ts';
import { Connections, connectionMigrations } from './connections.ts';
import { bankTools, createMcpHandler } from './mcp.ts';
import { squareMigrations } from './square/schema.ts';
import type { Parts } from './square/parts.ts';
import { levelOf, Marks, SettingsStore } from './settings.ts';
import { Secrets } from './secrets.ts';
import { T3Hub } from './t3.ts';
import { Files } from './square/files.ts';
import { Learn } from './square/learn.ts';
import { Share } from './square/share.ts';
import { Hear } from './square/hear.ts';
import { Night } from './square/night.ts';
import { Five } from './square/five.ts';
import { Blocks } from './square/blocks.ts';
import { Leftovers } from './square/leftovers.ts';
import { Stranger } from './square/stranger.ts';
import { Loop } from './square/loop.ts';
import { GitHub } from './square/github.ts';
import { Site } from './square/site.ts';
import { Tests } from './square/tests.ts';
import { Packs } from './square/packs.ts';
import { repair } from './square/repair.ts';
import { scrub } from './square/scrub.ts';
import { squareTools } from './tools.ts';
import { type Agents, agentTools, withRights } from './agents.ts';
import { startControl } from './control.ts';
import { clearAbandoned, dataFolderProblem, installationId, keepGone, restoreJournal } from './backup.ts';
import { Nightly } from './nightly.ts';
import { createApp, QUIET_MS, ScreenBus } from './app.ts';
import { Mention } from './mention.ts';
import { Updates, type How } from './updates.ts';
import { noteUse, type Use } from './use.ts';
import { Setup } from './setup.ts';
import type { WayBack } from './ways.ts';

export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const migrations = [...bankMigrations, ...connectionMigrations, ...squareMigrations];

/** Asks bin/cli.ts, in a process of its own, what going back to that release would mean for this data. */
async function waysIn(dataDir: string, home: string, release: string): Promise<WayBack> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'bin', 'cli.ts'), 'ways', release, '--json'], { env: { ...process.env, TS_HOME: home, TS_DATA: dataDir }, timeout: 60_000, windowsHide: true });
  return JSON.parse(stdout) as WayBack;
}

/** TensorSquare's own folder, when this copy is one the installer put there. A copy run from its source has none, and does not update itself. */
export function installedIn(home: string | undefined): string | null {
  try {
    return home && path.dirname(fs.realpathSync(root)) === path.join(fs.realpathSync(home), 'releases') ? home : null;
  } catch {
    return null;
  }
}

/** All the parts, wired together, with nothing running yet. Used by the server, the demo and the tests. */
export function build(dataDir: string, bus: ScreenBus): Parts & { connections: Connections; secrets: Secrets } {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new Db(path.join(dataDir, 'square.db'), migrations);
  if (process.platform !== 'win32') for (const f of ['square.db', 'square.db-wal', 'square.db-shm']) if (fs.existsSync(path.join(dataDir, f))) fs.chmodSync(path.join(dataDir, f), 0o600);
  const bank = new Bank(db, bus), settings = new SettingsStore(db), secrets = new Secrets(dataDir);
  const p = { db, bus, bank, settings, marks: new Marks(db), files: new Files(db, dataDir), hub: new T3Hub({ db, bus, bank, secrets, settings }), connections: new Connections(db, { projectOfTask: (tid) => db.get(`SELECT project FROM tasks WHERE thread_id = ? AND project NOT LIKE 'unlisted~%'`, tid)?.project ?? null }), secrets } as unknown as Parts & { connections: Connections; secrets: Secrets };
  p.learn = new Learn(p);
  p.share = new Share(p);
  p.hear = new Hear(p);
  p.night = new Night(p);
  p.five = new Five(p);
  p.blocks = new Blocks(p);
  p.leftovers = new Leftovers(p);
  p.stranger = new Stranger(p);
  p.github = new GitHub(p, secrets);
  p.site = new Site(p, secrets);
  p.tests = new Tests(p);
  p.packs = new Packs(p);
  p.loop = new Loop(p);
  repair(db);
  scrub(db, p.files, bank);
  return p;
}

/** The Stranger has never heard of the owner, a model in a test gets the owner's words and nothing else, and one that guesses a day hears nobody. So the memory is shut for these tasks, however it was connected. */
export function mustNotKnow(db: Db, c: Caller): boolean {
  const t = c.task?.threadId;
  // Connected by an address and not as a program, or by the hook of Codex, nobody says which task asks. While a model test runs in that project, nobody there is told anything. The Stranger and the one that guesses work in no project.
  if (!t) return !!db.get(`SELECT 1 x FROM model_tests WHERE state = 'running' AND project = ?`, c.project ?? 'general') || ((c.project ?? 'general') === 'general' && !!db.get(`SELECT 1 x FROM helpers WHERE status = 'running' AND purpose IN ('stranger','guess') AND started_at > ?`, Date.now() - 86_400_000));
  if (db.get(`SELECT 1 x FROM helpers WHERE thread_id = ? AND purpose IN ('stranger','guess')`, t) || db.get('SELECT 1 x FROM model_goes WHERE thread = ?', t)) return true;
  if (db.get('SELECT 1 x FROM tasks WHERE thread_id = ? AND helper = 0', t)) return false;
  // One was asked for a moment ago and T3 Code has not said its name yet. An unknown task may be it, and a rule too few for one task does less harm than a test that is not fair.
  const since = Date.now() - 120_000;
  return !!db.get(`SELECT 1 x FROM helpers WHERE thread_id IS NULL AND status = 'running' AND purpose IN ('stranger','guess') AND started_at > ?`, since) || !!db.get('SELECT 1 x FROM model_goes WHERE thread IS NULL AND at > ?', since);
}
export async function serve(o: { dataDir: string; port: number; botPort: number; publicOrigin?: string | null; demo?: boolean; home?: string | null; claude?: string | null; codex?: string | null; updating?: Partial<ConstructorParameters<typeof Updates>[2]>; prepare?: (p: Parts) => void }): Promise<{ parts: Parts & { connections: Connections }; port: number; agents: Agents; quiet: () => boolean; leave: () => Promise<{ out: string[]; left: string[] }>; ready: () => void; setup: Setup; use: Use; stop: () => Promise<void> }> {
  // Half the old data and half the new is no place to start. The restore finishes itself when it runs again.
  if (fs.existsSync(restoreJournal(o.dataDir))) throw new Error('A restore was cut off before it finished. Run the same "tensorsquare restore" command again, then start TensorSquare.');
  // What a restore or a check left when its process died (an unpacked copy in the clear) goes before anything opens.
  clearAbandoned(o.dataDir);
  const bus = new ScreenBus(), p = build(o.dataDir, bus), version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string;
  o.prepare?.(p);
  // So the list of what was forgotten says whose it is from the first day, not from the first backup.
  if (!o.demo) installationId(p.db.raw);
  // And so it holds every key that was taken away, also by a version that wrote only some of them down, or right before the power went.
  if (!o.demo) try { keepGone(p.db); } catch (e) { console.error(`The list of what was taken away could not be written: ${(e as Error).message}`); } // a full disk is no reason not to start
  // Whoever begins today sees the four sides and the memory. The rest is one switch away (Settings, Show or hide). A Square that was here before keeps what it shows.
  if (!o.demo && p.db.fresh) p.settings.set({ more: false });
  const updates = new Updates(version, o.home ?? null, { how: () => p.settings.get('updates') as How, changed: () => bus.emit('settings'), url: process.env.TS_UPDATE_URL, ways: (release) => waysIn(o.dataDir, o.home!, release), ...o.updating });
  const mention = new Mention(p.marks, () => updates.view());
  const agents: { now: Agents | null } = { now: null }, level = (c: Caller, part: Area) => levelOf(p.settings.get('agentRights'), c.connectionId, part), tools = [...withRights([...bankTools(p.bank), ...squareTools(p)], level), ...agentTools(agents)], use = noteUse(o.home ?? null, fs.realpathSync(root), p.db), door = { db: p.db, connections: p.connections, tools, use };
  const memory: { now: T3Memory | null } = { now: null }, looked = { at: 0 }, push = new Push({ db: p.db, secrets: p.secrets, here: () => Date.now() - looked.at < 75_000 });
  if (!o.demo) p.hub.onLook(async () => void push.tick().catch(() => 0)); // not waited for: a slow phone service must not hold up the next look
  const setup: Setup = new Setup({ db: p.db, marks: p.marks, settings: p.settings, connections: p.connections, version, demo: !!o.demo, proven: () => p.bank.proven(), projects: () => p.hub.t3Projects().map((x) => x.key), changed: () => bus.emit('settings', true), machines: () => p.hub.machines(), memory: () => memory.now?.state() ?? [], home: o.home ?? null, t3here: () => !!o.home && fs.existsSync(path.join(os.homedir(), '.t3')), publicOrigin: o.publicOrigin || null, port: () => (app.address() as { port: number }).port });
  const app: Server = createApp({
    setup, mention, use, parts: p, connections: p.connections, secrets: p.secrets, push, looked, memory, agents, silent: (c) => mustNotKnow(p.db, c), docs: path.join(root, 'docs'), home: o.home ?? null, claude: o.claude ?? null, codex: o.codex ?? null, bus, updates, webDir: path.join(root, 'web'), version, demo: !!o.demo, publicOrigin: o.publicOrigin || null,
    mcp: createMcpHandler({ ...door, scopes: ['memory', 'work'], kind: 'agent', serverName: 'TensorSquare', silent: (c) => mustNotKnow(p.db, c), news: (c, room) => (level(c, 'doors') === 'none' || agents.now?.closed(c) !== null ? null : mention.next(room)), greet: (c, shown) => level(c, 'memory') === 'none' ? null : p.bank.readable(c.project ?? 'general').length || c.projects === 'all' ? p.bank.brief(c.project ?? 'general', shown ? c : { ...c, task: null }, FIRST_WORDS) : '' }), transcriber: process.env.TS_TRANSCRIBE || null, connector: path.join(root, 'connector', 'tensorbank.mjs'), botPort: o.botPort, door: () => state, doors: () => doors(),
  });
  // The bot door is its own server on its own port, so nothing but /mcp can ever be reached through it. Closed means not listening.
  const botMcp = createMcpHandler({ ...door, scopes: ['memory', 'reach'], kind: 'bot', serverName: 'TensorSquare for bots' });
  let bot: Server | null = null, moving: Promise<void> = Promise.resolve();
  /** What the door really does, which is not always what the switch says. */
  const state: { on: boolean; error: string | null } = { on: false, error: null };
  const setDoor = async () => {
    const want = p.settings.get('botDoor') && !o.demo;
    if (!want) {
      bot?.closeAllConnections();
      bot?.close();
      bot = null;
      Object.assign(state, { on: false, error: null });
    } else if (!bot) {
      const s = http.createServer((req, res) => {
        if (new URL(req.url ?? '/', 'http://local').pathname !== '/mcp') return void res.writeHead(404).end();
        void botMcp(req, res).catch(() => res.destroy());
      });
      s.keepAliveTimeout = QUIET_MS;
      await new Promise<void>((ok) => {
        s.on('error', (e: NodeJS.ErrnoException) => {
          const why = e.code === 'EADDRINUSE' ? `Another program uses port ${o.botPort} on this machine.` : e.message;
          if (state.error !== why) console.error(`Bot door: ${why}`);
          if (bot === s) bot = null;
          s.close();
          Object.assign(state, { on: false, error: why });
          ok();
        });
        s.listen(o.botPort, '127.0.0.1', () => {
          bot = s;
          Object.assign(state, { on: true, error: null });
          ok();
        });
      });
    }
  };
  /** One at a time, in the order they were asked for. Done when the door is open, shut, or known not to open. */
  const doors = () => (moving = moving.then(setDoor));
  const emit = bus.emit.bind(bus);
  bus.emit = (t, alone) => {
    if (t === 'settings') void doors();
    emit(t, alone);
  };
  bus.onCount = (n) => {
    const was = p.hub.watchers;
    p.hub.watchers = n;
    if (!was && n && !o.demo) void p.hub.sync();
  };
  await new Promise<void>((ok, no) => app.once('error', no).listen(o.port, '127.0.0.1', ok));
  await doors();
  const clock = new Nightly(p, updates);
  if (!o.demo) {
    p.hub.start();
    clock.start();
  }
  return {
    parts: p, port: (app.address() as { port: number }).port, agents: agents.now!, leave: () => memory.now?.leave() ?? Promise.resolve({ out: [], left: [] }), quiet: () => p.settings.get('updates') === 'night' && clock.quiet(), ready: () => updates.running(), setup, use,
    stop: async () => {
      clock.stop();
      p.hub.stop();
      p.site.stop();
      bus.close();
      await moving;
      bot?.closeAllConnections();
      bot?.close();
      app.closeAllConnections();
      await new Promise((ok) => app.close(ok));
      p.db.close();
    },
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const dataDir = process.env.TS_DATA || path.join(process.env.TS_HOME || path.join(os.homedir(), '.tensorsquare'), 'data');
  // The installer's rules for a data folder, checked again here: config.env may have been changed since.
  const place = process.platform === 'win32' ? null : dataFolderProblem(dataDir, process.env.TS_HOME || path.join(os.homedir(), '.tensorsquare'));
  if (place) {
    console.error(`The data folder ${dataDir} cannot be used: ${place}. Set TS_DATA in config.env to a folder of its own.`);
    process.exit(1);
  }
  const s = await serve({ dataDir, port: Number(process.env.TS_PORT || 7777), botPort: Number(process.env.TS_BOT_PORT || 7778), publicOrigin: process.env.TS_PUBLIC_ORIGIN || null, home: installedIn(process.env.TS_HOME), claude: installedIn(process.env.TS_HOME) ? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude') : null, codex: installedIn(process.env.TS_HOME) ? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex') : null });
  // The `tensorsquare` command talks to the running app through a socket only this Linux user can open.
  const control = await startControl(s.parts.db, dataDir, s.parts, s.quiet, s.leave, (tool, args, thread) => s.agents.here(tool, args, thread), s.setup, s.use);
  // Now it answers everywhere the installer looks.
  s.ready();
  // What Node worked out of these files is kept beside them (NODE_COMPILE_CACHE, set by the installer), so the next start does not do it again. Written now and not only at the end, which may be sudden.
  setTimeout(flushCompileCache, 20_000).unref();
  console.log(`TensorSquare is on 127.0.0.1:${s.port}`);
  // Started by hand from its folder, on a Mac for example, and nobody is signed in yet: the way in stands right here. An installed one never writes a code into a log.
  if (!installedIn(process.env.TS_HOME) && !listSessions(s.parts.db).length) console.log(`\nOpen this in your browser. It works once, for ten minutes:\nhttp://127.0.0.1:${s.port}/#pair=${createPairingCode(s.parts.db).code}\n\nIt runs as long as this window is open. Ctrl C stops it.`);
  const end = () => {
    control?.close();
    void s.stop().then(() => process.exit(0));
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}
