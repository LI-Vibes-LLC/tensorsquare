import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bitcoinAttestations,
  checkBitcoinBlock,
  detachedFile,
  ephemeralHistoryKeys,
  Journal,
  parseDetached,
  parseTimestamp,
  serializeTimestamp,
  SpoolCustodyAdapter,
  stampDigest,
  upgradeTimestamp,
  type FetchLike,
  type Timestamp,
} from '../src/index.js';

const sha = (b: Buffer) => createHash('sha256').update(b).digest();
const CAL = 'https://alice.btc.calendar.opentimestamps.org';

/**
 * A stand-in for the public calendars and a block explorer: POST /digest answers with a pending proof (an append and a
 * SHA-256 on the way, as real calendars do); GET /timestamp/<m> later answers with a Bitcoin attestation at height 800000.
 */
function fakeNetwork(opts: { anchored?: boolean; merkleRootFor?: (m: Buffer) => Buffer } = {}) {
  const posted: Buffer[] = [];
  const salt = Buffer.from('calendar-salt');
  const leaves: Buffer[] = [];
  const fetch: FetchLike = async (url, init) => {
    const ok = (body: Buffer, status = 200) => ({ status, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer });
    if (init.method === 'POST' && url.endsWith('/digest')) {
      posted.push(init.body!);
      const leaf = sha(Buffer.concat([init.body!, salt]));
      leaves.push(leaf);
      const ts: Timestamp = { attestations: [], ops: [{ op: { tag: 0xf0, arg: salt }, child: { attestations: [], ops: [{ op: { tag: 0x08 }, child: { attestations: [{ kind: 'pending', uri: CAL }], ops: [] } }] } }] };
      return ok(serializeTimestamp(ts));
    }
    const m = /\/timestamp\/([0-9a-f]+)$/.exec(url);
    if (init.method === 'GET' && m && url.startsWith(CAL)) {
      const idx = leaves.findIndex((l) => l.toString('hex') === m[1]);
      if (!opts.anchored || idx < 0) return ok(Buffer.from('Pending'), 404);
      return ok(serializeTimestamp({ attestations: [{ kind: 'bitcoin', height: 800000 + idx }], ops: [] }));
    }
    const h = /\/block-height\/(\d+)$/.exec(url);
    if (h) return ok(Buffer.from(Number(h[1]).toString(16).padStart(64, '0')));
    const b = /\/block\/([0-9a-f]{64})$/.exec(url);
    if (b) {
      const leaf = leaves[parseInt(b[1]!, 16) - 800000]!;
      const root = opts.merkleRootFor ? opts.merkleRootFor(leaf) : leaf;
      return ok(Buffer.from(JSON.stringify({ merkle_root: Buffer.from(root).reverse().toString('hex'), timestamp: 1_700_000_000 })));
    }
    return ok(Buffer.alloc(0), 404);
  };
  return { fetch, posted };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('OpenTimestamps', () => {
  it('round-trips the reference serialization', () => {
    const msg = Buffer.alloc(32, 7);
    const ts: Timestamp = {
      attestations: [{ kind: 'bitcoin', height: 100000 }],
      ops: [{ op: { tag: 0xf0, arg: Buffer.from('ab', 'hex') }, child: { attestations: [{ kind: 'pending', uri: CAL }], ops: [] } }],
    };
    const bytes = serializeTimestamp(ts);
    // The Bitcoin attestation at height 100000, as python-opentimestamps writes it (ff 00 <tag> 03 a0 8d 06).
    expect(bytes.subarray(0, 14).toString('hex')).toBe('ff000588960d73d7190103a08d06');
    expect(serializeTimestamp(parseTimestamp(bytes, msg)).equals(bytes)).toBe(true);
  });

  it('refuses malformed and oversized proofs', () => {
    const msg = Buffer.alloc(32);
    expect(() => parseTimestamp(Buffer.from('00', 'hex'), msg)).toThrow();
    expect(() => parseTimestamp(Buffer.from('67', 'hex'), msg)).toThrow(/unsupported/);
    expect(() => parseTimestamp(Buffer.concat([serializeTimestamp({ attestations: [{ kind: 'bitcoin', height: 1 }], ops: [] }), Buffer.from('00', 'hex')]), msg)).toThrow(/trailing/);
  });

  it('stamps a salted digest, never the digest itself, and upgrades to a Bitcoin attestation', async () => {
    const net = fakeNetwork({ anchored: true });
    const digest = sha(Buffer.from('checkpoint text'));
    const { ts, accepted } = await stampDigest(digest, { fetch: net.fetch, calendars: ['https://a.pool.opentimestamps.org'] });
    expect(accepted).toBe(1);
    expect(net.posted[0]!.equals(digest)).toBe(false);
    expect(bitcoinAttestations(ts, digest)).toEqual([]);
    expect(await upgradeTimestamp(ts, digest, { fetch: net.fetch })).toBe(true);
    const btc = bitcoinAttestations(ts, digest);
    expect(btc.map((x) => x.height)).toEqual([800000]);
    // A detached .ots file round-trips and names the same digest.
    const file = parseDetached(detachedFile(digest, ts));
    expect(file.digest.equals(digest)).toBe(true);
    expect(await checkBitcoinBlock(800000, btc[0]!.merkleRoot, { fetch: net.fetch })).toBe(1_700_000_000);
  });

  it('upgrades only from whitelisted calendars', async () => {
    let asked = 0;
    const fetch: FetchLike = async () => {
      asked++;
      return { status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const msg = Buffer.alloc(32, 1);
    const ts: Timestamp = { attestations: [{ kind: 'pending', uri: 'http://169.254.169.254/latest' }], ops: [] };
    expect(await upgradeTimestamp(ts, msg, { fetch })).toBe(false);
    expect(asked).toBe(0);
  });

  it('rejects a block whose merkle root differs', async () => {
    const net = fakeNetwork({ anchored: true, merkleRootFor: () => Buffer.alloc(32, 9) });
    const digest = sha(Buffer.from('x'));
    const { ts } = await stampDigest(digest, { fetch: net.fetch, calendars: ['https://a.pool.opentimestamps.org'] });
    await upgradeTimestamp(ts, digest, { fetch: net.fetch });
    const [b] = bitcoinAttestations(ts, digest);
    await expect(checkBitcoinBlock(b!.height, b!.merkleRoot, { fetch: net.fetch })).rejects.toThrow(/merkle root/);
  });

  it("stamps the journal's head hourly, and Verify catches history that no longer matches a stamp", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-ots-'));
    dirs.push(dir);
    let now = Date.parse('2026-10-28T12:00:00Z');
    const net = fakeNetwork({ anchored: true });
    const j = new Journal({
      file: path.join(dir, 'history.db'),
      instanceId: 'inst_ots',
      keys: ephemeralHistoryKeys(),
      custody: new SpoolCustodyAdapter(path.join(dir, 'c'), { kind: 'witnessed' }),
      timestamps: { enabled: true, fetch: net.fetch, calendars: ['https://a.pool.opentimestamps.org'] },
      clock: () => now,
    });
    j.append({ type: 'message.submitted', actor: 'prn_a', chain: ['prn_a'], payload: { x: 1 } });
    const s = await j.stampHead();
    expect(s).toMatchObject({ head_seq: 1, status: 'pending' });
    j.append({ type: 'message.submitted', actor: 'prn_a', chain: ['prn_a'], payload: { x: 2 } });
    expect(await j.stampHead()).toBeNull(); // not an hour yet
    now += 3_600_000;
    expect(await j.stampHead()).toMatchObject({ head_seq: 2 });
    now += 31 * 60_000;
    expect(await j.upgradeStamps()).toBe(2);
    const r = await j.verify({ checkBlocks: true });
    expect(r.stamps).toMatchObject({ checked: 2, anchored: 2 });
    expect(r.problems).toEqual([]);
    // The stamped text and proof are what `ots verify` would check.
    const files = j.stampFiles(1)!;
    expect(parseDetached(files.ots).digest.equals(sha(Buffer.from(files.text)))).toBe(true);
    j.db.exec('DROP TRIGGER events_immutable');
    j.db.prepare("UPDATE events SET hash = 'f00d' WHERE seq = 1").run();
    expect((await j.verify()).problems.map((p) => p.kind)).toContain('stamp_mismatch');
    j.close();
  });
});

describe('OpenTimestamps network limits (QC2-12, QC2-17, QC2-30)', () => {
  it('stops reading a response as soon as it passes 10 KB, and never follows redirects', async () => {
    let pulled = 0;
    let redirect: string | undefined;
    const fetch: FetchLike = async (_url, init) => {
      redirect = init.redirect;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled++;
          if (pulled > 1000) return c.close();
          c.enqueue(new Uint8Array(4096));
        },
      });
      return { status: 200, body: stream, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    await expect(stampDigest(Buffer.alloc(32, 3), { fetch, calendars: ['https://a.pool.opentimestamps.org'] })).rejects.toThrow(/No timestamp calendar/);
    expect(pulled).toBeLessThan(10);
    expect(redirect).toBe('error');
  });

  it('fails a proof whose block does not exist, and reports an unreachable explorer as unavailable', async () => {
    const notFound: FetchLike = async () => ({ status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(checkBitcoinBlock(999_999_999, Buffer.alloc(32), { fetch: notFound })).rejects.toThrow(/no Bitcoin block/);
    const down: FetchLike = async () => {
      throw new Error('ECONNREFUSED');
    };
    expect(await checkBitcoinBlock(800000, Buffer.alloc(32), { fetch: down })).toBeNull();
  });
});
