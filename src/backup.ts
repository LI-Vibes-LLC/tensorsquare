// Backups: the database and files/, sealed with the owner's key, read back and checked before one counts.
// Kept out of every backup: keys/ (the key itself and other services' keys) and the list of what was erased, so a
// restore can never bring an erased passage back. A copy of that list sits beside the backups (backups/erased.list), so
// whoever copies the backups folder copies the list too.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { aside } from './core/aside.ts';
import type { Db } from './core/db.ts';
import { sha, UserError } from './core/util.ts';
import type { Rights } from './settings.ts';

export const KEEP = 14;
const MAGIC = Buffer.from('TSBACKUP2\n');
/** The form before it, where the database was not packed. It is read as before. */
const MAGIC_1 = Buffer.from('TSBACKUP1\n');
const HEAD = MAGIC.length + 8 + 12; // magic, key check, nonce
const TAG = 16;
const CHUNK = 1 << 20;
const NAME = /^square-(\d{8}T\d{6}\d{3}Z)\.tsbk$/;
// AES-GCM's own limit is 64 GB for one message; stay well under it.
const MAX_BYTES = 60e9;

export interface BackupInfo {
  file: string;
  at: number;
  bytes: number;
}

export const backupDir = (dataDir: string) => path.join(dataDir, 'backups');

/** What dataFolderProblem looks at on disk; tests give their own. */
export interface PlaceIo {
  /** Where a link points, or null when the path is not a link. */
  readlink(p: string): string | null;
  exists(p: string): boolean;
  /** A file's text, or null. */
  read(p: string): string | null;
}
const diskIo: PlaceIo = {
  readlink: (p) => {
    try {
      return fs.readlinkSync(p);
    } catch {
      return null;
    }
  },
  exists: (p) => fs.existsSync(p),
  read: (p) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  },
};
const INSTALLER_MARK = '# Made by the TensorSquare installer.';

/**
 * Why a data folder cannot be used, or null when it can: the same rules, in the same order and words, as
 * data_folder_problem in install.sh, uninstall.sh and bin/tensorsquare (test/install-places.test.ts holds one list of
 * cases against both). A plain full path only; links followed first; not TensorSquare's own folder or anything in it but
 * <that folder>/data; not holding it, the home folder, the service files or the command; not inside another
 * TensorSquare. TensorSquare runs on Linux: on another system (a test desk) the caller skips this.
 */
export function dataFolderProblem(data: string, tsHome: string, o: { home?: string; unitDir?: string; io?: PlaceIo } = {}): string | null {
  const io = o.io ?? diskIo, P = path.posix;
  const home = o.home ?? process.env.HOME ?? '';
  const unitDir = o.unitDir ?? P.join(process.env.XDG_CONFIG_HOME || P.join(home, '.config'), 'systemd', 'user');
  const plain = (p: string) => /^\/[A-Za-z0-9._/-]*$/.test(p) && !`${p}/`.includes('//') && !`${p}/`.includes('/./') && !`${p}/`.includes('/../');
  // As readlink -m: every link on the way followed, whether or not the end exists.
  const canon = (p: string, depth = 0): string => {
    let cur = '/';
    for (const part of p.split('/').filter(Boolean)) {
      const next = P.join(cur, part);
      const to = depth < 40 ? io.readlink(next) : null;
      cur = to === null ? next : canon(P.resolve(cur, to), depth + 1);
    }
    return P.normalize(cur);
  };
  const within = (a: string, b: string) => `${a}/`.startsWith(`${b}/`);
  if (!plain(data)) return 'only letters, numbers, dots, dashes, underscores and slashes can be in its path, and it must be a full path with no . or .. in it';
  const d = canon(data), h = canon(tsHome);
  if (d === `${h}/data`) return null;
  if (d === h) return "it is TensorSquare's own folder";
  if (within(d, h)) return `it is inside TensorSquare's own folder ${h}, where only ${h}/data may hold data`;
  if (within(h, d)) return `it holds TensorSquare's own folder ${h}`;
  if (within(canon(home), d)) return 'it is your home folder, or holds it';
  for (const a of [canon(unitDir), canon(P.join(home, '.local', 'bin'))]) {
    if (within(d, a)) return `it is inside ${a}`;
    if (within(a, d)) return `it holds ${a}`;
  }
  for (let a = P.dirname(d); a !== '/'; a = P.dirname(a)) {
    if (io.exists(P.join(a, 'square.db')) || io.read(P.join(a, 'config.env'))?.includes(INSTALLER_MARK)) return `it is inside ${a}, which belongs to another TensorSquare`;
  }
  return null;
}
export const keyPath = (dataDir: string) => path.join(dataDir, 'keys', 'backup.key');
export const erasedPath = (dataDir: string) => path.join(dataDir, 'erased.list');

