// The owner's command line (bin/tensorsquare) talks to the running app here: a socket inside the data folder, in a
// folder only this Linux user can open. Never on the network. main.ts starts it with startControl(db, dataDir).
import fs from 'node:fs';
import type { Server, ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { controlSocket, keyPath, listBackups, runBackup } from './backup.ts';
import { bring, type Here, look, type Part, PARTS, takeBack } from './bringover.ts';
import type { Db } from './core/db.ts';
import { http } from './core/http.ts';
import { UserError } from './core/util.ts';
import { createPairingCode } from './pairing.ts';
import type { Setup } from './setup.ts';
import type { Use } from './use.ts';

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/** Another copy of the app already answering here means this one must not take the socket over. */
function answering(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(file);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

export async function startControl(db: Db, dataDir: string, here: Here | null = null, quiet: () => boolean = () => true, leave: () => Promise<{ out: string[]; left: string[] }> = async () => ({ out: [], left: [] }), agent: ((tool: unknown, args: Record<string, unknown>, thread: unknown) => Promise<string>) | null = null, setup: Setup | null = null, use: Use = Object.assign(async <T>(work: () => T | Promise<T>) => work(), { now: () => undefined })): Promise<Server> {
  const file = controlSocket(dataDir), pipe = process.platform === 'win32';
  if (!pipe) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(file), 0o700);
  }
  if (await answering(file)) throw new Error(`TensorSquare is already running with this data folder (${dataDir}).`);
  if (!pipe) fs.rmSync(file, { force: true });
  let busy = false;
  // Who answers: the version and the data folder, so an upgrade can tell the new copy from an old one still running.
  const version = String(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).version);
  const data = fs.realpathSync(dataDir);
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/status') return send(res, 200, { ok: true, pid: process.pid, version, data, port: Number(process.env.TS_PORT || 7777), backups: listBackups(dataDir).slice(0, 1) });
      // May the app be stopped now for a new version nobody pressed for?
      if (req.method === 'GET' && req.url === '/quiet') return send(res, 200, { quiet: quiet() });
      if (req.method !== 'POST') return send(res, 404, { error: 'Not here.' });
      if (req.url === '/pair') return send(res, 200, { ...createPairingCode(db), doors: (await setup?.doors()) ?? [{ where: 'this machine', base: `http://127.0.0.1:${Number(process.env.TS_PORT || 7777)}` }] });
      // An agent with a shell here asks, looks or does (src/agents.ts).
      if (req.url === '/agent' && agent) {
        const parts: Buffer[] = [];
        let n = 0;
        for await (const x of req) if ((n += x.length) > 1_000_000) throw new UserError('That is too large.', 413); else parts.push(x);
        let b: any = null;
        try { b = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* said below */ }
        if (!b || typeof b !== 'object' || !b.args || typeof b.args !== 'object' || Array.isArray(b.args)) throw new UserError('That was not readable.');
        return send(res, 200, { text: await (b.tool === 'do' ? use(() => agent(b.tool, b.args, b.thread)) : agent(b.tool, b.args, b.thread)) });
      }
      // Before it is removed: out of every T3 Code it was put into.
      if (req.url === '/leave') return send(res, 200, await leave());
      if (req.url === '/stop') {
        send(res, 200, { ok: true });
        return void setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50);
      }
      if (req.url === '/backup') {
        if (busy) return send(res, 409, { error: 'A backup is already running.' });
        busy = true;
        try {
          return send(res, 200, await runBackup(db, dataDir, keyPath(dataDir)));
        } finally {
          busy = false;
        }
      }
      const u = new URL(req.url ?? '/', 'http://local');
      if (setup && u.pathname === '/setup') return send(res, 200, await setup.state());
      if (setup && u.pathname === '/setup/link') return send(res, 200, await setup.link());
      if (setup && u.pathname === '/setup/skip') { setup.skip(u.searchParams.get('step')); return send(res, 200, await setup.state()); }
      if (setup && u.pathname === '/setup/again') { setup.again(); return send(res, 200, await setup.state()); }
      if (here && u.pathname.startsWith('/bring-over/')) {
        const file = u.searchParams.get('file') ?? '', say = JSON.parse(u.searchParams.get('projects') ?? '{}') as Record<string, string>, take = (u.searchParams.get('take') ?? '').split(',').filter(Boolean);
        for (const t of take) if (!(PARTS as readonly string[]).includes(t)) throw new UserError(`There is no part called “${t}”. There are: ${PARTS.join(', ')}.`);
        if (u.pathname === '/bring-over/look') return send(res, 200, look(here, file, say));
        if (u.pathname === '/bring-over/go') return send(res, 200, await use(() => bring(here, file, take.length ? (take as Part[]) : undefined, say)));
        if (u.pathname === '/bring-over/undo') return send(res, 200, await use(() => takeBack(here)));
      }
      send(res, 404, { error: 'Not here.' });
    } catch (e) {
      const user = e instanceof UserError;
      send(res, user ? e.status : 500, { error: user ? e.message : 'Something went wrong. The app log has the details.' });
      if (!user) console.error('control:', (e as Error).message);
    }
  });
  // Made with no permissions for anyone else, so there is no moment when another user could connect.
  const was = process.umask(0o077);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, resolve);
    });
  } finally {
    process.umask(was);
  }
  if (!pipe) fs.chmodSync(file, 0o600);
  return server;
}
