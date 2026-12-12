import type { Config } from '../config.js';

// The local embedding model behind vector search. It runs on the VPS (ONNX, CPU) and never sends
// text anywhere. AI reasoning work goes through the ChatGPT plugin instead; this only finds
// passages with similar meaning.

export interface Embedder {
  readonly model: string;
  readonly dims: number;
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
}

/** Task prefixes the supported model families were trained with. */
function prefixes(model: string): { doc: string; query: string } {
  if (model.includes('nomic-embed')) return { doc: 'search_document: ', query: 'search_query: ' };
  if (/bge-[a-z]+-en/.test(model)) return { doc: '', query: 'Represent this sentence for searching relevant passages: ' };
  if (/\be5\b|-e5-/.test(model)) return { doc: 'passage: ', query: 'query: ' };
  return { doc: '', query: '' };
}

/**
 * Loads the model from `config.modelsDir`. Only `tensorbank models:fetch` passes allowDownload;
 * the service itself never downloads.
 */
export async function loadEmbedder(config: Config, opts: { allowDownload?: boolean; threads?: number } = {}): Promise<Embedder> {
  const { env, pipeline } = await import('@huggingface/transformers');
  env.cacheDir = config.modelsDir;
  env.localModelPath = config.modelsDir;
  env.allowLocalModels = true;
  env.allowRemoteModels = opts.allowDownload ?? false;
  const extract = await pipeline('feature-extraction', config.embedModel, {
    dtype: 'q8',
    session_options: { intraOpNumThreads: opts.threads ?? 2, interOpNumThreads: 1 },
  });
  const p = prefixes(config.embedModel);
  const run = async (texts: string[]): Promise<Float32Array[]> => {
    const out = await extract(texts, { pooling: 'mean', normalize: true });
    const [n, d] = out.dims as [number, number];
    const data = out.data as Float32Array;
    return Array.from({ length: n }, (_, i) => data.slice(i * d, (i + 1) * d));
  };
  const dims = (await run([`${p.query}dimension probe`]))[0]!.length;
  return {
    model: config.embedModel,
    dims,
    embedDocuments: (texts) => run(texts.map((t) => p.doc + t)),
    embedQuery: async (text) => (await run([p.query + text]))[0]!,
  };
}
