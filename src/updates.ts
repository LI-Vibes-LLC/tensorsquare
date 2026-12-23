// New versions: how this app learns of one, makes sure it is ours, and has it installed.
// A version counts only with a signature by one of the KEYS. GitHub, the network and the updates folder are never trusted by
// themselves. The app never replaces itself: it asks a service of its own (tensorsquare-update.service), which runs
// `tensorsquare update`, and that hands over to the new version's own installer. The installer backs up, switches, and goes
// back by itself when the new version does not answer. If that is cut off, bin/recover.sh finishes it at the next start.
import { execFile, spawn } from 'node:child_process';
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { UserError } from './core/util.ts';
import { web, type Reply, type Web } from './core/web.ts';
import { KEYS } from './update-keys.ts';
import type { WayBack } from './ways.ts';

export const NOTICE = 'tensorsquare-update.json';
/** GitHub's "latest" is the newest release that is not marked as a trial version. */
export const SOURCE = `https://github.com/LI-Vibes-LLC/tensorsquare/releases/latest/download/${NOTICE}`;
export const UNIT = 'tensorsquare-update.service';
/** Signed together with the words, so a signature made for anything else never counts here. */
export const PURPOSE = 'tensorsquare-update-v1\n';
const DAY = 86_400_000, MOST = 100_000_000, STUCK = 20 * 60_000;
/** What the installer ends with. LATER: an agent began to work at the last moment. OTHER: what would go is not what was read. Nothing was changed either time. */
const LATER = 75, OTHER = 5, CUT = 'It was cut off before it finished.';
/** Said about a version the owner went back from. Older versions say the same words. */
export const WENT = 'You went back from it.';

export interface Notice { version: string; at: number; file: string; url: string; sha256: string; bytes: number; notes: string[] }
export type How = 'tell' | 'night' | 'off';
/** What was asked for and what came of it: one record. `by`: nobody pressed, it was the night. `back`: the way led to an older version. `seen`: which list of what goes was said yes to. `again`: it was another one by then, so nothing was done and it has to be read once more. */
interface State { step: 'asked' | 'getting' | 'installing' | 'done' | 'failed'; from: string; to: string; at: number; why?: string; by?: 'night'; back?: true; seen?: string; again?: true }
/** A version whose files are here. `at`: since when it was in use the last time, in milliseconds. */
export interface Kept { version: string; release: string; at: number | null; now: boolean; notes: string[]; can: boolean; why: string | null }
/** What the page on the web said. `top`: the newest version ever seen there. `sure`: it names the one that is offered right now. */
interface Look { at: number; trouble: string | null; top: string | null; sure: boolean }
type Left = Record<string, { why: string; at: number }>;

const VERSION = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z]{1,20}(?:\.[0-9A-Za-z]{1,20}){0,4}))?$/;
export const isVersion = (v: unknown): v is string => typeof v === 'string' && VERSION.test(v);
/** Above 0 when a is newer than b. 0.2.0-alpha.2 is newer than 0.2.0-alpha.1, and 0.2.0 is newer than both. */
export function compare(a: string, b: string): number {
  const x = VERSION.exec(a), y = VERSION.exec(b);
  if (!x || !y) throw new Error('Not a version.');
  for (const i of [1, 2, 3]) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const p = x[4].split('.'), q = y[4].split('.');
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const m = p[i], n = q[i];
    if (m === undefined || n === undefined) return m === undefined ? -1 : 1;
    if (m === n) continue;
    const mn = /^\d+$/.test(m), nn = /^\d+$/.test(n);
    if (mn && nn) return Number(m) - Number(n);
    if (mn !== nn) return mn ? -1 : 1;
    return m < n ? -1 : 1;
  }
  return 0;
}

