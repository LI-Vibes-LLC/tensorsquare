// A copy the owner can keep on another device: one backup and the list of what was forgotten, in one plain tar file. It is as sealed as every backup: without the key it opens for nobody.
import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { sha, UserError } from './core/util.ts';
import { type BackupInfo, backupsErasedPath, keyPath, listBackups } from './backup.ts';

/** The head of one file in a tar: 512 bytes, numbers in octal. */
function head(name: string, size: number, at: number): Buffer {
  const b = Buffer.alloc(512), put = (s: string, from: number) => b.write(s, from, 'ascii');
  put(name, 0); put('0000600\0', 100); put('0000000\0', 108); put('0000000\0', 116); put(`${size.toString(8).padStart(11, '0')}\0`, 124); put(`${Math.floor(at / 1000).toString(8).padStart(11, '0')}\0`, 136);
  b.fill(' ', 148, 156); put('0', 156); put('ustar\0', 257); put('00', 263);
  put(`${[...b].reduce((n, x) => n + x, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return b;
}
/** The very backup with that name. The newest one by its date may be another: the clock can have run ahead when that one was made. */
export function copyOf(dataDir: string, name: string): BackupInfo {
  const b = listBackups(dataDir).find((x) => path.basename(x.file) === name);
  if (!b) throw new UserError('That backup is not here any more. Save a copy once more.', 404);
  return b;
}
/** Sends that backup, or else the newest one. False when the browser went away in the middle: that is no copy. True says that all of it left this machine, not that it arrived. */
export async function sendCopy(res: ServerResponse, dataDir: string, extra: Record<string, string>, name?: string | null): Promise<boolean> {
  let gone = false;
  res.once('close', () => { gone = true; });
  const last = name ? copyOf(dataDir, name) : listBackups(dataDir)[0];
  if (!last) throw new UserError('There is no backup yet.', 404);
  const list = backupsErasedPath(dataDir), files = [last.file, ...(fs.existsSync(list) ? [list] : [])].map((f) => ({ f, name: `tensorsquare-copy/${path.basename(f)}`, size: fs.statSync(f).size }));
  res.writeHead(200, { ...extra, 'content-type': 'application/x-tar', 'content-disposition': `attachment; filename="tensorsquare-copy-${new Date(last.at).toISOString().slice(0, 10)}.tar"`, 'content-length': String(files.reduce((n, x) => n + 512 + Math.ceil(x.size / 512) * 512, 1024)), 'cache-control': 'no-store' });
  for (const x of files) {
    res.write(head(x.name, x.size, last.at));
    for await (const part of fs.createReadStream(x.f, { end: Math.max(0, x.size - 1) })) {
      if (gone) return false;
      if (x.size && !res.write(part)) await new Promise<void>((ok) => { const go = () => (res.off('drain', go), res.off('close', go), ok()); res.once('drain', go); res.once('close', go); });
    }
    if (x.size % 512) res.write(Buffer.alloc(512 - (x.size % 512)));
  }
  if (gone) return false;
  return new Promise((ok) => { res.once('close', () => ok(res.writableFinished)); res.end(Buffer.alloc(1024)); });
}
export const showKey = (dataDir: string): string => {
  try { return fs.readFileSync(keyPath(dataDir), 'utf8').trim(); } catch { throw new UserError('There is no backup key yet. Save a copy first.', 404); }
};
/** Names the key that lies here now, and tells nothing about it. Null: there is none yet. */
export const keyMark = (dataDir: string): string | null => { try { return sha(showKey(dataDir)).slice(0, 12); } catch { return null; } };
