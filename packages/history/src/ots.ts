import { createHash, randomBytes } from 'node:crypto';

// A minimal OpenTimestamps client (opentimestamps.org; format per python-opentimestamps core/op.py, timestamp.py,
// notary.py): it stamps a digest with the public calendars, upgrades pending proofs to Bitcoin attestations, and
// reads the Bitcoin block heights a proof is anchored in. Free, no account; only a salted hash leaves the server.
// Proofs are written as standard detached .ots files, so the official `ots verify` can check them independently.

export const OTS_MAGIC = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex');
const TAG_PENDING = '83dfe30d2ef90c8e';
const TAG_BITCOIN = '0588960d73d71901';
const MAX_MSG = 4096;
const MAX_PAYLOAD = 8192;
const MAX_DEPTH = 256;
const MAX_RESPONSE = 10_000;

export const DEFAULT_AGGREGATORS = ['https://a.pool.opentimestamps.org', 'https://b.pool.opentimestamps.org', 'https://a.pool.eternitywall.com', 'https://ots.btc.catallaxy.com'];
/** Pending proofs are upgraded only from calendars on these domains (https), never from an arbitrary URI. */
const CALENDAR_WHITELIST = [
  /^https:\/\/(?:[a-z0-9-]+\.)+calendar\.opentimestamps\.org\/?$/,
  /^https:\/\/(?:[a-z0-9-]+\.)+calendar\.eternitywall\.com\/?$/,
  /^https:\/\/(?:[a-z0-9-]+\.)+calendar\.catallaxy\.com\/?$/,
];

export type Attestation = { kind: 'pending'; uri: string } | { kind: 'bitcoin'; height: number } | { kind: 'unknown'; tag: string; payload: Buffer };

export type Op = { tag: 0x08 | 0x02 | 0x03 | 0xf2 | 0xf3 } | { tag: 0xf0 | 0xf1; arg: Buffer };

export interface Timestamp {
  attestations: Attestation[];
  ops: { op: Op; child: Timestamp }[];
}

export class OtsError extends Error {}

const emptyTs = (): Timestamp => ({ attestations: [], ops: [] });

// Encoding

function varuint(n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0) throw new OtsError('bad varuint');
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