const keyOf = (b64: string): KeyObject => createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
/** What a notice says, once its signature is one of ours and every field is what it should be. Throws in plain words otherwise. */
export function readNotice(text: string, keys: readonly string[] = KEYS): Notice {
  let o: any, n: any;
  try {
    o = JSON.parse(text);
  } catch {
    throw new UserError('That is not a TensorSquare update.');
  }
  if (typeof o?.signed !== 'string' || typeof o?.signature !== 'string') throw new UserError('That is not a TensorSquare update.');
  const sig = Buffer.from(o.signature, 'base64');
  if (!keys.some((k) => verify(null, Buffer.from(PURPOSE + o.signed, 'utf8'), keyOf(k), sig))) throw new UserError('That update is not signed by TensorSquare, so it is not used.');
  n = JSON.parse(o.signed);
  if (n?.app !== 'tensorsquare' || !isVersion(n.version) || n.file !== `tensorsquare-${n.version}.tar.gz` || typeof n.url !== 'string' || !n.url.startsWith('https://') || !/^[0-9a-f]{64}$/.test(n.sha256)
    || !Number.isInteger(n.bytes) || n.bytes < 1 || n.bytes > MOST || !Number.isFinite(n.at) || !Array.isArray(n.notes)) throw new UserError('That update is signed, but not in a form this version understands.');
  return { version: n.version, at: n.at, file: n.file, url: n.url, sha256: n.sha256, bytes: n.bytes, notes: n.notes.filter((x: unknown) => typeof x === 'string').slice(0, 20).map((x: string) => x.slice(0, 400)) };
}

