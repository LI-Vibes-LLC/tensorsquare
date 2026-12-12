import http from 'node:http';

// tensor-embed (B11): the host's one embedding model, serving every Square's Bank, so each needn't load its
// own (about 0.5 GB each). Request-scoped: it keeps nothing it is sent, logs no text, and answers only on loopback.
//
//   GET  /info   → { model, dims }
//   POST /embed  { kind: "document" | "query", texts: string[] } → { model, dims, vectors: base64[] } (float32, LE)
//
// The model's task prefixes (nomic's "search_document: " / "search_query: ") are added here, the one place, so a Bank
// sends plain text. One batch runs at a time (the model is one ONNX session); others wait in a bounded queue, and past
// it the answer is 503 with Retry-After, which a Bank's indexer simply tries again later.

export interface Model {
  readonly model: string;
  readonly dims: number;
  /** Plain texts (prefixes already added) → unit vectors. */
  run(texts: string[]): Promise<Float32Array[]>;
}

// uploads: bodies being read at once; uploadMs: the longest one may take (QC36-2). At most 16 × 512 KB held.
export const LIMITS = { texts: 16, chars: 8_192, bodyBytes: 512 * 1024, queue: 64, uploads: 16, uploadMs: 10_000 };

/** Task prefixes the supported model families were trained with (as bank/apps/server/src/vectors/embedder.ts). */
export function prefixes(model: string): { doc: string; query: string } {
  if (model.includes('nomic-embed')) return { doc: 'search_document: ', query: 'search_query: ' };
  if (/bge-[a-z]+-en/.test(model)) return { doc: '', query: 'Represent this sentence for searching relevant passages: ' };
  if (/\be5\b|-e5-/.test(model)) return { doc: 'passage: ', query: 'query: ' };
  return { doc: '', query: '' };
}

function send(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(Buffer.byteLength(text)), ...extra });
  res.end(text);
}

export function createEmbedServer(model: Model): http.Server {
  const p = prefixes(model.model);
  let running: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  let uploading = 0;
  const counts = { batches: 0, texts: 0, busy: 0, errors: 0 };

  /** One batch at a time, in order. */
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    waiting++;
    const next = running.then(fn, fn).finally(() => waiting--);
    running = next.catch(() => undefined);
    return next;
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/info') return send(res, 200, { model: model.model, dims: model.dims, waiting, ...counts });
    if (req.method !== 'POST' || req.url !== '/embed') return send(res, 404, { error: 'NOT_FOUND' });
    // Bodies being read are bounded too (QC36-2): how many at once, and how long each may take; past either, refused.
    if (uploading >= LIMITS.uploads) {
      counts.busy++;
      req.resume();
      return send(res, 503, { error: 'BUSY' }, { 'retry-after': '5', connection: 'close' });
    }
    uploading++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        uploading--;
      }
    };
    // An absolute deadline for the body (QC37-2), not an idle one; cleared once it has arrived, so a request waiting
    // its turn at the model keeps its connection.
    const deadline = setTimeout(() => {
      release();
      req.destroy();
    }, LIMITS.uploadMs);
    const done = () => {
      clearTimeout(deadline);
      release();
    };
    req.on('close', done);
    req.on('error', done);
    // The bytes go into one buffer (QC41-3), never kept as the pieces they came in: a body sent a byte at a time costs
    // what its bytes do, not an object per byte.
    let buf = Buffer.allocUnsafe(0);
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > LIMITS.bodyBytes) {
        // Not kept, and not read further: the connection ends with the answer.
        over = true;
        buf = Buffer.allocUnsafe(0);
        release();
        send(res, 413, { error: 'PAYLOAD_TOO_LARGE' }, { connection: 'close' });
        req.destroy();
      } else {
        if (size > buf.length) {
          const grown = Buffer.allocUnsafe(Math.min(LIMITS.bodyBytes, Math.max(size, buf.length * 2, 4096)));
          buf.copy(grown, 0, 0, size - c.length);
          buf = grown;
        }
        c.copy(buf, size - c.length);
      }
    });
    req.on('end', () => {
      done();
      if (over) return;
      try {
        answer();
      } catch {
        // Never the process (QC36-1): a request that breaks the handler is its own failure.
        counts.errors++;
        if (!res.headersSent) send(res, 500, { error: 'EMBED_FAILED' });
      }
    });
    const answer = () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(buf.subarray(0, size).toString('utf8'));
      } catch {
        return send(res, 400, { error: 'INVALID_REQUEST', message: 'JSON, please.' });
      }
      // An object, nothing else (QC36-1: `null` once got past here).
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return send(res, 400, { error: 'INVALID_REQUEST', message: 'A JSON object, please.' });
      const body = parsed as { kind?: unknown; texts?: unknown };
      const kind = body.kind;
      const texts = body.texts;
      if ((kind !== 'document' && kind !== 'query') || !Array.isArray(texts) || texts.length === 0 || texts.length > LIMITS.texts || (kind === 'query' && texts.length !== 1)) {
        return send(res, 400, { error: 'INVALID_REQUEST', message: `kind "document" (1-${LIMITS.texts} texts) or "query" (1 text)` });
      }
      if (!texts.every((t): t is string => typeof t === 'string' && t.length <= LIMITS.chars)) return send(res, 400, { error: 'INVALID_REQUEST', message: `texts of at most ${LIMITS.chars} characters` });
      if (waiting >= LIMITS.queue) {
        counts.busy++;
        return send(res, 503, { error: 'BUSY' }, { 'retry-after': '5' });
      }
      const prefix = kind === 'document' ? p.doc : p.query;
      enqueue(() => model.run(texts.map((t) => prefix + t)))
        .then((vectors) => {
          counts.batches++;
          counts.texts += texts.length;
          if (vectors.length !== texts.length || vectors.some((v) => v.length !== model.dims)) throw new Error('the model returned the wrong shape');
          send(res, 200, { model: model.model, dims: model.dims, vectors: vectors.map((v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')) });
        })
        .catch(() => {
          counts.errors++;
          send(res, 500, { error: 'EMBED_FAILED' });
        });
    };
  });
  // Slow senders are cut off (QC36-2): the headers within 10 s, the whole request received within 30 s (Node counts
  // receiving only, never the wait for the model; the body also has its own 10 s deadline above).
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return server;
}
