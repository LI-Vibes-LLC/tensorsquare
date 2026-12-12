import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import { redactSecrets } from '../secrets.js';

// A small ZIP reader for what uploads need: the entries of a ChatGPT data export (which can be
// gigabytes, with images) and of a .docx. It reads the central directory (ZIP64 included, size
// capped) and streams one entry at a time, stored or deflated, so a large archive is never held in
// memory. Every entry is checked against its recorded size and CRC-32 as it is read; a mismatch is
// an error at the end of the entry. Encrypted entries are refused.

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc32: number;
  localOffset: number;
  encrypted: boolean;
}

interface Source {
  size: number;
  read(position: number, length: number): Promise<Buffer>;
  stream(start: number, length: number): Readable;
}

export class ZipError extends Error {}

export const ZIP_LIMITS = {
  entries: 200_000,
  /** The central directory (~100 bytes an entry). */
  directoryBytes: 64 << 20,
};

/** An entry name as it may appear in a message: credentials redacted, no control characters. */
function shown(name: string): string {
  return redactSecrets(name).text.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120);
}

function fileSource(fd: fs.promises.FileHandle, path: string, size: number): Source {
  return {
    size,
    async read(position, length) {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fd.read(buf, 0, length, position);
      return buf.subarray(0, bytesRead);
    },
    stream(start, length) {
      return length > 0 ? fs.createReadStream(path, { start, end: start + length - 1 }) : Readable.from([]);
    },
  };
}

function bufferSource(b: Buffer): Source {
  return {
    size: b.length,
    async read(position, length) {
      return b.subarray(position, position + length);
    },
    stream(start, length) {
      return Readable.from([b.subarray(start, start + length)]);
    },
  };
}

const u64 = (b: Buffer, at: number): number => {
  const v = b.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('ZIP offset too large');
  return Number(v);
};

async function readDirectory(src: Source): Promise<ZipEntry[]> {
  // The end-of-central-directory record is in the last 64 KB + 22 bytes (it ends with a comment).
  const tailLen = Math.min(src.size, 65_557);
  const tail = await src.read(src.size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a ZIP file (no end of central directory)');
  let entries = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  // ZIP64: a locator just before the record points at the 64-bit record.
  if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
    const recOffset = u64(tail, eocd - 20 + 8);
    if (recOffset + 56 > src.size) throw new ZipError('Broken ZIP64 directory');
    const rec = await src.read(recOffset, 56);
    if (rec.length < 56 || rec.readUInt32LE(0) !== 0x06064b50) throw new ZipError('Broken ZIP64 directory');
    entries = u64(rec, 32);
    cdSize = u64(rec, 40);
    cdOffset = u64(rec, 48);
  }
  if (entries > ZIP_LIMITS.entries) throw new ZipError(`Too many entries (${entries})`);
  // Checked before anything is allocated: the directory's declared size is the archive's say-so.
  // (An entry's record is at most 46 bytes plus a name, extra field and comment of 64 KB each.)
  if (cdSize > ZIP_LIMITS.directoryBytes || cdSize > entries * (46 + 3 * 65_535)) throw new ZipError('The ZIP directory is larger than its entries could need');
  if (cdOffset + cdSize > src.size) throw new ZipError('Truncated ZIP file');
  const cd = await src.read(cdOffset, cdSize);
  const out: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new ZipError('Broken central directory');
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const crc32 = cd.readUInt32LE(p + 16);
    let compressedSize = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let localOffset = cd.readUInt32LE(p + 42);
    const extraStart = p + 46 + nameLen;
    const extraEnd = extraStart + extraLen;
    if (extraEnd + commentLen > cd.length) throw new ZipError('Broken central directory');
    const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, extraStart);
    // ZIP64 extra field: the 64-bit values for whichever fields are saturated, in this order.
    let e = extraStart;
    while (e + 4 <= extraEnd) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (e + 4 + len > extraEnd) break;
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff && q + 8 <= e + 4 + len) (size = u64(cd, q)), (q += 8);
        if (compressedSize === 0xffffffff && q + 8 <= e + 4 + len) (compressedSize = u64(cd, q)), (q += 8);
        if (localOffset === 0xffffffff && q + 8 <= e + 4 + len) localOffset = u64(cd, q);
      }
      e += 4 + len;
    }
    if (localOffset + compressedSize > src.size) throw new ZipError(`Entry ${shown(name)} runs past the end of the file`);
    out.push({ name, method, compressedSize, size, crc32, localOffset, encrypted: (flags & 1) === 1 });
    p = extraEnd + commentLen;
  }
  return out;
}

