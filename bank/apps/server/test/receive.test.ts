import fs from 'node:fs';
import os from 'node:os';
import { Readable } from 'node:stream';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { discard, receiveToTemp } from '../src/admin/receive.js';

// The shared upload receiver (CQ402-2, CQ403-1): what it returns, and that it leaves no folder behind when it refuses.

let n = 0;
/** An upload request: these chunks (an Error ends the stream with it), declared as `declared` bytes. */
function upload(chunks: (string | Error)[], opts: { declared?: number; type?: string } = {}): { req: Request; prefix: string } {
  const prefix = `tb-rcvtest-${process.pid}-${++n}-`;
  let i = 0;
  const req = new Readable({
    read() {
      const c = chunks[i++];
      if (c === undefined) this.push(null);
      else if (c instanceof Error) this.destroy(c);
      else this.push(Buffer.from(c));
    },
  }) as unknown as Request & Readable;
  Object.assign(req, {
    headers: { 'content-length': String(opts.declared ?? 0) },
    is: (t: string) => ((opts.type ?? 'application/octet-stream') === t ? t : false),
  });
  return { req, prefix };
}

const left = (prefix: string) => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(prefix));
const settle = () => new Promise((r) => setTimeout(r, 50));

describe('receiveToTemp', () => {
  it('keeps a whole upload in a private file, and gives the folder back on discard', async () => {
    const { req, prefix } = upload(['hello ', 'world']);
    const got = await receiveToTemp(req, { maxBytes: 100, prefix, tooLarge: 'Too large.' });
    if (!got.ok) throw new Error('refused');
    expect(got.bytes).toBe(11);
    expect(fs.readFileSync(got.file, 'utf8')).toBe('hello world');
    expect(fs.statSync(got.file).mode & 0o077).toBe(0);
    discard(got.dir);
    await settle();
    expect(left(prefix)).toEqual([]);
  });

  it('refuses the wrong type, a declared or actual size over the limit, an interrupted stream and an empty file, leaving nothing', async () => {
    const wrong = upload(['x'], { type: 'application/json' });
    expect(await receiveToTemp(wrong.req, { maxBytes: 100, prefix: wrong.prefix, tooLarge: 'Too large.' })).toMatchObject({ ok: false, status: 415 });
    const declared = upload(['x'], { declared: 1000 });
    expect(await receiveToTemp(declared.req, { maxBytes: 100, prefix: declared.prefix, tooLarge: 'Too large.' })).toMatchObject({ ok: false, status: 413, message: 'Too large.' });
    const over = upload(['x'.repeat(60), 'y'.repeat(60)]);
    expect(await receiveToTemp(over.req, { maxBytes: 100, prefix: over.prefix, tooLarge: 'Too large.' })).toMatchObject({ ok: false, status: 413, error: 'too_large' });
    const cut = upload(['part', new Error('connection reset')]);
    expect(await receiveToTemp(cut.req, { maxBytes: 100, prefix: cut.prefix, tooLarge: 'Too large.' })).toMatchObject({ ok: false, status: 400, error: 'upload_failed' });
    const empty = upload([]);
    expect(await receiveToTemp(empty.req, { maxBytes: 100, prefix: empty.prefix, tooLarge: 'Too large.' })).toMatchObject({ ok: false, status: 400, error: 'empty' });
    await settle();
    for (const u of [wrong, declared, over, cut, empty]) expect(left(u.prefix)).toEqual([]);
  });
});
