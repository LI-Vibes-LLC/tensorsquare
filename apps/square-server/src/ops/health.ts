import type { Request, Response } from 'express';
import type { Square } from '../square.js';

// /healthz for the image (A2, OS-6), when TS_HEALTH=full. In the container no process is restarted on its own: if one
// ends, the supervisor stops the others and the container exits for the host to restart it. So the server answering
// means this run's processes are the current ones, and health checks two more things, on each request:
// - the worker is working: its newest heartbeat row (worker_loops.last_run_ms) is under a minute old. Wall clock: a
//   clock set back or forward by more than that misreads it until the worker writes again (docs/container.md);
// - the Bank answers its own /healthz on loopback within two seconds.
// Requests at the same moment share one check, and a result is reused for a second, so a burst costs one database read
// and one loopback call a second. The route answers {ok} only; a change of either part is logged with its name.
// Unset, /healthz is the shell's (shell.ts).

export const WORKER_FRESH_MS = 60_000;
const REUSE_MS = 1_000;
const BANK_TIMEOUT_MS = 2_000;

async function probeBank(url: string | null): Promise<boolean> {
  if (!url) return false;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(BANK_TIMEOUT_MS), redirect: 'error' });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

export function fullHealth(sq: Square, opts: { now?: () => number; probe?: () => Promise<boolean> } = {}) {
  const now = opts.now ?? Date.now;
  const url = sq.config.bank ? new URL('/healthz', sq.config.bank.mcpUrl).href : null;
  const probe = opts.probe ?? (() => probeBank(url));
  const newest = sq.db.prepare('SELECT MAX(last_run_ms) AS t FROM worker_loops');
  const state: Record<'worker' | 'bank', boolean | null> = { worker: null, bank: null };
  const note = (part: 'worker' | 'bank', up: boolean) => {
    const was = state[part];
    state[part] = up;
    if (was === up || (was === null && up)) return;
    console.log(JSON.stringify({ level: up ? 'info' : 'error', msg: up ? 'health: back' : 'health: not answering', part }));
  };
  const check = async (): Promise<boolean> => {
    let worker = false;
    try {
      const t = (newest.get() as { t: number | null }).t;
      worker = t !== null && Math.abs(now() - t) <= WORKER_FRESH_MS;
    } catch {
      worker = false;
    }
    const bank = await probe();
    note('worker', worker);
    note('bank', bank);
    return worker && bank;
  };
  let pending: Promise<boolean> | null = null;
  let last: { ok: boolean; at: number } | null = null;
  return async (_req: Request, res: Response): Promise<void> => {
    res.set('cache-control', 'no-store');
    let ok: boolean;
    if (last && Math.abs(now() - last.at) < REUSE_MS) ok = last.ok;
    else {
      pending ??= check()
        .catch(() => false)
        .then((r) => {
          last = { ok: r, at: now() };
          pending = null;
          return r;
        });
      ok = await pending;
    }
    if (ok) res.json({ ok: true });
    else res.status(503).json({ ok: false });
  };
}