class Reader {
  pos = 0;
  constructor(readonly buf: Buffer) {}
  byte(): number {
    if (this.pos >= this.buf.length) throw new OtsError('truncated proof');
    return this.buf[this.pos++]!;
  }
  bytes(n: number): Buffer {
    if (this.pos + n > this.buf.length) throw new OtsError('truncated proof');
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  varuint(): number {
    let n = 0;
    let mul = 1;
    for (let i = 0; i < 9; i++) {
      const b = this.byte();
      n += (b & 0x7f) * mul;
      if (!(b & 0x80)) {
        if (!Number.isSafeInteger(n)) throw new OtsError('varuint too large');
        return n;
      }
      mul *= 128;
    }
    throw new OtsError('varuint exceeds 9 bytes');
  }
  varbytes(max: number, min = 0): Buffer {
    const n = this.varuint();
    if (n > max || n < min) throw new OtsError('field length out of range');
    return this.bytes(n);
  }
  eof(): boolean {
    return this.pos === this.buf.length;
  }
}

export function applyOp(op: Op, msg: Buffer): Buffer {
  if (msg.length > MAX_MSG) throw new OtsError('message too long');
  let r: Buffer;
  switch (op.tag) {
    case 0x08:
      r = createHash('sha256').update(msg).digest();
      break;
    case 0x02:
      r = createHash('sha1').update(msg).digest();
      break;
    case 0x03:
      r = createHash('ripemd160').update(msg).digest();
      break;
    case 0xf0:
      r = Buffer.concat([msg, op.arg]);
      break;
    case 0xf1:
      r = Buffer.concat([op.arg, msg]);
      break;
    case 0xf2:
      if (msg.length === 0) throw new OtsError('reverse of empty message');
      r = Buffer.from(msg).reverse();
      break;
    case 0xf3:
      if (msg.length === 0 || msg.length > MAX_MSG / 2) throw new OtsError('hexlify out of range');
      r = Buffer.from(msg.toString('hex'), 'ascii');
      break;
  }
  if (r.length === 0 || r.length > MAX_MSG) throw new OtsError('op result out of range');
  return r;
}

function readOp(tag: number, r: Reader): Op {
  if (tag === 0xf0 || tag === 0xf1) return { tag, arg: Buffer.from(r.varbytes(MAX_MSG, 1)) };
  if (tag === 0x08 || tag === 0x02 || tag === 0x03 || tag === 0xf2 || tag === 0xf3) return { tag };
  // keccak256 (0x67) and anything else: not used by the calendars; refused rather than guessed.
  throw new OtsError(`unsupported op 0x${tag.toString(16)}`);
}

function readAttestation(r: Reader): Attestation {
  const tag = r.bytes(8).toString('hex');
  const payload = r.varbytes(MAX_PAYLOAD);
  if (tag === TAG_PENDING) {
    const p = new Reader(Buffer.from(payload));
    const uri = p.varbytes(1000).toString('latin1');
    if (!p.eof() || !/^[A-Za-z0-9\-._/:]*$/.test(uri)) throw new OtsError('bad pending attestation');
    return { kind: 'pending', uri };
  }
  if (tag === TAG_BITCOIN) {
    const p = new Reader(Buffer.from(payload));
    const height = p.varuint();
    if (!p.eof() || height > 0xffffffff) throw new OtsError('bad bitcoin attestation');
    return { kind: 'bitcoin', height };
  }
  return { kind: 'unknown', tag, payload: Buffer.from(payload) };
}

function readTimestamp(r: Reader, msg: Buffer, depth: number): Timestamp {
  if (depth <= 0) throw new OtsError('proof nested too deeply');
  const ts = emptyTs();
  const item = (tag: number) => {
    if (tag === 0x00) ts.attestations.push(readAttestation(r));
    else {
      const op = readOp(tag, r);
      if (ts.ops.some((o) => sameOp(o.op, op))) throw new OtsError('repeated op');
      ts.ops.push({ op, child: readTimestamp(r, applyOp(op, msg), depth - 1) });
    }
  };
  let tag = r.byte();
  while (tag === 0xff) {
    item(r.byte());
    tag = r.byte();
  }
  item(tag);
  return ts;
}

/** A bare serialized timestamp for `msg` (what a calendar returns), read to its end. */
export function parseTimestamp(buf: Buffer, msg: Buffer): Timestamp {
  if (buf.length > MAX_RESPONSE * 10) throw new OtsError('proof too large');
  const r = new Reader(buf);
  const ts = readTimestamp(r, msg, MAX_DEPTH);
  if (!r.eof()) throw new OtsError('trailing bytes after proof');
  return ts;
}

function sameOp(a: Op, b: Op): boolean {
  return a.tag === b.tag && ('arg' in a ? 'arg' in b && a.arg.equals(b.arg) : !('arg' in b));
}

function opBytes(op: Op): Buffer {
  return 'arg' in op ? Buffer.concat([Buffer.from([op.tag]), varuint(op.arg.length), op.arg]) : Buffer.from([op.tag]);
}

function attBytes(a: Attestation): Buffer {
  let tag: string;
  let payload: Buffer;
  if (a.kind === 'pending') {
    tag = TAG_PENDING;
    const uri = Buffer.from(a.uri, 'latin1');
    payload = Buffer.concat([varuint(uri.length), uri]);
  } else if (a.kind === 'bitcoin') {
    tag = TAG_BITCOIN;
    payload = varuint(a.height);
  } else {
    tag = a.tag;
    payload = a.payload;
  }
  return Buffer.concat([Buffer.from(tag, 'hex'), varuint(payload.length), payload]);
}

/** Serializes as the reference does: attestations then ops, each sorted, every item but the last prefixed 0xff. */
export function serializeTimestamp(ts: Timestamp): Buffer {
  const atts = ts.attestations.map(attBytes).sort(Buffer.compare);
  const ops = [...ts.ops].sort((a, b) => Buffer.compare(opBytes(a.op), opBytes(b.op)));
  const items: Buffer[] = [...atts.map((a) => Buffer.concat([Buffer.from([0x00]), a])), ...ops.map((o) => Buffer.concat([opBytes(o.op), serializeTimestamp(o.child)]))];
  if (items.length === 0) throw new OtsError('empty timestamp');
  return Buffer.concat(items.map((b, i) => (i < items.length - 1 ? Buffer.concat([Buffer.from([0xff]), b]) : b)));
}

/** Adds everything in `b` to `a` (both for the same message). */
export function mergeTimestamp(a: Timestamp, b: Timestamp): void {
  for (const att of b.attestations) {
    const bytes = attBytes(att);
    if (!a.attestations.some((x) => attBytes(x).equals(bytes))) a.attestations.push(att);
  }
  for (const o of b.ops) {
    const mine = a.ops.find((x) => sameOp(x.op, o.op));
    if (mine) mergeTimestamp(mine.child, o.child);
    else a.ops.push(o);
  }
}

/** Every attestation in the tree with the message it attests. */
export function allAttestations(ts: Timestamp, msg: Buffer): { msg: Buffer; att: Attestation; node: Timestamp }[] {
  const out: { msg: Buffer; att: Attestation; node: Timestamp }[] = ts.attestations.map((att) => ({ msg, att, node: ts }));
  for (const o of ts.ops) out.push(...allAttestations(o.child, applyOp(o.op, msg)));
  return out;
}

// Detached .ots files (SHA-256 of a file)

export function detachedFile(fileDigest: Buffer, ts: Timestamp): Buffer {
  return Buffer.concat([OTS_MAGIC, Buffer.from([0x01, 0x08]), fileDigest, serializeTimestamp(ts)]);
}

export function parseDetached(buf: Buffer): { digest: Buffer; ts: Timestamp } {
  if (!buf.subarray(0, OTS_MAGIC.length).equals(OTS_MAGIC)) throw new OtsError('not an .ots file');
  const r = new Reader(buf);
  r.bytes(OTS_MAGIC.length);
  if (r.byte() !== 0x01) throw new OtsError('unknown .ots version');
  if (r.byte() !== 0x08) throw new OtsError('only SHA-256 files are supported');
  const digest = Buffer.from(r.bytes(32));
  const ts = readTimestamp(r, digest, MAX_DEPTH);
  if (!r.eof()) throw new OtsError('trailing bytes after proof');
  return { digest, ts };
}

// Talking to calendars

export type FetchLike = (
  url: string,
  init: { method: 'GET' | 'POST'; body?: Buffer; headers: Record<string, string>; signal: AbortSignal; redirect: 'error' },
) => Promise<{ status: number; body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> }>;

const HEADERS = { accept: 'application/vnd.opentimestamps.v1', 'user-agent': 'TensorSquare/0.1' };

/**
 * One request to a calendar or explorer: no redirects followed (a whitelisted calendar can't send us elsewhere), the
 * body read incrementally and abandoned as soon as it passes 10 KB (error responses too), 15 s in all.
 */
async function call(fetchImpl: FetchLike, url: string, method: 'GET' | 'POST', body?: Buffer): Promise<{ status: number; body: Buffer }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    const res = await fetchImpl(url, { method, body, headers: body ? { ...HEADERS, 'content-type': 'application/octet-stream' } : HEADERS, signal: ac.signal, redirect: 'error' });
    if (res.status >= 300 && res.status < 400) throw new OtsError('calendar redirected');
    const chunks: Buffer[] = [];
    let size = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_RESPONSE) {
          ac.abort();
          throw new OtsError('calendar response too large');
        }
        chunks.push(Buffer.from(value));
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_RESPONSE) throw new OtsError('calendar response too large');
      chunks.push(buf);
    }
    return { status: res.status, body: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stamps a file digest: adds a 16-byte random nonce (so calendars never see the digest itself), and submits
 * SHA-256(digest || nonce) to the aggregators. Resolves with the proof (pending attestations) once at least one
 * calendar accepted it.
 */
export async function stampDigest(fileDigest: Buffer, opts: { fetch?: FetchLike; calendars?: string[]; nonce?: Buffer } = {}): Promise<{ ts: Timestamp; accepted: number }> {
  const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const nonce = opts.nonce ?? randomBytes(16);
  const appendOp: Op = { tag: 0xf0, arg: nonce };
  const withNonce = applyOp(appendOp, fileDigest);
  const shaOp: Op = { tag: 0x08 };
  const commitment = applyOp(shaOp, withNonce);
  const root: Timestamp = emptyTs();
  const commitNode: Timestamp = emptyTs();
  root.ops.push({ op: appendOp, child: { attestations: [], ops: [{ op: shaOp, child: commitNode }] } });
  let accepted = 0;
  await Promise.all(
    (opts.calendars ?? DEFAULT_AGGREGATORS).map(async (cal) => {
      try {
        const r = await call(fetchImpl, `${cal.replace(/\/$/, '')}/digest`, 'POST', commitment);
        if (r.status !== 200) return;
        mergeTimestamp(commitNode, parseTimestamp(r.body, commitment));
        accepted++;
      } catch {
        // another calendar may take it
      }
    }),
  );
  if (accepted === 0) throw new OtsError('No timestamp calendar accepted the stamp.');
  return { ts: root, accepted };
}

/**
 * Asks the calendars named in a proof's pending attestations (whitelisted ones only) for their completed proofs, and
 * merges what they return. Returns whether anything new arrived.
 */
export async function upgradeTimestamp(ts: Timestamp, fileDigest: Buffer, opts: { fetch?: FetchLike } = {}): Promise<boolean> {
  const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  let changed = false;
  for (const { msg, att, node } of allAttestations(ts, fileDigest)) {
    if (att.kind !== 'pending' || !CALENDAR_WHITELIST.some((w) => w.test(att.uri))) continue;
    try {
      const r = await call(fetchImpl, `${att.uri.replace(/\/$/, '')}/timestamp/${msg.toString('hex')}`, 'GET');
      if (r.status !== 200) continue;
      const before = serializeTimestamp(node);
      mergeTimestamp(node, parseTimestamp(r.body, msg));
      if (!serializeTimestamp(node).equals(before)) changed = true;
    } catch {
      // still pending, or the calendar is unreachable: tried again later
    }
  }
  return changed;
}

/** The Bitcoin block heights a proof is anchored in, each with the merkle root (internal byte order) it attests. */
export function bitcoinAttestations(ts: Timestamp, fileDigest: Buffer): { height: number; merkleRoot: Buffer }[] {
  return allAttestations(ts, fileDigest)
    .filter((x): x is { msg: Buffer; att: { kind: 'bitcoin'; height: number }; node: Timestamp } => x.att.kind === 'bitcoin')
    .map((x) => ({ height: x.att.height, merkleRoot: x.msg }));
}

/**
 * Checks an attested merkle root against a block explorer (mempool.space's API by default). Explorers show the root
 * byte-reversed. Resolves with the block time, or null when the explorer can't be reached; throws when it disagrees.
 */
export async function checkBitcoinBlock(height: number, merkleRoot: Buffer, opts: { fetch?: FetchLike; explorer?: string } = {}): Promise<number | null> {
  const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const base = (opts.explorer ?? 'https://mempool.space/api').replace(/\/$/, '');
  try {
    const h = await call(fetchImpl, `${base}/block-height/${height}`, 'GET');
    // The explorer answering "no such block" is a failed proof, not an unavailable check.
    if (h.status === 404 || h.status === 400) throw new OtsError(`There is no Bitcoin block at height ${height}`);
    const hash = h.body.toString('utf8').trim();
    if (h.status !== 200 || !/^[0-9a-f]{64}$/.test(hash)) return null;
    const b = await call(fetchImpl, `${base}/block/${hash}`, 'GET');
    if (b.status !== 200) return null;
    const block = JSON.parse(b.body.toString('utf8')) as { merkle_root?: string; timestamp?: number };
    if (typeof block.merkle_root !== 'string' || !/^[0-9a-f]{64}$/.test(block.merkle_root)) return null;
    if (!Buffer.from(block.merkle_root, 'hex').reverse().equals(merkleRoot)) throw new OtsError(`Block ${height} doesn't contain this proof's merkle root`);
    return typeof block.timestamp === 'number' ? block.timestamp : 0;
  } catch (e) {
    if (e instanceof OtsError) throw e;
    return null;
  }
}
