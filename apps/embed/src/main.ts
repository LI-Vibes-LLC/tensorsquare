import fs from 'node:fs';
import path from 'node:path';
import { inheritedFd } from '@tensorsquare/contracts';
import { loadModel } from './model.js';
import { createEmbedServer } from './server.js';

/** The file --fetch writes once a model has loaded whole (deploy/install-embed.sh looks for it). */
export const readyMarker = (model: string) => `.ready-${model.replace(/[^A-Za-z0-9._-]/g, '_')}`;

// The embedder process (deploy/systemd/tensor-embed.service). TE_MODEL (nomic-ai/nomic-embed-text-v1.5), TE_MODELS_DIR
// (its state directory), TE_LISTEN_HOST and TE_PORT (loopback, 7401), TE_THREADS (2).
// `main.js --fetch` downloads the model into TE_MODELS_DIR and exits (deploy/install-embed.sh runs it once).

const name = process.env.TE_MODEL ?? 'nomic-ai/nomic-embed-text-v1.5';
const modelsDir = process.env.TE_MODELS_DIR ?? '/var/lib/tensor-embed/models';
const host = process.env.TE_LISTEN_HOST ?? '127.0.0.1';
const port = Number(process.env.TE_PORT ?? 7401);
const threads = Number(process.env.TE_THREADS ?? 2);

if (process.argv.includes('--fetch')) {
  const m = await loadModel(name, modelsDir, { allowDownload: true, threads });
  // Written only once the model has loaded whole (QC36-5): an interrupted fetch leaves no marker and is fetched again.
  fs.writeFileSync(path.join(modelsDir, readyMarker(name)), new Date().toISOString());
  console.log(`Ready: ${m.model}, ${m.dims} dimensions, in ${modelsDir}.`);
  process.exit(0);
}

const model = await loadModel(name, modelsDir, { threads });
const server = createEmbedServer(model);
// Under systemd its port is a socket systemd holds (tensor-embed.socket, QC35-1).
const fd = inheritedFd(port);
const started = () => console.log(JSON.stringify({ level: 'info', msg: 'embedder started', model: model.model, dims: model.dims, host, port, socket: fd === null ? 'own' : 'systemd' }));
if (fd === null) server.listen(port, host, started);
else server.listen({ fd }, started);
const stop = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
