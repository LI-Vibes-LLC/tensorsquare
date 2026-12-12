import { AsyncLocalStorage } from 'node:async_hooks';

// The credential a call to /mcp came with, carried through everything the call does (QC25-4). An app's sign-in
// (oauth/oauth.ts) can end while a call is in progress (signed out, a token reused, sign-in turned off, the token
// expired): what it is waiting on is then neither sent (egress checks before anything leaves) nor handed back
// (guarded checks before and after the tool). Agent keys are checked through the agent itself, as before.

const current = new AsyncLocalStorage<{ live: () => boolean }>();

export function withCredential<T>(live: (() => boolean) | null, fn: () => T): T {
  return live ? current.run({ live }, fn) : fn();
}

/** Whether the credential of the call in progress (if it came with one that can end) is still good. */
export function credentialLive(): boolean {
  const c = current.getStore();
  return !c || c.live();
}
