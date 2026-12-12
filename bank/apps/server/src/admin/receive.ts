import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import { safeErrorText } from '../secrets.js';

// A large upload (a ChatGPT data export, a TensorBank package) received into a private temporary folder, never held in
// memory, within a size: refused by its declared size before anything is read, and stopped as soon as it passes it.
// The caller owns the folder from then on and gives it back with discard() (CQ402-2: admin/uploads.ts, packages.ts).

export type Received =
  | { ok: true; dir: string; file: string; bytes: number }
  | { ok: false; status: 400 | 413 | 415; error: 'octet_stream_required' | 'too_large' | 'upload_failed' | 'empty'; message: string };

export async function receiveToTemp(req: Request, opts: { maxBytes: number; prefix: string; tooLarge: string }): Promise<Received> {
  if (!req.is('application/octet-stream')) return { ok: false, status: 415, error: 'octet_stream_required', message: 'Send the file as application/octet-stream.' };
  if (Number(req.headers['content-length'] ?? 0) > opts.maxBytes) return { ok: false, status: 413, error: 'too_large', message: opts.tooLarge };
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), opts.prefix));
  const file = path.join(dir, `${randomBytes(8).toString('hex')}.upload`);
  let n = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      n += chunk.length;
      done(n > opts.maxBytes ? new Error('too_large') : null, chunk);
    },
  });
  try {
    await pipeline(req, cap, fs.createWriteStream(file, { mode: 0o600 }));
  } catch (err) {
    discard(dir);
    const tooLarge = err instanceof Error && err.message === 'too_large';
    return tooLarge ? { ok: false, status: 413, error: 'too_large', message: opts.tooLarge } : { ok: false, status: 400, error: 'upload_failed', message: 'The upload was interrupted. Try again.' };
  }
  if (n === 0) {
    discard(dir);
    return { ok: false, status: 400, error: 'empty', message: 'The file is empty.' };
  }
  return { ok: true, dir, file, bytes: n };
}

/** Removes a received upload's folder; a failure to is logged, never thrown (QC350-4). */
export function discard(dir: string): void {
  fs.promises.rm(dir, { recursive: true, force: true }).catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'upload folder not removed', error: safeErrorText(err) })));
}
