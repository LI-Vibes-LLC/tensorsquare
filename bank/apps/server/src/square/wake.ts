import { setWakeDispatcher, type WakeDispatcher } from '../wake.js';
import { squareModeOn } from './mode.js';

// Waking agents in Square mode (TensorSquare fork, docs/fork-ledger.md; B18). TensorBank 0.7 starts agents itself: work
// triggers (webhooks, ChatGPT workspace agents, Claude Code routines), schedules and MCP Events, each a request from this
// process to an address outside the host. In a Square the Square decides when an agent is woken (its wake
// subscriptions, its egress rules, its pause, its history), so nothing the Bank would send goes: every route but "no
// wake" (pull, which sends nothing) is answered here, recorded in the Bank's own log as not sent. The Bank's wake log, run
// states and retries stay as upstream has them.

const squareDispatcher: WakeDispatcher = {
  async dispatch(_db, _wake, target) {
    if (target.route === 'pull') return { outcome: 'not_sent', status: 'pull', error: null, retry: false };
    return { outcome: 'cancelled', status: 'square wakes agents', error: 'In a Square, agents are woken by the Square, not by TensorBank.', retry: false };
  },
};

/** In Square mode, the Bank sends no wakes of its own; plain TensorBank keeps its own delivery. */
export function squareWakes(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!squareModeOn(env)) return false;
  setWakeDispatcher(squareDispatcher);
  return true;
}
