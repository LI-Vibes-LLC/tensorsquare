import fs from 'node:fs';
import path from 'node:path';
import type { Square } from '../square.js';
import { planDir, planSealer, removeDurable, writeAtomic, type RouteId, type TokenSet } from './store.js';

// The ChatGPT plan's token set (OS-12): the only code that opens or writes tokens.v1 (the vault's missing-key
// check, vault/vault.ts, only tests that a file of that name exists, failing closed: rc5-19). Only
// plan/worker.ts imports this file; a test fails on any other importer, and on any server path that reads the file
// (B2 consult 4). The server knows what it needs from the worker's status record (plan/status.ts), never from here.

const context = (route: RouteId, clientId: string) => `plan:${route}:${clientId}`;
const file = (sq: Square) => path.join(planDir(sq), 'tokens.v1');

/** The active token set. */
export function loadTokens(sq: Square): TokenSet | null {
  if (!fs.existsSync(file(sq))) return null;
  const head = JSON.parse(fs.readFileSync(file(sq), 'utf8')) as { v: 1; route: RouteId; client_id: string; sealed: string };
  return JSON.parse(planSealer(sq).open(head.sealed, context(head.route, head.client_id))) as TokenSet;
}

/** Replaces the token set as a whole, under the token lock. */
export function saveTokens(sq: Square, t: TokenSet): void {
  const sealed = planSealer(sq).seal(JSON.stringify(t), context(t.route, t.client_id));
  writeAtomic(file(sq), JSON.stringify({ v: 1, route: t.route, client_id: t.client_id, sealed }));
}

export function clearTokens(sq: Square): void {
  removeDurable(file(sq));
}

export function hasTokens(sq: Square): boolean {
  return fs.existsSync(file(sq));
}
