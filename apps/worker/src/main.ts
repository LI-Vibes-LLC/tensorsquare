// The worker's own entry (B10): not the HTTP app's modules, to stay within 80 MB idle.
import { closeSquare, openSquare, Worker } from '@tensorsquare/square-server/worker';

// The worker process of one Square: custody shipping, A2A pushes, request sweeps, retention.
// A separate process, so a slow agent endpoint or custodian never holds up the owner's app.

const sq = openSquare();
const worker = new Worker(sq);
console.log(JSON.stringify({ level: 'info', msg: 'worker started', handle: sq.config.handle, custody: sq.journal.custody.kind }));
const stop = () => {
  worker.stop();
  setTimeout(() => {
    closeSquare(sq);
    process.exit(0);
  }, 1500).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
void worker.run(1000);
