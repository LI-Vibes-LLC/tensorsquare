import type { Config } from '../config.js';
import { loadEmbedder, type Embedder } from '../vectors/embedder.js';

// TensorSquare fork (docs/fork-ledger.md, the embedder seam): with TB_EMBED_URL set, this Bank's vector search uses the
// host's shared embedder (tensor-embed, apps/embed in the Square's repo) instead of loading the model itself, which saves
// about 0.5 GB per Square. Without it, nothing here applies and the Bank loads its own model as plain TensorBank does.
//
// - The model's name and width come from the embedder, so vectors are labelled as the Bank's own model would label them
//   (the same model, the same weights): switching between the two doesn't re-embed anything.
// - The embedder adds the task prefixes; this sends plain text.
// - Until the embedder answers (it may start after the Bank, or be restarting), loading waits and tries again, with the
//   index "loading" meanwhile (search is keyword-only until then). A failed call fails that indexing pass, which the
//   index tries again on its next tick.

export function squareEmbedUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  // A fork behaviour, so Square mode only (QC-ab4-19): a plain TensorBank with TB_EMBED_URL in its environment keeps its
  // own model. (The Square's Bank units set TB_SQUARE_MODE=1, deploy/systemd/tensorsquare-bank@.service.)
  if (env.TB_SQUARE_MODE !== '1') return null;
  const u = env.TB_EMBED_URL?.trim();
  if (!u) return null;
  const parsed = new URL(u);
  // Loopback only: the text of every record passes through it.
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) throw new Error('TB_EMBED_URL must be a loopback http address');
  return parsed.origin;
}

const decode = (b64: string): Float32Array => {
  const bytes = Buffer.from(b64, 'base64');
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
};

async function call(base: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const r = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`the shared embedder answered ${r.status}`);
  return (await r.json()) as Record<string, unknown>;
}

export async function remoteEmbedder(base: string, opts: { retryMs?: number; maxRetryMs?: number; giveUpAfterMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<Embedder> {
  // The server's waits don't hold the process open; a command's (giveUpAfterMs) do, so it retries and then ends with a
  // result or a failure, never quietly first (QC37-3).
  const keepAlive = opts.giveUpAfterMs !== undefined;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((r) => {
        const t = setTimeout(r, ms);
        if (!keepAlive) t.unref();
      }));
  let wait = opts.retryMs ?? 5_000;
  const started = Date.now();
  let info: Record<string, unknown>;
  for (;;) {
    try {
      info = await call(base, '/info', undefined, 10_000);
      break;
    } catch {
      // A command (the CLI) gives up; the server waits as long as it takes.
      if (opts.giveUpAfterMs !== undefined && Date.now() - started >= opts.giveUpAfterMs) throw new Error('the shared embedder is not answering');
      await sleep(wait);
      wait = Math.min(wait * 2, opts.maxRetryMs ?? 60_000);
    }
  }
  const model = info.model;
  const dims = info.dims;
  if (typeof model !== 'string' || !model || typeof dims !== 'number' || !Number.isInteger(dims) || dims <= 0) throw new Error('the shared embedder gave no model');
  const embed = async (kind: 'document' | 'query', texts: string[]): Promise<Float32Array[]> => {
    // A search's query gets 5 s (QC37-4): well within the 60 s an agent's Bank call has, so a stalled embedder still
    // leaves time for the keyword results (vectors/index.ts gives no meaning matches then). Indexing gets 60 s.
    const out = await call(base, '/embed', { kind, texts }, kind === 'query' ? 5_000 : 60_000);
    // The model the index was built for, always: a different one behind the same address is an error, not mixed vectors.
    if (out.model !== model || out.dims !== dims) throw new Error('the shared embedder changed its model');
    const vectors = Array.isArray(out.vectors) ? out.vectors.map((v) => decode(String(v))) : [];
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== dims)) throw new Error('the shared embedder returned the wrong shape');
    return vectors;
  };
  return {
    model,
    dims,
    embedDocuments: async (texts) => {
      // At most 16 a call (the embedder's limit).
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += 16) out.push(...(await embed('document', texts.slice(i, i + 16))));
      return out;
    },
    embedQuery: async (text) => (await embed('query', [text]))[0]!,
  };
}

/**
 * The embedder this Bank uses, server and CLI alike (QC36-6): the shared one when TB_EMBED_URL is set, else its own
 * model. (models:fetch stays local: it fetches this Bank's own copy.)
 */
export function squareOrLocalEmbedder(config: Config, opts: { threads?: number; giveUpAfterMs?: number } = {}): Promise<Embedder> {
  const url = squareEmbedUrl();
  return url ? remoteEmbedder(url, opts.giveUpAfterMs === undefined ? {} : { giveUpAfterMs: opts.giveUpAfterMs }) : loadEmbedder(config, opts.threads === undefined ? {} : { threads: opts.threads });
}
