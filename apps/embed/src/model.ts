import type { Model } from './server.js';

// The model (as bank/apps/server/src/vectors/embedder.ts loads it): transformers.js, ONNX on the CPU, q8 weights, mean
// pooled and normalised. Files come from `modelsDir`; only `--fetch` downloads them (from the Hugging Face hub).

export async function loadModel(name: string, modelsDir: string, opts: { allowDownload?: boolean; threads?: number } = {}): Promise<Model> {
  const { env, pipeline } = await import('@huggingface/transformers');
  env.cacheDir = modelsDir;
  env.localModelPath = modelsDir;
  env.allowLocalModels = true;
  env.allowRemoteModels = opts.allowDownload ?? false;
  const extract = await pipeline('feature-extraction', name, {
    dtype: 'q8',
    session_options: { intraOpNumThreads: opts.threads ?? 2, interOpNumThreads: 1 },
  });
  const run = async (texts: string[]): Promise<Float32Array[]> => {
    const out = await extract(texts, { pooling: 'mean', normalize: true });
    const [n, d] = out.dims as [number, number];
    const data = out.data as Float32Array;
    return Array.from({ length: n }, (_, i) => data.slice(i * d, (i + 1) * d));
  };
  const dims = (await run(['dimension probe']))[0]!.length;
  return { model: name, dims, run };
}