const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace('.', '');
const atOf = (s: string) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}.${s.slice(15, 18)}Z`);

/** Makes the key once (32 random bytes, only this user can read it). Never replaces one. */
export function ensureKey(keyFile: string): void {
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(keyFile, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

function readKey(keyFile: string): Buffer {
  let st: fs.Stats;
  try {
    st = fs.statSync(keyFile);
  } catch {
    throw new UserError(`The backup key is not at ${keyFile}. Without it no backup can be read.`);
  }
  // Windows has no such modes; TensorSquare runs on Linux, and the tests also run on a Windows desk.
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) throw new UserError(`Other users can read the backup key. Fix it with: chmod 600 ${keyFile}`);
  const hex = fs.readFileSync(keyFile, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new UserError(`${keyFile} is not a backup key.`);
  return Buffer.from(hex, 'hex');
}

const keyCheck = (key: Buffer) => createHmac('sha256', key).update('tensorsquare backup key').digest().subarray(0, 8);

/**
 * The digests on the erased list: a letter for what kind, then a SHA-256. TensorBank's t: (a passage's text), r: (where
 * it came from) and f: (a fact); c: and s: (a token switched off, a browser signed out); b: (a person taken off the block
 * page). Any one letter is let through, so a kind added later is never dropped on the way.
 */
const ERASED = /^([a-z]:)?[0-9a-f]{64}$/;

/** A copy of the erased list kept beside the backups, so copying the backups folder copies the list with them. */
export const backupsErasedPath = (dataDir: string) => path.join(backupDir(dataDir), 'erased.list');

/**
 * Which installation a database belongs to: a random id made once and kept in the database, so every backup carries
 * it. The erased list keeps one part per installation, named on its first line. Only that part is ever applied to a
 * backup of that installation: another installation's records are never touched by it.
 */
export function installationId(raw: DatabaseSync): string {
  raw.exec('CREATE TABLE IF NOT EXISTS installation(id TEXT PRIMARY KEY) STRICT');
  const r = raw.prepare('SELECT id FROM installation LIMIT 1').get();
  if (r) return String(r.id);
  const id = randomBytes(16).toString('hex');
  raw.prepare('INSERT INTO installation(id) VALUES(?)').run(id);
  return id;
}

/**
 * An installation and the moment from which its history is whole. A recovery that could not trust its history starts a
 * new one ("since" a random mark, kept in the database): a backup made before that mark is never trusted again, because
 * nothing recorded what was shut or forgotten between it and the recovery. "start" means whole from the beginning.
 */
export interface Ident {
  id: string;
  since: string;
}
function identity(raw: DatabaseSync): Ident | null {
  if (!hasTable(raw, 'installation')) return null;
  const id = String(raw.prepare('SELECT id FROM installation LIMIT 1').get()?.id ?? '');
  if (!id) return null;
  const since = hasTable(raw, 'installation_history') ? String(raw.prepare('SELECT since FROM installation_history LIMIT 1').get()?.since ?? 'start') : 'start';
  return { id, since };
}
/** Marks the history of this installation as whole only from now on. */
function newHistory(raw: DatabaseSync): string {
  const since = randomBytes(8).toString('hex');
  raw.exec('CREATE TABLE IF NOT EXISTS installation_history(since TEXT NOT NULL) STRICT');
  raw.exec('DELETE FROM installation_history');
  raw.prepare('INSERT INTO installation_history(since) VALUES(?)').run(since);
  return since;
}
/** The installation a database names, without changing it; null when it names none or cannot be read. */
function identOf(file: string): Ident | null {
  if (!fs.existsSync(file)) return null;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return identity(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * One installation's part of an erased list. On disk:
 *   # installation <id> since <start or mark>
 *   <one digest a line>
 *   # end <how many digests>
 * A part whose closing line is missing, or whose count does not match, was cut short: what it holds is still applied
 * (erasing more of the same installation is safe), but it is never trusted as the whole history.
 */
interface Section {
  id: string | null;
  since: string;
  entries: Set<string>;
  whole: boolean;
}
const HEADER = /^# installation ([0-9a-f]{32})(?: since (start|[0-9a-f]{16}))?$/;
const END = /^# end (\d+)$/;

function parseList(text: string): Section[] {
  const out: Section[] = [];
  let cur: Section | null = null;
  for (const line of text.split('\n')) {
    const h = HEADER.exec(line);
    if (h) {
      // A part from before parts had a "since" has no closing line either, so it is never whole.
      cur = { id: h[1]!, since: h[2] ?? 'start', entries: new Set(), whole: false };
      out.push(cur);
      continue;
    }
    const e = END.exec(line);
    if (e) {
      if (cur && cur.id) cur.whole = Number(e[1]) === cur.entries.size;
      cur = null;
      continue;
    }
    if (!ERASED.test(line)) continue;
    // Digests under no name belong to no installation: they are kept, and never applied.
    if (!cur) out.push((cur = { id: null, since: 'start', entries: new Set(), whole: false }));
    cur.entries.add(line);
  }
  // The same installation twice in one list is not a list this app wrote: its parts are joined, and not trusted.
  const by = new Map<string | null, Section>();
  for (const x of out) {
    const had = by.get(x.id);
    if (!had) by.set(x.id, x);
    else by.set(x.id, { ...had, entries: new Set([...had.entries, ...x.entries]), whole: false });
  }
  return [...by.values()].filter((x) => x.id || x.entries.size);
}
function readSections(file: string): Section[] | null {
  try {
    return parseList(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
function listText(parts: Section[]): string {
  return parts
    .map((p) => {
      const lines = [...p.entries];
      if (!p.id) return lines.map((l) => `${l}\n`).join('');
      // A part this app did not write whole stays as it came: no closing line is made up for it.
      return `# installation ${p.id} since ${p.since}\n${lines.map((l) => `${l}\n`).join('')}${p.whole ? `# end ${lines.length}\n` : ''}`;
    })
    .join('');
}

/** Digests of what the owner erased, one per line. Brought up to date at every backup and restore, and by the app the moment something is forgotten (recordErased). */
export function readErased(dataDir: string): Set<string> {
  return new Set((readSections(erasedPath(dataDir)) ?? []).flatMap((p) => [...p.entries]));
}

/** Writes the list whole, in the data folder and beside the backups. */
function writeList(dataDir: string, parts: Section[]): void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const text = listText(parts);
  writeWhole(erasedPath(dataDir), text);
  if (fs.existsSync(backupDir(dataDir))) writeWhole(backupsErasedPath(dataDir), text);
}

/**
 * Writes a whole file so that it is either the old one or the new one, never half. The copy is made under a new name
 * of this process alone (<name>.<pid>.tmp, made exclusively), so no file of anyone else's is ever overwritten; one a
 * dead process left is taken away by clearAbandoned.
 */
function writeWhole(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fsyncDir(path.dirname(file));
}
/** The working copies writeWhole leaves when its process dies, next to these files. */
const LEFT = /^(erased\.list|\.pinned|journal\.json|staging)\.(\d+)\.tmp$/;

/**
 * Adds digests to this installation's part of the erased list, on disk before this returns, and refreshes the copy
 * beside the backups. Call it when the owner forgets something. Parts of other installations are kept as they are.
 * The list is made even when there is nothing on it yet, so a missing list always means it was lost (see restoreBackup).
 */
export function recordErased(dataDir: string, hashes: Iterable<string>, ident?: Ident): void {
  const parts = readSections(erasedPath(dataDir)) ?? [];
  const add = [...new Set(hashes)].filter((h) => ERASED.test(h));
  // The installation of the database beside the list; given by a backup, read here otherwise.
  const want = ident ?? identOf(path.join(dataDir, 'square.db'));
  let mine = want ? parts.find((p) => p.id === want.id) : parts.length === 1 ? parts[0] : parts.find((p) => !p.id);
  if (!mine) parts.push((mine = { id: want?.id ?? null, since: want?.since ?? 'start', entries: new Set(), whole: !!want }));
  if (want) Object.assign(mine, { since: want.since, whole: true });
  for (const h of add) mine.entries.add(h);
  writeList(dataDir, parts);
}

const hasTable = (db: DatabaseSync, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
/** All that has to stay gone, as this database knows it: what was forgotten, who was shut out, and every key that was taken away, whoever took it. */
const erasedIn = (db: DatabaseSync): string[] => [...(hasTable(db, 'bank_erased') ? db.prepare('SELECT hash FROM bank_erased').all().map((r) => String(r.hash)) : []), ...(hasTable(db, 'connections') ? db.prepare('SELECT token_hash FROM connections WHERE revoked IS NOT NULL').all().map((r) => `c:${sha(String(r.token_hash))}`) : [])];
/** Writes that down, in the database and beside it, on disk before this returns. Whatever forgets something or shuts somebody out ends here, so that a restore on a new disk knows it too. */
export function keepGone(db: Db, marks: string[] = []): void {
  db.tx(() => marks.forEach((h) => db.run('INSERT OR IGNORE INTO bank_erased(hash, at) VALUES(?, ?)', h, Date.now())));
  if (db.file !== ':memory:') recordErased(path.dirname(db.file), erasedIn(db.raw));
}

/** Files under files/, as paths relative to the data folder. Half-written files (".name.tmp") are left out. */
function listFiles(dataDir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dataDir, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(r);
    }
  };
  if (fs.existsSync(path.join(dataDir, 'files'))) walk('files');
  return out.sort();
}