/** The updates folder: what was found or put there, what the owner asked for, and how the last one went. */
export class Shelf {
  readonly dir: string;
  private readonly keys: readonly string[];
  constructor(home: string, keys: readonly string[] = KEYS) {
    this.dir = path.join(home, 'updates');
    this.keys = keys;
  }
  private file(n: string): string {
    return path.join(this.dir, n);
  }
  private read(n: string, most = 200_000): string | null {
    try {
      if (fs.statSync(this.file(n)).size > most) return null;
      return fs.readFileSync(this.file(n), 'utf8');
    } catch {
      return null;
    }
  }
  /** Whole or not at all, and on the disk before it counts. */
  write(n: string, text: string | null): void {
    if (text === null) return fs.rmSync(this.file(n), { force: true });
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.file(`${n}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600, flush: true });
      fs.renameSync(tmp, this.file(n));
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }
  private json(n: string): any {
    try {
      return JSON.parse(this.read(n) ?? 'null');
    } catch {
      return null;
    }
  }
  /** The newest version above this one that is really ours: put here by hand, or seen on the web. */
  ready(version: string): { notice: Notice | null; bad: string | null; byHand: boolean } {
    let notice: Notice | null = null, bad: string | null = null, byHand = false;
    for (const n of [NOTICE, 'found.json']) {
      const text = this.read(n);
      if (text === null) continue;
      try {
        const x = readNotice(text, this.keys);
        if (compare(x.version, notice?.version ?? version) > 0) {
          notice = x;
          byHand = n === NOTICE;
        }
      } catch (e) {
        bad = (e as Error).message;
      }
    }
    return { notice, bad, byHand };
  }
  state(): State | null {
    const s = this.json('state.json');
    return s && isVersion(s.from) && isVersion(s.to) && Number.isFinite(s.at) ? s : null;
  }
  /** Writes down how it goes. This is only the last message: a version that something went wrong with is remembered apart from it (left), before the next one takes its place. */
  note(s: State): void {
    const was = this.state();
    if (was && was.to !== s.to && pending(was)) this.leave(was.to, CUT);
    this.write('state.json', JSON.stringify(s));
    if (s.step === 'done') this.leave(s.to, null);
  }
  /** Versions that failed, were cut off, or that the owner went back from. A night never installs one of these. A press may. */
  left(): Left {
    const l = this.json('left.json');
    return l && typeof l === 'object' && !Array.isArray(l) ? l : {};
  }
  leave(version: string, why: string | null): void {
    const { [version]: had, ...rest } = this.left();
    if (why === null ? had : had?.why !== why) this.write('left.json', JSON.stringify(why === null ? rest : { ...rest, [version]: { why, at: Date.now() } }));
  }
  /** What the owner, or the night, asked for and nobody began with yet. */
  wanted(): State | null {
    const s = this.state();
    return s?.step === 'asked' ? s : null;
  }
  /** The request is over, and nothing came of it. */
  drop(): void {
    this.write('state.json', null);
  }
  look(): Look | null {
    const l = this.json('looked.json');
    return Number.isFinite(l?.at) ? { at: Math.min(l.at, Date.now()), trouble: typeof l.trouble === 'string' ? l.trouble : null, top: isVersion(l.top) ? l.top : null, sure: l.sure === true } : null;
  }
  private put(name: string): string | null {
    return fs.existsSync(this.file(name)) ? this.file(name) : null;
  }
  /** The package of a version, checked against the signed notice: from this folder when it is here, else from where the notice says. */
  async fetch(n: Notice, to: string, get: Web = web): Promise<void> {
    const here = this.put(n.file);
    let data: Buffer;
    if (here) data = fs.statSync(here).size === n.bytes ? fs.readFileSync(here) : Buffer.alloc(0);
    else {
      const r = await get(n.url, { headers: { 'user-agent': 'TensorSquare' }, signal: AbortSignal.timeout(10 * 60_000) }).catch(() => null);
      if (!r?.ok) throw new UserError(`Version ${n.version} could not be downloaded. Check the internet connection, then try again.`);
      data = await limited(r, n.bytes);
    }
    if (data.length !== n.bytes || createHash('sha256').update(data).digest('hex') !== n.sha256) throw new UserError(`The package of version ${n.version} is not the one that was signed. It was not used.`);
    fs.writeFileSync(to, data, { mode: 0o600 });
  }
  /** Packages and notices of versions older than this one. That of this one stays, so whoever goes back is offered it again. Only the names this app gives them. */
  tidy(version: string): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const f of names) {
      const v = /^tensorsquare-(.+)\.tar\.gz$/.exec(f)?.[1];
      if (v && isVersion(v) && compare(v, version) < 0) fs.rmSync(this.file(f), { force: true });
    }
    for (const n of [NOTICE, 'found.json']) {
      try {
        const text = this.read(n);
        if (text !== null && compare(readNotice(text, this.keys).version, version) < 0) this.write(n, null);
      } catch { /* not ours to judge: it is shown as not signed, and stays for the owner to look at */ }
    }
  }
}

/** Asked for or under way, and nobody said yet how it ended. */
const pending = (s: State) => !['done', 'failed'].includes(s.step);
/** Which version stands in TensorSquare's own folder now, or null when nobody can say. */
export function inPlace(home: string): string | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(home, 'app', 'package.json'), 'utf8')).version;
    return isVersion(v) ? v : null;
  } catch {
    return null;
  }
}

/** The versions that are here, the one in use first, then the ones before it, the last one first. recover.sh writes the list each time a change ended well; a version that was put here before there was a list is only known as the one before. */
export function kept(home: string): Kept[] {
  const read = (...p: string[]) => { try { return fs.readFileSync(path.join(home, ...p), 'utf8'); } catch { return ''; } }, was = read('previous.release');
  const rows = read('versions.list').split('\n').map((l) => /^releases\/([0-9A-Za-z.+-]+) (runtime\/[0-9A-Za-z.+-]+) (\d+)$/.exec(l)).filter((m) => m !== null).map((m) => ({ release: m[1]!, node: m[2]!, at: Number(m[3]) * 1000 as number | null }));
  let here = '';
  try { here = path.basename(fs.realpathSync(path.join(home, 'app'))); } catch { /* nothing is in place */ }
  const last = /^app=releases\/(.+)$/m.exec(was)?.[1];
  if (last && !rows.some((r) => r.release === last)) rows.push({ release: last, node: /^node=(.+)$/m.exec(was)?.[1] ?? '', at: null });
  if (here && !rows.some((r) => r.release === here)) rows.push({ release: here, node: 'node', at: null });
  const now = inPlace(home), out: Kept[] = [];
  for (const { release, node, at } of rows.reverse()) {
    const files = (f: string) => fs.existsSync(path.join(home, 'releases', release, ...f.split('/')));
    let version: unknown;
    try { version = JSON.parse(read('releases', release, 'package.json')).version; } catch { continue; }
    if (!isVersion(version) || out.some((x) => x.release === release)) continue;
    const whole = files('src/main.ts') && files('bin/cli.ts') && files('install.sh') && fs.existsSync(path.join(home, node)), newer = !!now && compare(version, now) > 0;
    const part = read('releases', release, 'CHANGELOG.md').split(/^## /m).find((p) => p.startsWith(`${version} `) || p.startsWith(`${version}\n`)) ?? '';
    out.push({ version, release, at, now: release === here, notes: [...part.matchAll(/^- (.+)$/gm)].slice(0, 20).map((m) => m[1]!.slice(0, 400)), can: release !== here && whole && !newer, why: release === here ? null : !whole ? 'Not all of its files are here any more.' : newer ? 'It is newer than the one in use, so it comes as an update.' : null });
  }
  return out.sort((a, b) => +b.now - +a.now || (b.at ?? 0) - (a.at ?? 0));
}

/** Reads a reply up to a size. More than that is not what was promised. */
async function limited(r: Reply, most: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of r.body!) {
    if ((n += c.length) > most) throw new UserError('More arrived than was announced, so it was not used.');
    parts.push(c);
  }
  return Buffer.concat(parts);
}

/** What the last one said, for the owner. A log that cannot be written never decides how an update ends. */
const logbook = (shelf: Shelf) => (s: string, first = false) => {
  try {
    fs.mkdirSync(shelf.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(shelf.dir, 'last.log'), s, { mode: 0o600, flag: first ? 'w' : 'a' });
  } catch { /* a full disk is said where it matters */ }
};

/** Goes back to an older version that is kept here, under the same lock and with the same record as an update. The version in use does it, with its own installer, because the older one knows nothing of what came after it.
 * What it writes down is read by that older version afterwards, so it keeps to words and fields that every version knows. */
export async function goBack(o: { home: string; version: string; to: string; /** Names the list of what goes that was read (wayBack in ways.ts). The installer looks at it again, also once nothing can change any more. */ seen?: string; lock?: number; log?: (s: string) => void; own?: string }): Promise<State> {
  const shelf = new Shelf(o.home), from = o.version, book = logbook(shelf), log = (s: string) => (book(`${s}\n`), o.log?.(s));
  const end = (s: State): State => { try { shelf.note(s); } catch (e) { log(`How this ended could not be written down: ${(e as Error).message}.`); } return s; };
  let other = false;
  try {
    book(`${new Date().toISOString()} Back from ${from} to ${o.to}.\n`, true);
    const here = inPlace(o.home), k = kept(o.home).find((x) => x.version === o.to && !x.now), own = o.own ?? path.dirname(import.meta.dirname);
    if (here !== null && here !== from) throw new UserError(`TensorSquare is version ${here} now, not ${from}. Look again, then go back.`);
    if (!k?.can) throw new UserError(k?.why ?? `Version ${o.to} is not kept here.`);
    // Said before anything is changed: whatever cuts this off, no night puts the version again that the owner wanted to leave.
    shelf.leave(from, WENT);
    shelf.note({ step: 'installing', from, to: o.to, at: Date.now(), back: true });
    const { TS_LOCK_FD: _, ...env } = process.env, { code, why } = await run('bash', [path.join(own, 'install.sh'), '--back', k.release], { ...env, TS_HOME: o.home, TS_BACK_SEEN: o.seen ?? '', ...(o.lock === undefined ? {} : { TS_LOCK_FD: '3' }) }, o.lock, (s) => (book(s), o.log?.(s.replace(/\n$/, ''))));
    const now = inPlace(o.home);
    other = code === OTHER && now === from;
    if (code !== 0 || now !== o.to) throw new UserError(why || `The installer ended without saying what is wrong, and ${now ? `version ${now} is` : 'nobody can say which version is'} in place.`);
    return { ...end({ step: 'failed', from: o.to, to: from, at: Date.now(), why: WENT, back: true }), step: 'done' };
  } catch (e) {
    const why = e instanceof UserError ? e.message : `It stopped: ${(e as Error).message}`;
    log(why);
    // The version in use stays, so it is not one that was left.
    if (inPlace(o.home) === from) try { shelf.leave(from, null); } catch { /* it only keeps a night from installing it */ }
    return end({ step: 'failed', from, to: o.to, at: Date.now(), why, back: true, ...(other ? { again: true } : {}) });
  }
}

/** Runs one update from start to end and writes down how it goes. This is the service's side, and what `tensorsquare update` does, under the one lock for every change of version (`lock`: its open file, handed on to the installer).
 * `later`: an agent began to work just before the app would have been stopped, so nothing was changed and it is asked again. */
export async function install(o: { home: string; version: string; to: string; by?: 'night'; lock?: number; keys?: readonly string[]; get?: Web; log?: (s: string) => void }): Promise<State & { later?: true }> {
  const shelf = new Shelf(o.home, o.keys), from = o.version, was = shelf.state(), book = logbook(shelf), log = (s: string) => (book(`${s}\n`), o.log?.(s));
  const state = (step: State['step'], why?: string): State => ({ step, from, to: o.to, at: Date.now(), ...(why ? { why } : {}), ...(o.by ? { by: o.by } : {}) });
  /** Before anything is changed this has to work. */
  const step = (s: State['step']) => {
    try {
      shelf.note(state(s));
    } catch (e) {
      throw new UserError(`It could not be written down how this goes: ${(e as Error).message}. Nothing was changed.`);
    }
  };
  /** How it ended. That stays so, also when it could not be written down. */
  const end = (s: State): State => {
    try {
      shelf.note(s);
    } catch (e) {
      log(`How this ended could not be written down: ${(e as Error).message}.`);
    }
    return s;
  };
  let dir = '', began = false;
  try {
    book(`${new Date().toISOString()} From ${from} to ${o.to}.\n`, true);
    // Looked at again here, because this is the first moment at which nobody else can change it.
    const here = inPlace(o.home), n = shelf.ready(from).notice;
    if (here !== null && here !== from) throw new UserError(`TensorSquare is version ${here} now, not ${from}. Look again, then update.`);
    if (!n || n.version !== o.to) throw new UserError(`Version ${o.to} is not ready to install${n ? `. The newest is ${n.version}` : ''}.`);
    step('getting');
    log(`Getting version ${n.version}.`);
    fs.mkdirSync(path.join(o.home, 'downloads'), { recursive: true, mode: 0o700 });
    // The name the installer knows as a finished download of ours, and removes.
    dir = fs.mkdtempSync(path.join(o.home, 'downloads', 'upgrade.'));
    await shelf.fetch(n, path.join(dir, 'src.tar.gz'), o.get);
    await promisify(execFile)('tar', ['-xzf', 'src.tar.gz', '--no-same-owner'], { cwd: dir });
    const top = path.join(dir, `tensorsquare-${n.version}`);
    const inside = JSON.parse(fs.readFileSync(path.join(top, 'package.json'), 'utf8'));
    if (inside.name !== 'tensorsquare' || inside.version !== n.version) throw new UserError(`The package says it is ${inside.name} ${inside.version}, not version ${n.version}. It was not used.`);
    step('installing');
    log('It is ours, and whole. The new version takes over from here.');
    began = true;
    // Told which version it has to be: it then uses this folder and nothing else, and does not download a thing in its place.
    const { TS_LOCK_FD: _, ...env } = process.env, { code, why } = await run('bash', [path.join(top, 'install.sh'), '--upgrade'], { ...env, TS_HOME: o.home, TS_UPDATE_TO: n.version, ...(o.by ? { TS_BY_ITSELF: '1' } : {}), ...(o.lock === undefined ? {} : { TS_LOCK_FD: '3' }) }, o.lock, (s) => (book(s), o.log?.(s.replace(/\n$/, ''))));
    if (code === LATER) {
      if (was && was.to !== o.to) end(was);
      else shelf.drop();
      return { ...state('asked'), later: true };
    }
    const now = inPlace(o.home);
    if (code === 0 && now !== n.version) throw new UserError(`The installer ended without saying what is wrong, and ${now ? `version ${now} is` : 'nobody can say which version is'} in place.`);
    if (code !== 0) throw new UserError(why || 'The new version\u2019s installer stopped.');
    const s = end(state('done'));
    try {
      shelf.tidy(n.version);
    } catch { /* what is left of the package is cleared away later */ }
    return s;
  } catch (e) {
    const why = e instanceof UserError ? e.message : `It stopped: ${(e as Error).message}`;
    // Only a version that was really tried is left to the owner from now on. One that could not be fetched may work tomorrow.
    if (began) try {
      shelf.leave(o.to, why);
    } catch { /* the message below says it as well */ }
    log(why);
    return end(state('failed', why));
  } finally {
    if (dir) try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* the installer clears these away too */ }
  }
}
/** Runs the new version's own installer. `lock` becomes its file 3. The reason it gives when it stops is kept, for the owner. */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, lock: number | undefined, log: (s: string) => void): Promise<{ code: number; why: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe', ...(lock === undefined ? [] : [lock])] });
    let tail = '';
    const take = (c: Buffer) => {
      tail = (tail + c).slice(-20_000);
      log(String(c));
    };
    p.stdout!.on('data', take);
    p.stderr!.on('data', take);
    p.on('error', (e) => { tail += `\nStopped: ${e.message}\n`; });
    p.on('close', (code) => {
      const why = [...tail.matchAll(/^Stopped: (.+)$/gm)].at(-1)?.[1] ?? '';
      // Whole: its end says what became of the data, and names the backup.
      resolve({ code: code ?? 1, why: `${why.charAt(0).toUpperCase()}${why.slice(1, 1500)}` });
    });
  });
}

const ctl = promisify(execFile);
/** Starts the update service, if it is the one our installer made for this copy. */
async function startUnit(home: string): Promise<void> {
  const { stdout } = await ctl('systemctl', ['--user', 'cat', UNIT], { timeout: 10_000 });
  if (!stdout.split('\n').includes(`Environment=TS_HOME=${home}`)) throw new Error('not this copy');
  await ctl('systemctl', ['--user', 'start', '--no-block', UNIT], { timeout: 10_000 });
}

/** A change of version whose installer died after this copy was started: the same step as after a start looks whether it answers, and ends it. While an installer is at work that one holds the lock, and this does nothing. */
const finish = (home: string): Promise<unknown> => ctl(path.join(home, 'recover.sh'), ['after'], { env: { ...process.env, MAINPID: String(process.pid) }, timeout: 120_000 }).catch(() => undefined);

/** The app's side: looking once a day, what the screen shows, and asking for the installation. */
export class Updates {
  private readonly version: string;
  /** TensorSquare's own folder when this copy was installed there; null for a copy run from its source. */
  private readonly home: string | null;
  private readonly o: { how: () => How; changed: () => void; keys?: readonly string[]; url?: string; get?: Web; start?: (home: string) => Promise<void>; finish?: (home: string) => Promise<unknown>; ways?: (release: string) => Promise<WayBack> };
  private readonly shelf: Shelf | null;
  private looking: Promise<void> | null = null;
  /** This copy serves the owner, so the version that was being installed is there. */
  private up = false;
  constructor(version: string, home: string | null, o: Updates['o']) {
    this.version = version;
    this.home = home;
    this.o = o;
    this.shelf = home ? new Shelf(home, o.keys) : null;
  }
  /** A change of version is not over yet: the installer, or the next start, still looks whether this one stays. */
  private changing(): boolean {
    return !!this.home && fs.existsSync(path.join(this.home, 'upgrade.journal'));
  }
  /** Called once this copy listens and answers. Nothing about a new version is cleared away or called done before. */
  running(): void {
    this.up = true;
    this.settle();
  }
  /** Brings the record to what is so now: this version arrived, or one that nobody finished is one that was cut off. */
  private settle(now = Date.now()): void {
    const s = this.shelf?.state();
    if (!this.shelf || !this.up || this.changing()) return;
    try {
      if (s && pending(s) && s.to === this.version) this.shelf.note({ ...s, step: 'done' });
      else if (s && pending(s) && now - s.at >= STUCK) {
        this.shelf.leave(s.to, CUT);
        this.shelf.note({ ...s, step: 'failed', why: CUT });
      }
      // The version in use has the last word on what is still new.
      this.shelf.tidy(this.version);
    } catch { /* the disk is full: it is tried again at the next look */ }
  }
  /** One request for one public file. It says nothing about this Square, not even its version. */
  look(): Promise<void> {
    return (this.looking ??= (async () => {
      const shelf = this.shelf;
      if (!shelf) return;
      const seen: Look = { at: Date.now(), trouble: null, top: shelf.look()?.top ?? null, sure: false };
      try {
        const r = await (this.o.get ?? web)(this.o.url || SOURCE, { headers: { 'user-agent': 'TensorSquare' }, signal: AbortSignal.timeout(20_000) });
        // Nothing published there is an answer too. What was there before was taken away, so it is not offered any more.
        if (r.status === 404) shelf.write('found.json', null);
        else {
          if (!r.ok) throw new UserError(`GitHub answered ${r.status}.`);
          const text = (await limited(r, 100_000)).toString('utf8'), n = readNotice(text, this.o.keys);
          // An older one in the place of a newer one that was seen there: somebody took the newer one back, or shows an old page. The newer one stays on the screen, and neither is installed by itself.
          if (seen.top && compare(seen.top, this.version) > 0 && compare(n.version, seen.top) < 0) throw new UserError(`The page names version ${n.version} now, which is older than ${seen.top}, seen there before. Nothing is installed by itself until that is clear.`);
          seen.top = n.version;
          seen.sure = true;
          shelf.write('found.json', compare(n.version, this.version) > 0 ? text : null);
        }
      } catch (e) {
        seen.trouble = e instanceof UserError ? e.message : 'The page with new versions could not be reached.';
        seen.sure = false;
      }
      try {
        shelf.write('looked.json', JSON.stringify(seen));
      } catch { /* then it looks again sooner */ }
    })().finally(() => {
      this.looking = null;
      this.o.changed();
    }));
  }
  view(now = Date.now()) {
    const how = this.o.how(), s = this.shelf?.state() ?? null, l = this.shelf?.look() ?? null, { notice: n, bad } = this.shelf?.ready(this.version) ?? { notice: null, bad: null };
    const there = !!s && s.to === this.version && this.up && !this.changing(), on = !!s && pending(s) && !there && Math.abs(now - s.at) < STUCK, left = n && this.shelf!.left()[n.version];
    // An update nobody finished writing about (the machine went off): the version that runs now is the answer.
    const ok = !!s && (s.step === 'done' || (pending(s) && there)), failed = !!n && (!!left || (s?.to === n.version && !ok && !on));
    return {
      version: this.version, how, can: !!this.home,
      ready: n && { version: n.version, at: n.at, notes: n.notes, failed, tried: failed ? left?.at ?? s!.at : null, why: failed ? left?.why ?? s!.why ?? CUT : null, back: failed && (left?.why ?? s!.why) === WENT },
      looked: l?.at ?? null, trouble: bad ?? l?.trouble ?? null,
      doing: on ? { to: s!.to, step: s!.step, ...(s!.back ? { back: true } : {}) } : null,
      // Going back is written down as leaving the newer one, which is no failure.
      last: s && !on ? { ok: s.why === WENT ? null : ok, from: s.from, to: s.to, at: s.at, why: ok ? null : s.why ?? CUT, back: s.back === true || s.why === WENT, ...(s.again ? { again: true } : {}) } : null,
    };
  }
  /** Read when Settings shows them, not with the first page: a few small files for each. */
  versions(): Kept[] {
    return this.home ? kept(this.home) : [];
  }
  /** What stays and what goes on the way to an older version. Counted in a process of its own, because it needs the code of both. */
  async wayback(to: string): Promise<WayBack> {
    const k = this.versions().find((x) => x.version === to && !x.now);
    if (!k) throw new UserError(`Version ${to} is not kept here.`, 404);
    if (!k.can || !this.o.ways) return { from: this.version, to, can: false, why: k.why ?? 'This copy cannot go back by itself.', stays: '', goes: [], seen: '' };
    return this.o.ways(k.release);
  }
  /** The owner's press, on the list of what goes that was on the screen. */
  async back(to: string, seen: string): Promise<{ to: string }> {
    this.free();
    const w = await this.wayback(to);
    if (!w.can) throw new UserError(w.why!, 409);
    if (w.seen !== seen) throw new UserError('Something changed since you looked. Look once more at what goes.', 409);
    return this.ask({ step: 'asked', from: this.version, to, at: Date.now(), back: true, seen });
  }
  private free(): Shelf {
    const { doing } = this.view();
    if (!this.home || !this.shelf) throw new UserError('This copy runs from its source folder, so it does not update itself.', 409);
    if (doing) throw new UserError(doing.back ? `It is on its way back to version ${doing.to} already.` : `Version ${doing.to} is being installed already.`, 409);
    return this.shelf;
  }
  /** The owner's press, on the version that was on the screen. `by`: nobody pressed, it is the night. */
  async begin(version: string, by?: 'night'): Promise<{ to: string }> {
    this.free();
    const { ready } = this.view();
    if (ready?.version !== version) throw new UserError(ready ? `Version ${ready.version} is out now. Look at that one.` : 'There is no newer version ready.', 409);
    return this.ask({ step: 'asked', from: this.version, to: version, at: Date.now(), ...(by ? { by } : {}) });
  }
  /** Writes the wish down and wakes the service that sees to it. */
  private async ask(wish: State): Promise<{ to: string }> {
    const shelf = this.free(), was = shelf.state();
    try {
      shelf.note(wish);
    } catch (e) {
      throw new UserError(`It could not be written down that you want this: ${(e as Error).message}. Nothing was changed.`, 409);
    }
    try {
      await (this.o.start ?? startUnit)(this.home!);
    } catch {
      if (was) shelf.note(was);
      else shelf.drop();
      throw new UserError(`The background service could not be reached from here. In a terminal on that machine: tensorsquare ${wish.back ? `go-back ${wish.to}` : 'update'}`, 409);
    }
    this.o.changed();
    return { to: wish.to };
  }
  /** The clock's part. `quiet` is asked anew each time: it is night, the night's own work is done, and nobody works for this app. */
  async tick(now: number, quiet: () => boolean): Promise<string | null> {
    if (this.home && this.up && this.changing()) await (this.o.finish ?? finish)(this.home);
    this.settle(now);
    if (!this.home || !this.shelf || this.o.how() === 'off') return null;
    if (now - (this.shelf.look()?.at ?? 0) > DAY) await this.look();
    // That took a moment. So everything is looked at as it is now.
    const v = this.view(now), s = this.shelf.state();
    if (this.o.how() !== 'night' || !v.ready || v.doing || !quiet()) return null;
    // What went wrong once is the owner's to try again. What only could not be fetched is tried the next night.
    if (this.shelf.left()[v.ready.version] || (s?.to === v.ready.version && (pending(s) || now - s.at < 0.8 * DAY))) return null;
    // From the web only while the web still names it. What the owner put in the folder needs nobody's word.
    if (!this.shelf.ready(this.version).byHand && !this.shelf.look()?.sure) return null;
    return (await this.begin(v.ready.version, 'night')).to;
  }
}
