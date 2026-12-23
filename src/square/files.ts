// Recordings, videos and pictures. Files sit in the data folder; the database holds what they are.
import fs from 'node:fs';
import path from 'node:path';
import type { Db, Row } from '../core/db.ts';
import { id, sha, UserError } from '../core/util.ts';

const TYPES: Record<string, { ext: string; max: number }> = {
  'audio/webm': { ext: 'webm', max: 40e6 }, 'audio/mp4': { ext: 'm4a', max: 40e6 }, 'audio/mpeg': { ext: 'mp3', max: 40e6 }, 'audio/wav': { ext: 'wav', max: 80e6 }, 'audio/ogg': { ext: 'ogg', max: 40e6 },
  'video/mp4': { ext: 'mp4', max: 150e6 }, 'video/webm': { ext: 'webm', max: 150e6 },
  'image/png': { ext: 'png', max: 20e6 }, 'image/jpeg': { ext: 'jpg', max: 20e6 }, 'image/svg+xml': { ext: 'svg', max: 2e6 },
};
const cleanType = (m: string) => m.split(';')[0]!.trim().toLowerCase();
export const maxBytes = (mime: string) => TYPES[cleanType(mime)]?.max ?? 0;

/** A drawing that cannot run, load or link to anything. Refused, never repaired. */
export function checkSvg(svg: string): string {
  const s = svg.trim();
  if (!/^<svg[\s>]/i.test(s) || !/<\/svg>$/i.test(s)) throw new UserError('The graphic is not a drawing.');
  if (s.length > 400_000) throw new UserError('The graphic is too large.');
  if (/<\s*(script|foreignobject|iframe|object|embed|image|audio|video|animate|set|handler|link|meta|a)\b/i.test(s) || /<[!?]/.test(s) || /\son[a-z]+\s*=/i.test(s) || /@import|expression\s*\(|javascript:|data:/i.test(s)) throw new UserError('The graphic contains something other than a drawing.');
  for (const m of s.matchAll(/(?:href|src)\s*=\s*["']?([^"'\s>]*)/gi)) if (!m[1]!.startsWith('#')) throw new UserError('The graphic links to something outside.');
  for (const m of s.matchAll(/url\(\s*["']?([^)"']*)/gi)) if (!m[1]!.trim().startsWith('#')) throw new UserError('The graphic loads something from outside.');
  return s;
}

export class Files {
  private readonly db: Db;
  private readonly dir: string;
  constructor(db: Db, dataDir: string) {
    this.db = db;
    this.dir = path.join(dataDir, 'files');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  save(owner: string, name: string, mime: string, data: Buffer): Row {
    const type = cleanType(mime), t = TYPES[type];
    if (!t) throw new UserError('That kind of file is not used here.', 415);
    if (!data.length) throw new UserError('The file is empty.');
    if (data.length > t.max) throw new UserError(`That file is too large (limit ${Math.round(t.max / 1e6)} MB).`, 413);
    if (type === 'image/svg+xml') checkSvg(data.toString('utf8'));
    const fid = `${id('f')}.${t.ext}`;
    const tmp = path.join(this.dir, `.${fid}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path.join(this.dir, fid));
    this.db.run('INSERT INTO files(id, owner, name, mime, bytes, sha, created_at) VALUES(?,?,?,?,?,?,?)', fid, owner, name.slice(0, 120), type, data.length, sha(data), Date.now());
    return this.db.get('SELECT * FROM files WHERE id = ?', fid)!;
  }
  open(fid: string): { row: Row; path: string } {
    const row = this.db.get('SELECT * FROM files WHERE id = ?', fid);
    if (!row) throw new UserError('That file is not here.', 404);
    return { row, path: path.join(this.dir, row.id) };
  }
  /** One file: a recording or video that something newer replaced. */
  drop(fid: string): void {
    if (!this.db.run('DELETE FROM files WHERE id = ?', fid).changes) return;
    fs.rmSync(path.join(this.dir, fid), { force: true });
  }
  remove(owner: string): void {
    for (const f of this.db.all('SELECT id FROM files WHERE owner = ?', owner)) this.drop(f.id);
  }
}