/** Only names a backup may hold: the database, or a plain path under files/. */
function safeName(name: unknown): string {
  if (typeof name !== 'string' || name.length > 500) throw new UserError('This backup holds a name that is not allowed.');
  if (name === 'square.db') return name;
  const parts = name.split('/');
  if (parts[0] !== 'files' || parts.length < 2 || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) {
    throw new UserError('This backup holds a name that is not allowed.');
  }
  return name;
}

/** Whether a process is alive (one of another user counts as alive). */
function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    return process.kill(pid, 0);
  } catch (k) {
    return (k as NodeJS.ErrnoException).code === 'EPERM';
  }
}
/** The other living process that holds a lock, or null. */
function holder(file: string): number | null {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return pid !== process.pid && alive(pid) ? pid : null;
}

/** A lock that a dead process cannot hold. */
function lock(file: string): () => void {
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (holder(file)) throw new UserError('A backup or restore is already running. Try again when it has finished.', 409);
      fs.rmSync(file, { force: true });
    }
  }
  throw new UserError('Could not take the backup lock.');
}

class Sealer {
  private readonly fh: FileHandle;
  private readonly cipher;
  private pos: number;
  bytes = 0;
  constructor(fh: FileHandle, key: Buffer, header: Buffer) {
    this.fh = fh;
    this.cipher = createCipheriv('aes-256-gcm', key, header.subarray(MAGIC.length + 8));
    this.cipher.setAAD(header);
    this.pos = header.length;
  }
  async write(plain: Buffer): Promise<void> {
    this.bytes += plain.length;
    if (this.bytes > MAX_BYTES) throw new UserError('The data is too large for one backup (over 60 GB).');
    const c = this.cipher.update(plain);
    await this.fh.write(c, 0, c.length, this.pos);
    this.pos += c.length;
  }
  /** `packed`: the body comes in pieces, each packed by itself and led by its length. `size` is what it is when unpacked. */
  async entry(name: string, size: number, packed = false): Promise<void> {
    const meta = Buffer.from(JSON.stringify({ name, size, ...(packed ? { packed } : {}) }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(meta.length);
    await this.write(Buffer.concat([len, meta]));
  }
  async close(): Promise<void> {
    const rest = Buffer.concat([this.cipher.final(), this.cipher.getAuthTag()]);
    await this.fh.write(rest, 0, rest.length, this.pos);
    await this.fh.sync();
  }
}

/** Streams one file into the backup and returns its SHA-256. A file that changes size while read fails the backup. The database is mostly text, so it is packed; recordings and pictures are already. */
async function addFile(s: Sealer, abs: string, name: string, packed = false): Promise<string> {
  const fh = await fs.promises.open(abs, 'r');
  try {
    const size = (await fh.stat()).size;
    await s.entry(name, size, packed);
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(CHUNK);
    let done = 0;
    while (done < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - done), done);
      if (bytesRead === 0) throw new UserError(`${name} got shorter while it was being backed up. Try again.`);
      const part = buf.subarray(0, bytesRead);
      h.update(part);
      if (packed) {
        const z = zlib.zstdCompressSync(part), len = Buffer.alloc(4);
        len.writeUInt32BE(z.length);
        await s.write(Buffer.concat([len, z]));
      } else await s.write(part);
      done += bytesRead;
    }
    return h.digest('hex');
  } finally {
    await fh.close();
  }
}

/** Reads a sealed backup one entry at a time. Nothing in it is trusted until finish() has checked the seal. */
class Opener {
  private readonly fh: FileHandle;
  private readonly decipher;
  private pos = HEAD;
  private readonly end: number;
  private buf = Buffer.alloc(0);
  private constructor(fh: FileHandle, key: Buffer, header: Buffer, size: number) {
    this.fh = fh;
    this.decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length + 8));
    this.decipher.setAAD(header);
    this.end = size - TAG;
  }
  static async open(file: string, key: Buffer): Promise<Opener> {
    const fh = await fs.promises.open(file, 'r');
    try {
      const size = (await fh.stat()).size;
      const header = Buffer.alloc(HEAD);
      await fh.read(header, 0, HEAD, 0);
      if (size < HEAD + TAG || ![MAGIC, MAGIC_1].some((m) => header.subarray(0, m.length).equals(m))) throw new UserError(`${path.basename(file)} is not a TensorSquare backup.`);
      if (!header.subarray(MAGIC.length, MAGIC.length + 8).equals(keyCheck(key))) throw new UserError('This backup was made with a different key.');
      const tag = Buffer.alloc(TAG);
      await fh.read(tag, 0, TAG, size - TAG);
      const o = new Opener(fh, key, header, size);
      o.decipher.setAuthTag(tag);
      return o;
    } catch (e) {
      await fh.close();
      throw e;
    }
  }
  private async fill(n: number): Promise<void> {
    while (this.buf.length < n) {
      if (this.pos >= this.end) throw new UserError('This backup is cut short.');
      const len = Math.min(CHUNK, this.end - this.pos);
      const b = Buffer.allocUnsafe(len);
      const { bytesRead } = await this.fh.read(b, 0, len, this.pos);
      if (bytesRead !== len) throw new UserError('This backup could not be read whole.');
      this.pos += len;
      this.buf = this.buf.length ? Buffer.concat([this.buf, this.decipher.update(b)]) : this.decipher.update(b);
    }
  }
  private async take(n: number): Promise<Buffer> {
    await this.fill(n);
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  /** The next entry's name and size, or null at the end. */
  async next(): Promise<{ name: string; size: number; packed: boolean } | { end: true; files: number; at: number } | null> {
    if (this.buf.length === 0 && this.pos >= this.end) return null;
    const len = (await this.take(4)).readUInt32BE(0);
    if (len > 65_536) throw new UserError('This backup is damaged.');
    let meta: any;
    try {
      meta = JSON.parse((await this.take(len)).toString('utf8'));
    } catch {
      throw new UserError('This backup is damaged.');
    }
    if (meta?.end === true) return { end: true, files: Number(meta.files), at: Number(meta.at) };
    if (!Number.isSafeInteger(meta?.size) || meta.size < 0) throw new UserError('This backup is damaged.');
    return { name: safeName(meta.name), size: meta.size, packed: meta.packed === true };
  }
  async body(size: number, packed: boolean, sink: (b: Buffer) => Promise<void> | void): Promise<void> {
    let left = size;
    while (packed && left > 0) {
      const len = (await this.take(4)).readUInt32BE(0);
      if (len > 2 * CHUNK) throw new UserError('This backup is damaged.');
      let b: Buffer;
      try {
        b = zlib.zstdDecompressSync(await this.take(len), { maxOutputLength: CHUNK });
      } catch (e) {
        throw e instanceof UserError ? e : new UserError('This backup is damaged.');
      }
      if (!b.length || b.length > left) throw new UserError('This backup is damaged.');
      await sink(b);
      left -= b.length;
    }
    while (left > 0) {
      if (this.buf.length === 0) await this.fill(1);
      const k = Math.min(left, this.buf.length);
      await sink(this.buf.subarray(0, k));
      this.buf = this.buf.subarray(k);
      left -= k;
    }
  }
  /** Checks the seal. Throws if one byte of the file was changed, or if anything follows the end. */
  async finish(): Promise<void> {
    try {
      if (this.buf.length || this.pos < this.end) throw new UserError('This backup has extra data after its end.');
      this.decipher.final();
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw new UserError('This backup has been changed or damaged since it was made. It cannot be used.');
    } finally {
      await this.fh.close();
    }
  }
  async close(): Promise<void> {
    await this.fh.close().catch(() => undefined);
  }
}