/** Where an entry's data starts (after its local header, whose name and extra lengths may differ from the directory's). */
async function dataStart(src: Source, e: ZipEntry): Promise<number> {
  const h = await src.read(e.localOffset, 30);
  if (h.length < 30 || h.readUInt32LE(0) !== 0x04034b50) throw new ZipError(`Broken entry ${shown(e.name)}`);
  return e.localOffset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
}

export interface ZipReader {
  entries: ZipEntry[];
  /** The entry's content as a stream (inflated, checked), at most `maxBytes` of it. */
  open(e: ZipEntry, maxBytes?: number): Promise<Readable>;
  /** The entry's whole content (for small entries). */
  read(e: ZipEntry, maxBytes: number): Promise<Buffer>;
  /** Closes the archive and stops every entry stream still open. */
  close(): Promise<void>;
}

function reader(src: Source, entries: ZipEntry[], closeSource: () => Promise<void>): ZipReader {
  const active = new Set<Readable>();
  const open = async (e: ZipEntry, maxBytes = Infinity): Promise<Readable> => {
    if (e.encrypted) throw new ZipError(`${shown(e.name)} is encrypted`);
    if (e.method !== 0 && e.method !== 8) throw new ZipError(`${shown(e.name)} uses an unsupported compression method (${e.method})`);
    if (e.size > maxBytes) throw new ZipError(`${shown(e.name)} is too large`);
    const start = await dataStart(src, e);
    const raw = src.stream(start, e.compressedSize);
    const inflated = e.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw;
    // The output is checked as it is produced: never more than allowed (the declared size could be
    // wrong), and at the end exactly the recorded size and CRC-32.
    let n = 0;
    let crc = 0;
    const checked = new Transform({
      transform(chunk: Buffer, _enc, done) {
        n += chunk.length;
        if (n > maxBytes || n > e.size) return done(new ZipError(`${shown(e.name)} is larger than recorded`));
        crc = zlib.crc32(chunk, crc);
        done(null, chunk);
      },
      flush(done) {
        done(n !== e.size || crc !== e.crc32 ? new ZipError(`${shown(e.name)} is damaged (size or checksum mismatch)`) : null);
      },
    });
    // Torn down together, whichever end stops (an error, the consumer giving up, close()).
    const parts: Readable[] = e.method === 8 ? [raw, inflated as Readable] : [raw];
    const teardown = (err?: Error) => {
      for (const s of parts) if (!s.destroyed) s.destroy();
      if (err && !checked.destroyed) checked.destroy(err);
      active.delete(checked);
    };
    for (const s of parts) s.on('error', (err) => teardown(err));
    checked.on('close', () => teardown());
    active.add(checked);
    return inflated.pipe(checked);
  };
  return {
    entries,
    open,
    async read(e, maxBytes) {
      const chunks: Buffer[] = [];
      for await (const c of await open(e, maxBytes)) chunks.push(c as Buffer);
      return Buffer.concat(chunks);
    },
    async close() {
      for (const s of active) s.destroy();
      active.clear();
      await closeSource();
    },
  };
}

export async function openZipFile(path: string): Promise<ZipReader> {
  const fd = await fs.promises.open(path, 'r');
  try {
    const size = (await fd.stat()).size;
    const src = fileSource(fd, path, size);
    return reader(src, await readDirectory(src), () => fd.close());
  } catch (err) {
    await fd.close();
    throw err;
  }
}

export async function openZipBuffer(b: Buffer): Promise<ZipReader> {
  const src = bufferSource(b);
  return reader(src, await readDirectory(src), async () => {});
}

/** Whether these bytes start like a ZIP archive. */
export function looksLikeZip(head: Buffer): boolean {
  return head.length >= 4 && head.readUInt32LE(0) === 0x04034b50;
}