/**
 * A working folder of this run alone, under the data folder's own .restore/ (never beside a backup, never /tmp): made
 * new, with the process id in its name so a later start knows whether its maker is still alive (see clearAbandoned).
 * The caller takes it away whole when done, also after a failure: nothing else was ever in it.
 */
function privateDir(dataDir: string): string {
  const w = path.join(dataDir, '.restore');
  fs.mkdirSync(w, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(path.join(w, `check-${process.pid}-`));
}

/**
 * Opens a backup, writes every entry into `outDir`, checks the seal and the database, and returns what it held.
 * With outDir null the bodies are only hashed: the read-back check. The database is still opened to check it, so it
 * is written for a moment into `checkDir`, a private folder (privateDir). `same`: the file the database was copied from
 * a moment ago. When what comes back has its digest, that file is what is in there, and it is checked where it lies.
 */
async function unpack(file: string, key: Buffer, outDir: string | null, checkDir?: string, same?: { file: string; sha: string }): Promise<{ files: Map<string, string>; at: number }> {
  if (!outDir && !checkDir && !same) throw new Error('unpack: a check needs a private folder.');
  return unpackInto(file, key, outDir, outDir || same ? null : path.join(checkDir!, 'check.db'), same);
}

async function unpackInto(file: string, key: Buffer, outDir: string | null, checkFile: string | null, same?: { file: string; sha: string }): Promise<{ files: Map<string, string>; at: number }> {
  const o = await Opener.open(file, key);
  const files = new Map<string, string>();
  let end: { files: number; at: number } | null = null;
  try {
    for (let e = await o.next(); e; e = await o.next()) {
      if ('end' in e) {
        end = e;
        break;
      }
      if (files.has(e.name)) throw new UserError('This backup holds the same file twice.');
      const h = createHash('sha256');
      let fh: FileHandle | null = null;
      const target = outDir ? path.join(outDir, e.name) : e.name === 'square.db' ? checkFile : null;
      if (target) {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fh = await fs.promises.open(target, 'wx', 0o600);
      }
      try {
        await o.body(e.size, e.packed, async (b) => {
          h.update(b);
          if (fh) await fh.write(b);
        });
        if (fh) await fh.sync();
      } finally {
        await fh?.close();
      }
      files.set(e.name, h.digest('hex'));
    }
    if (!end) throw new UserError('This backup is cut short.');
    if (end.files !== files.size) throw new UserError('This backup is missing files.');
    await o.finish();
  } catch (e) {
    await o.close();
    throw e;
  }
  if (!files.has('square.db')) throw new UserError('This backup holds no database.');
  if (same && files.get('square.db') !== same.sha) throw new UserError('The backup did not read back the same. It was not kept.');
  await checkDatabase(outDir ? path.join(outDir, 'square.db') : same ? same.file : checkFile!);
  return { files, at: end.at };
}

async function checkDatabase(file: string): Promise<void> {
  const r = await aside(file, 'PRAGMA integrity_check').catch((e) => {
    if (e?.code === 'ERR_SQLITE_ERROR') return [];
    throw e;
  });
  if (r.length !== 1 || Object.values(r[0]!)[0] !== 'ok') throw new UserError('The database in this backup is damaged.');
}

/**
 * One backup: a consistent copy of the database, then files/, sealed into backups/square-<time>.tsbk.part. It is
 * read back whole and checked (seal, every file's hash, the database's own check) before it is renamed and counts.
 * Then only the newest KEEP are kept (tooMany). `db` is the running app's connection, or any open connection to square.db.
 */
export async function runBackup(db: Pick<Db, 'raw'>, dataDir: string, keyFile: string): Promise<BackupInfo> {
  ensureKey(keyFile);
  const key = readKey(keyFile);
  const dir = backupDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const unlock = lock(path.join(dir, '.lock'));
  const at = Date.now();
  const final = path.join(dir, `square-${stamp(at)}.tsbk`);
  const part = `${final}.part`;
  let made = false;
  const priv = privateDir(dataDir);
  const snap = path.join(priv, 'snapshot.db');
  try {
    // The erased list, and its copy beside the backups, are brought up to date first, so they are never older than a backup.
    installationId(db.raw);
    recordErased(dataDir, erasedIn(db.raw), identity(db.raw)!);
    // VACUUM INTO reads one consistent moment, even while the app keeps writing. The copy lives for a second and is thrown away.
    await aside(path.join(dataDir, 'square.db'), `VACUUM INTO '${snap.replace(/'/g, "''")}'`);
    // Files are written whole and then renamed, before their row exists, so every file the copy names is complete.
    const snapDb = new DatabaseSync(snap, { readOnly: true });
    let wanted: Map<string, string>;
    try {
      wanted = new Map(hasTable(snapDb, 'files') ? snapDb.prepare('SELECT id, sha FROM files').all().map((r) => [`files/${r.id}`, String(r.sha)]) : []);
    } finally {
      snapDb.close();
    }
    const header = Buffer.concat([MAGIC, keyCheck(key), randomBytes(12)]);
    const fh = await fs.promises.open(part, 'wx', 0o600);
    made = true;
    const written = new Map<string, string>();
    try {
      await fh.write(header, 0, header.length, 0);
      const s = new Sealer(fh, key, header);
      written.set('square.db', await addFile(s, snap, 'square.db', true));
      for (const rel of listFiles(dataDir)) {
        try {
          written.set(rel, await addFile(s, path.join(dataDir, rel), rel));
        } catch (e) {
          // Removed by the owner since the copy was taken: then the copy does not name it either, or we fail below.
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
      for (const [rel, sha] of wanted) {
        if (written.get(rel) !== sha) throw new UserError(`${rel} is missing or changed, so this backup would not be whole. Try again in a minute.`);
      }
      const end = Buffer.from(JSON.stringify({ end: true, files: written.size, at }));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(end.length);
      await s.write(Buffer.concat([len, end]));
      await s.close();
    } finally {
      await fh.close();
    }
    // Read back: it counts only if it opens with the key and holds exactly what was written.
    const back = await unpack(part, key, null, undefined, { file: snap, sha: written.get('square.db')! });
    if (back.files.size !== written.size || [...written].some(([n, h]) => back.files.get(n) !== h)) throw new UserError('The backup did not read back the same. It was not kept.');
    fs.renameSync(part, final);
    fsyncDir(dir);
    for (const old of tooMany(dataDir, final, at)) fs.rmSync(old, { force: true });
    return { file: final, at, bytes: fs.statSync(final).size };
  } finally {
    fs.rmSync(priv, { recursive: true, force: true });
    if (made) fs.rmSync(part, { force: true });
    unlock();
  }
}

/** The backups a change of version may still need, by name, one a line. The change takes this away when it is over (bin/recover.sh). */
const pinsPath = (dataDir: string) => path.join(backupDir(dataDir), '.pinned');
const pins = (dataDir: string): string[] => {
  try {
    return fs.readFileSync(pinsPath(dataDir), 'utf8').split('\n').filter((n) => NAME.test(n));
  } catch {
    return [];
  }
};
/** Keeps one backup out of the clearing away, on disk before this returns. */
export function pinBackup(dataDir: string, file: string): void {
  writeWhole(pinsPath(dataDir), `${[...new Set([...pins(dataDir), path.basename(file)])].join('\n')}\n`);
}
/** Which backups go: all but the newest KEEP, and never the one that was just made or one that is pinned. A clock can have run ahead: what is dated after now was made before it was put right, so it counts as old. */
function tooMany(dataDir: string, made: string, now: number): string[] {
  const stay = new Set([made, ...pins(dataDir).map((n) => path.join(backupDir(dataDir), n))]), age = (b: BackupInfo) => (b.at > now ? 0 : b.at);
  return listBackups(dataDir).filter((b) => !stay.has(b.file)).sort((a, b) => age(b) - age(a) || b.at - a.at).slice(KEEP - 1).map((b) => b.file);
}

/** When it was made, as far as its name can be believed: one that is dated after now was made before the clock was put right, so nobody may take it for the newest. A clock that is only just set back counts as right. */
const SLACK = 10 * 60_000;
/** Finished backups, newest first. */
export function listBackups(dataDir: string): BackupInfo[] {
  const soon = Date.now() + SLACK;
  let names: string[];
  try {
    names = fs.readdirSync(backupDir(dataDir));
  } catch {
    return [];
  }
  return names
    .map((n) => ({ n, m: NAME.exec(n) }))
    .filter((x) => x.m)
    .map((x) => {
      const file = path.join(backupDir(dataDir), x.n);
      return { file, at: atOf(x.m![1]!), bytes: fs.statSync(file).size };
    })
    .sort((a, b) => +(a.at > soon) - +(b.at > soon) || b.at - a.at);
}

/** Checks one backup without restoring it. Writes only into a private folder of `dataDir`, taken away afterwards. */
export async function verifyBackup(file: string, keyFile: string, dataDir: string): Promise<{ files: number; at: number }> {
  const key = readKey(keyFile);
  const priv = privateDir(dataDir);
  try {
    const r = await unpack(file, key, null, priv);
    return { files: r.files.size, at: r.at };
  } finally {
    fs.rmSync(priv, { recursive: true, force: true });
  }
}

/** A rename is on disk only once its folder is. (Windows cannot open a folder this way; it is only a test desk.) */
function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** What the data being replaced knows that the backup cannot: read from the live database before it is moved aside. */
interface Since {
  /** The installation the live database belongs to, and since when its history is whole, if it names one. */
  id: string | null;
  since: string;
  erased: Set<string>;
  /** Token digests switched off there. */
  revoked: string[];
  /** Browsers still signed in there; null when there is no live database to ask. */
  sessions: Set<string> | null;
  /** Helper runs of the last 48 hours, so the day's limit is not handed out twice. */
  helpers: Record<string, unknown>[];
  /** What the owner closed there: what agents may do, which projects no post uses or nothing is saved from, which ones are linked (null: nobody knows), and what may never be said. */
  rights: Partial<Rights> | null;
  projects: Record<string, unknown>[];
  links: Set<string> | null;
  never: string;
}
const NOTHING = { erased: new Set<string>(), revoked: [], sessions: null, rights: null, projects: [], links: null, never: '' };

const HELPER_WINDOW = 48 * 3_600_000;

function readSince(dataDir: string): Since {
  const out: Since = { ...NOTHING, id: null, since: 'start', erased: new Set(), helpers: [] };
  const file = path.join(dataDir, 'square.db');
  if (!fs.existsSync(file)) return out;
  let live: DatabaseSync;
  try {
    live = new DatabaseSync(file, { readOnly: true });
  } catch {
    return out; // damaged: the lists alone
  }
  try {
    const ident = identity(live);
    if (ident) Object.assign(out, ident);
    for (const h of erasedIn(live)) out.erased.add(h);
    if (hasTable(live, 'connections')) out.revoked = live.prepare('SELECT token_hash FROM connections WHERE revoked IS NOT NULL').all().map((r) => String(r.token_hash));
    if (hasTable(live, 'sessions')) out.sessions = new Set(live.prepare('SELECT hash FROM sessions').all().map((r) => String(r.hash)));
    const said = (k: string) => JSON.parse(String(live.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? 'null'));
    if (hasTable(live, 'settings')) Object.assign(out, { rights: said('agentRights'), never: said('neverSay') ?? '' });
    if (hasTable(live, 'bank_projects')) Object.assign(out, { projects: live.prepare('SELECT key, shareable, saving_paused FROM bank_projects').all(), links: new Set(live.prepare('SELECT a, b FROM bank_links').all().map((r) => `${r.a} ${r.b}`)) });
    if (hasTable(live, 'helpers')) out.helpers = live.prepare('SELECT id, purpose, ref, machine, thread_id, status, started_at, finished_at, error FROM helpers WHERE started_at > ?').all(Date.now() - HELPER_WINDOW) as Record<string, unknown>[];
  } catch { /* an older or damaged database: what was read so far */ } finally {
    live.close();
  }
  return out;
}

/**
 * Brings the restored copy up to what is known now. Everything on the erased list is forgotten again by TensorBank's
 * own forget, so what was made from it goes the same way it went the first time. The digests are TensorBank's
 * (src/bank/bank.ts): t: a passage's text, r: where it came from, f: a fact. Tokens switched off and browsers signed
 * out since stay that way, and recent helper runs are carried over. On a clean recovery (no history of this backup's
 * installation) nobody's sign-in is trusted: every token is switched off and every browser signed out. The database is opened as the
 * app opens it, so an older backup is brought up to this version, and a backup from a newer version is refused before
 * anything is swapped.
 */
async function bringUpToDate(dbFile: string, erased: Set<string>, since: Since, clean: boolean): Promise<{ removed: number; off: string[]; doors: number; helpers: number; id: string }> {
  const [{ Db }, { migrations }, { Bank, factMark }, { AREAS }] = await Promise.all([import('./core/db.ts'), import('./main.ts'), import('./bank/bank.ts'), import('./catalog.ts')]);
  const db = new Db(dbFile, migrations);
  try {
    const now = Date.now();
    // A backup from before installations had an id gets one now: from here on, this is its history.
    const id = installationId(db.raw);
    // Without a history to trust, the history of this installation is whole only from now on, for good: no backup made
    // before this moment is trusted again, so a second restore cannot open what this one had to shut (see Ident).
    if (clean) newHistory(db.raw);
    // Whatever spends, runs by itself or lets someone in was a choice made at another time. It starts off, and the owner switches it on again.
    const off = Object.entries(SWITCHES).filter(([k]) => db.run(`UPDATE settings SET value = 'false' WHERE key = ? AND value = 'true'`, k).changes).map(([, name]) => name);
    // The Loop's goals have two switches of their own. And what nobody pressed for waits before the owner again: what they changed or forbade after this backup was made is not known here.
    if (db.run('UPDATE aims SET auto = 0 WHERE auto = 1').changes) off.push('Testing without asking (each goal in the Loop has its own switch)');
    if (db.run(`UPDATE settings SET value = '"tell"' WHERE key = 'updates' AND value = '"night"'`).changes) off.push('Installing new versions at night');
    if (db.run('UPDATE aims SET open = 0 WHERE open = 1').changes) off.push('Goals that bots may see');
    if (db.run('UPDATE pieces SET open = 0 WHERE open = 1').changes) off.push('Drafts that bots may read');
    // Nobody may more than look now. And who was kept out of a part, in the backup or in what is replaced by it, stays out: the stricter of the two holds. A single action that had to ask, or was off, is off.
    const may = db.get(`SELECT value FROM settings WHERE key = 'agentRights'`), had = (may ? JSON.parse(may.value) : null) as Partial<Rights> | null, both = [had, since.rights].filter((r) => !!r), out = both.some((r) => r.all === 'none'), all = <T,>(k: 'acts' | 'conns') => both.flatMap((r) => Object.entries(r[k] ?? {}) as [string, T][]);
    const areas = (Object.keys(AREAS) as (keyof typeof AREAS)[]).map((a) => [a, both.some((r) => (r.areas?.[a] ?? r.all) === 'none')] as const).filter(([, x]) => x !== out).map(([a, x]) => [a, x ? 'none' : 'look']), conns = all<string>('conns');
    const less = { all: out ? 'none' : 'look', areas: Object.fromEntries(areas), acts: Object.fromEntries(all<string>('acts').filter(([, v]) => v !== 'do').map(([k]) => [k, 'none'])), conns: Object.fromEntries(conns.map(([k]) => [k, conns.some(([x, v]) => x === k && v === 'none') ? 'none' : 'look'])), word: true };
    if (JSON.stringify(had) !== JSON.stringify(less)) {
      db.run(`INSERT INTO settings(key, value) VALUES('agentRights', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(less));
      off.push('What your agents may do here (they can look)');
    }
    // The same for what else was closed since: a project that no post may use or nothing is saved from, a link that was cut, words that may never go out.
    for (const p of since.projects) db.run('UPDATE bank_projects SET shareable = min(shareable, ?), saving_paused = max(saving_paused, ?) WHERE key = ?', p.shareable as number, p.saving_paused as number, p.key as string);
    const there = new Set(since.projects.map((p) => p.key));
    if (since.links) for (const l of db.all('SELECT a, b FROM bank_links')) if (there.has(l.a) && there.has(l.b) && !since.links.has(`${l.a} ${l.b}`)) db.run('DELETE FROM bank_links WHERE a = ? AND b = ?', l.a, l.b);
    const unsaid = JSON.parse(db.get(`SELECT value FROM settings WHERE key = 'neverSay'`)?.value ?? '""') as string, words = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean), more = words(since.never).filter((x) => !words(unsaid).includes(x));
    if (more.length) db.run(`INSERT INTO settings(key, value) VALUES('neverSay', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify([...words(unsaid), ...more].join(', ')));
    db.run(`UPDATE agent_acts SET state = 'old', input = NULL, full = NULL, more = NULL, ended = ? WHERE state IN ('asks','doing')`, now);
    // The same for what they approved themselves: it may have been taken back, or tested and answered, long ago.
    db.run(`UPDATE ideas SET trial = CASE state WHEN 'queued' THEN ? ELSE trial END, since = ?, state = CASE state WHEN 'queued' THEN 'found' ELSE state END, queued_at = NULL, queued_by = CASE state WHEN 'trying' THEN queued_by END, plan = NULL, knew = NULL, picked = NULL WHERE state IN ('queued','trying')`, JSON.stringify({ note: 'A backup was put back, so this asks you first.' }), now);
    // The same for the website. What was on its way may have arrived, or been taken back since. It is looked at, and nothing goes out by itself.
    db.run(`UPDATE site_items SET at = state, state = 'failed', landed = NULL, error = ? WHERE state IN ('sending','publishing','leaving')`, 'A backup was put back while this was on its way, so it was stopped. Look at your site, then press again.');
    db.run('UPDATE site SET again = 1, speaks = 0, mail_ok = 0');
    db.run(`UPDATE model_tests SET state = 'stopped', error = ? WHERE state = 'running'`, 'A backup was put back while this ran, so it stopped. Go on with it, or start over.');
    db.run('DELETE FROM pairing');
    let doors = 0;
    if (clean) {
      doors += db.run('UPDATE connections SET revoked = ? WHERE revoked IS NULL', now).changes;
      doors += db.run('DELETE FROM sessions').changes;
    } else {
      // Tokens switched off and browsers signed out since then stay that way (c: and s:, a digest of the stored digest).
      const revoked = new Set(since.revoked);
      for (const c of db.all('SELECT id, token_hash FROM connections WHERE revoked IS NULL')) {
        if (revoked.has(c.token_hash) || erased.has(`c:${sha(c.token_hash)}`)) doors += db.run('UPDATE connections SET revoked = ? WHERE id = ?', now, c.id).changes;
      }
      for (const s of db.all('SELECT hash FROM sessions')) {
        const gone = erased.has(`s:${sha(s.hash)}`) || (since.sessions !== null && !since.sessions.has(s.hash));
        if (gone) doors += db.run('DELETE FROM sessions WHERE hash = ?', s.hash).changes;
      }
    }
    // Helper runs the backup does not know of, or knows only as unfinished. One that ran a moment ago still runs in T3 Code, so it is followed on and keeps its place, and nothing starts beside it.
    let helpers = 0;
    db.tx(() => {
      for (const h of since.helpers) {
        helpers += db.run(
          `INSERT INTO helpers(id, purpose, ref, machine, thread_id, status, started_at, finished_at, error) VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, finished_at = excluded.finished_at, error = excluded.error, thread_id = excluded.thread_id WHERE helpers.status = 'running'`,
          h.id as string, h.purpose as string, (h.ref as string) ?? null, (h.machine as string) ?? null, (h.thread_id as string) ?? null,
          h.status as string, h.started_at as number, (h.finished_at as number) ?? null, (h.error as string) ?? null,
        ).changes;
      }
    });
    if (!erased.size) return { removed: 0, off, doors, helpers, id };
    const bank = new Bank(db, { emit() {} });
    db.tx(() => {
      for (const h of erased) db.run('INSERT OR IGNORE INTO bank_erased(hash, at) VALUES(?, ?)', h, now);
    });
    let removed = 0;
    for (const ev of db.all('SELECT id, hash, source, ref FROM bank_evidence')) {
      if (!db.get('SELECT 1 FROM bank_evidence WHERE id = ?', ev.id)) continue; // went with a copy of the same words above
      if (erased.has(`t:${ev.hash}`) || (ev.ref && erased.has(`r:${sha(`${ev.source}:${ev.ref}`)}`))) removed += bank.forget({ evidenceId: ev.id }).removed;
    }
    for (const f of db.all('SELECT id, project, key, subject, statement FROM bank_facts')) {
      if (!db.get('SELECT 1 FROM bank_facts WHERE id = ?', f.id)) continue; // went with its evidence above
      if (erased.has(factMark(f as { project: string; key: string; subject: string; statement: string }))) removed += bank.forget({ factId: f.id }).removed;
    }
    return { removed, off, doors, helpers, id };
  } finally {
    db.close();
  }
}

export interface RestoreResult {
  restoredFrom: string;
  madeAt: number;
  files: number;
  erasedAgain: number;
  /** Tokens and browsers shut out (again). */
  doors: number;
  /** Switches the backup had on, now off until the owner says so. */
  switchedOff: string[];
  /** Where the data that was replaced now sits, until the next restore. */
  previous: string | null;
  /**
   * Nothing here is the history of this backup's installation: no erased list naming it (in the data folder or beside
   * the backup) and no live database of it. Things forgotten after this backup was made may be back, and every token was
   * switched off and every browser signed out. Anything not known counts as clean.
   */
  clean: boolean;
  /** Helper runs of the last 48 hours carried over from the data that was replaced. */
  helpersCarried: number;
  /** Erased lists that belong to another installation: never applied here, kept in before-restore/, named for the owner. */
  foreign: string[];
  /** This finished a restore that had been cut off. */
  resumed: boolean;
}

export interface RestoreOptions {
  /** For tests: called after every step, so a test can cut the restore off at each one. */
  step?: (name: string) => void;
}

/** A restore under way. Every rename is a step [from, to], relative to the data folder; `done` of them are on disk. */
interface Journal {
  v: 2;
  state: 'swapping' | 'swapped';
  from: string;
  at: number;
  files: number;
  erased: number;
  off: string[];
  doors: number;
  clean: boolean;
  helpers: number;
  /** The installation the restored copy belongs to; the erased list is written for it once the copy is in. */
  id: string;
  /** Whether there was anything to keep aside. */
  aside: boolean;
  foreign: string[];
  steps: [string, string][];
  done: number;
}

const SWITCHES: Record<string, string> = { nights: 'Work at night', leftovers: 'Leftovers', stranger: 'The Stranger', loop: 'The Loop', botDoor: 'The bot door' };
const MOVED = ['square.db', 'square.db-wal', 'square.db-shm', 'files'];

/** The app answers on its control socket while it runs (src/control.ts). */
/** Windows has no such files. There it is a named pipe, which only the same user (and an administrator) can write to, named after the data folder. */
export const controlSocket = (dataDir: string) => (process.platform === 'win32' ? `\\\\.\\pipe\\tensorsquare-${createHash('sha256').update(path.resolve(dataDir).toLowerCase()).digest('hex').slice(0, 24)}` : path.join(dataDir, 'run', 'control.sock'));
function appIsRunning(dataDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(controlSocket(dataDir));
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

/** The journal of a restore that was cut off, if there is one. */
export const restoreJournal = (dataDir: string) => path.join(dataDir, '.restore', 'journal.json');

/**
 * Takes away what a restore or a check left when its process died, before anything opens the data: the unpacked copy
 * of a restore that stopped before its journal (it may hold forgotten words in the clear), and private check folders
 * whose process is gone. A restore with a journal is left as it is: running it again finishes it. Throws while another
 * process is restoring into this folder. The app calls this at every start (src/main.ts).
 */
export function clearAbandoned(dataDir: string): void {
  const work = path.join(dataDir, '.restore');
  if (fs.existsSync(work)) {
    if (holder(path.join(work, '.lock'))) throw new UserError('A restore into this data folder is under way. Start TensorSquare when it has finished.', 409);
    if (!fs.existsSync(restoreJournal(dataDir))) {
      fs.rmSync(path.join(work, 'new'), { recursive: true, force: true });
      fs.rmSync(path.join(work, 'staging'), { force: true });
      const old = path.join(work, 'old');
      if (fs.existsSync(old) && !fs.readdirSync(old).length) fs.rmdirSync(old);
    }
    for (const n of fs.readdirSync(work)) {
      const m = /^check-(\d+)-[A-Za-z0-9]{6}$/.exec(n);
      if (m && Number(m[1]) !== process.pid && !alive(Number(m[1]))) fs.rmSync(path.join(work, n), { recursive: true, force: true });
    }
  }
  // Half-written copies of the list, the journal and the stage mark, by their exact names, from processes that are gone.
  for (const d of [dataDir, backupDir(dataDir), work]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(d);
    } catch { /* not there */ }
    for (const n of names) {
      const trial = d === dataDir && /^\.trial-(\d+)-[A-Za-z0-9]{6}$/.exec(n); // a copy a new version was tried on (src/ways.ts)
      if (trial && Number(trial[1]) !== process.pid && !alive(Number(trial[1]))) fs.rmSync(path.join(d, n), { recursive: true, force: true });
      const m = LEFT.exec(n);
      if (m && Number(m[2]) !== process.pid && !alive(Number(m[2]))) fs.rmSync(path.join(d, n), { force: true });
    }
  }
}

/**
 * Restores a backup into `targetDir` (the data folder). The app must be stopped. It unpacks into a new folder beside
 * the data and checks it whole; only then are square.db and files/ swapped, by renames recorded one by one in a
 * journal, so a restore cut off after any step is finished by running it again. keys/, backups/ and the erased list are
 * left where they are, and everything on the erased list is erased again in the restored copy. The erased list is read
 * from the data folder and from beside the backup file; when neither is the history of the backup's installation, this
 * is a clean recovery (see clean).
 */
export async function restoreBackup(file: string, targetDir: string, keyFile: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const cut = opts.step ?? (() => undefined);
  const key = readKey(keyFile);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const work = path.join(targetDir, '.restore');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const unlock = lock(path.join(work, '.lock'));
  try {
    const journal = restoreJournal(targetDir);
    const fresh = path.join(work, 'new'), old = path.join(work, 'old');
    const rel = (p: string) => path.relative(targetDir, p).split(path.sep).join('/');
    const abs = (p: string) => path.join(targetDir, ...p.split('/'));
    const save = (x: Journal) => writeWhole(journal, JSON.stringify(x));
    let j: Journal | null = null;
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(journal, 'utf8');
    } catch { /* no restore was under way */ }
    if (raw !== null) {
      try {
        j = JSON.parse(raw);
      } catch { /* checked below */ }
      if (j?.v !== 2 || !Array.isArray(j.steps) || !Number.isInteger(j.done) || typeof j.id !== 'string' || typeof j.clean !== 'boolean') {
        throw new UserError(`A restore was cut off and its record cannot be read, so nothing was changed. What was there before is in ${old}, the restored copy in ${fresh}.`);
      }
    }
    if (await appIsRunning(targetDir)) throw new UserError('TensorSquare is still running. Stop it first (tensorsquare restore does this for you).', 409);
    const resumed = j !== null;
    if (!j) {
      // Without a journal nothing was moved yet; data left in old/ would be a surprise, so it is never thrown away.
      if (fs.existsSync(old) && fs.readdirSync(old).length) throw new UserError(`${old} holds data from an earlier restore. Move it somewhere else, then run this again.`);
      // Written down first: from here until the journal, new/ holds an unpacked copy in the clear, with what was
      // forgotten since the backup still in it. A failure takes it away below; a process that dies leaves this mark,
      // and the next start (clearAbandoned) or the next restore takes it away before anything else.
      const stage = path.join(work, 'staging');
      writeWhole(stage, JSON.stringify({ pid: process.pid, at: Date.now() }));
      try {
        fs.rmSync(fresh, { recursive: true, force: true });
        fs.mkdirSync(fresh, { mode: 0o700 });
        const r = await unpack(file, key, fresh);
        cut('unpacked');
        // Each list is read in parts, one per installation. Only the part of the backup's own installation is applied to
        // it, and the live database's own list only when it is the same installation. A part of any other installation
        // (or of none) is never applied: its records are not this one's. Sign-ins are kept only when a whole part of the
        // backup's installation, or the live database, holds its history from the same mark as the backup; anything
        // else (no list, a list cut short, a list of another installation, a history started again since) counts as
        // clean, and every door is shut. Nothing is written here: a failed try leaves nothing a second try could trust.
        const b = identOf(path.join(fresh, 'square.db'));
        const since = readSince(targetDir);
        const places = [...new Set([erasedPath(targetDir), path.join(path.dirname(path.resolve(file)), 'erased.list')])];
        const found = places.map((p) => ({ p, parts: readSections(p) ?? [] }));
        const known = new Set([b?.id, since.id].filter((x): x is string => !!x));
        const foreign = found.filter((x) => x.parts.some((p) => !p.id || !known.has(p.id))).map((x) => x.p);
        const own = b ? found.flatMap((x) => x.parts.filter((p) => p.id === b.id)) : [];
        const live = !!b && since.id === b.id;
        const trusted = !!b && !foreign.length && (own.some((p) => p.whole && p.since === b.since) || (live && since.since === b.since));
        const clean = !trusted;
        const erased = new Set([...own.flatMap((p) => [...p.entries]), ...(live ? since.erased : [])]);
        // What the live data says about tokens and browsers is about the live installation only.
        const liveHistory: Since = live ? since : { ...since, ...NOTHING };
        cut('decided');
        const { removed, off, doors, helpers, id } = await bringUpToDate(path.join(fresh, 'square.db'), erased, liveHistory, clean);
        cut('updated');
        await checkDatabase(path.join(fresh, 'square.db'));
        fs.mkdirSync(path.join(fresh, 'files'), { recursive: true, mode: 0o700 });
        fs.rmSync(old, { recursive: true, force: true });
        fs.mkdirSync(old, { mode: 0o700 });
        // The steps, decided once: what is there now goes aside, then the restored copy comes in.
        const had = MOVED.filter((n) => fs.existsSync(path.join(targetDir, n)));
        const coming = MOVED.filter((n) => fs.existsSync(path.join(fresh, n)));
        const steps: [string, string][] = [
          ...had.map((n): [string, string] => [n, rel(path.join(old, n))]),
          ...coming.map((n): [string, string] => [rel(path.join(fresh, n)), n]),
        ];
        j = { v: 2, state: 'swapping', from: path.resolve(file), at: r.at, files: r.files.size - 1, erased: removed, off, doors, clean, helpers, id, aside: had.length > 0, foreign, steps, done: 0 };
        save(j);
      } catch (e) {
        fs.rmSync(fresh, { recursive: true, force: true });
        if (fs.existsSync(old) && !fs.readdirSync(old).length) fs.rmdirSync(old);
        fs.rmSync(stage, { force: true });
        throw e;
      }
      fs.rmSync(stage, { force: true });
      cut('journal');
    }
    const previous = path.join(targetDir, 'before-restore');
    if (j.state === 'swapping') {
      for (let i = j.done; i < j.steps.length; i++) {
        const [a, b] = j.steps[i]!.map(abs) as [string, string];
        // Only the first step not yet recorded can already be on disk: cut off between its rename and its record.
        const already = i === j.done && !fs.existsSync(a) && fs.existsSync(b);
        if (!already) {
          if (!fs.existsSync(a) || fs.existsSync(b)) {
            throw new UserError(`The restore cannot finish by itself: ${j.steps[i]![0]} or ${j.steps[i]![1]} is not where it should be, so nothing more was moved. What was there before is in ${old}, the restored copy in ${fresh}.`);
          }
          fs.renameSync(a, b);
          fsyncDir(path.dirname(a));
          fsyncDir(path.dirname(b));
          cut(`moved ${i}`);
        }
        j.done = i + 1;
        save(j);
        cut(`recorded ${i}`);
      }
      // Before the journal says it is done: the restored database opens and is whole, and its files are all there.
      await checkDatabase(path.join(targetDir, 'square.db'));
      const missing = listFiles(targetDir).length !== j.files;
      if (missing) throw new UserError(`The restored files are not all in ${path.join(targetDir, 'files')}, so the restore was not finished. Run it again.`);
      j.state = 'swapped';
      save(j);
      cut('swapped');
    }
    // Only now, with the restored copy in, is the erased list written: its installation's part, holding all it erased,
    // from the mark its history is whole since. Parts of other installations are not this one's: they go aside, with the
    // data that was replaced (before-restore/erased.list), and are never deleted here.
    const restored = new DatabaseSync(path.join(targetDir, 'square.db'), { readOnly: true });
    let now: string[], ident: Ident;
    try {
      now = erasedIn(restored);
      ident = identity(restored) ?? { id: j.id, since: 'start' };
    } finally {
      restored.close();
    }
    const parts = readSections(erasedPath(targetDir)) ?? [];
    const others = parts.filter((p) => p.id !== ident.id);
    if (others.length) {
      fs.mkdirSync(old, { recursive: true, mode: 0o700 });
      const aside = path.join(old, 'erased.list');
      const had = readSections(aside) ?? [];
      writeWhole(aside, listText([...had, ...others.filter((o) => !had.some((h) => h.id === o.id))]));
    }
    const mine = parts.find((p) => p.id === ident.id);
    writeList(targetDir, [{ id: ident.id, since: ident.since, entries: new Set([...(mine?.entries ?? []), ...now]), whole: true }]);
    cut('listed');
    // The replaced data is kept, once, as before-restore/; the one from the restore before goes then. Nothing to keep, nothing goes.
    if (fs.existsSync(old) && fs.readdirSync(old).length) {
      fs.rmSync(previous, { recursive: true, force: true });
      cut('cleared');
      fs.renameSync(old, previous);
      fsyncDir(targetDir);
      cut('kept');
    }
    fs.rmSync(old, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
    cut('tidied');
    fs.rmSync(journal, { force: true });
    fsyncDir(work);
    return {
      restoredFrom: j.from, madeAt: j.at, files: j.files, erasedAgain: j.erased, doors: j.doors, switchedOff: j.off,
      previous: j.aside && fs.existsSync(previous) ? previous : null, clean: j.clean, helpersCarried: j.helpers, foreign: Array.isArray(j.foreign) ? j.foreign : [], resumed,
    };
  } finally {
    unlock();
  }
}
