import { createHash } from 'node:crypto';

// Results of the pure, costly text checks (secrets.ts findSecrets and redactSecrets, ingest.ts redactOriginal,
// textrefs.ts references) for large texts, by the text's hash: the same text gives the same answer, so a long
// conversation checked once (in prewarm.ts's worker thread, before a batch is stored) isn't checked again on the
// thread that serves everyone. Only texts of at least MEMO_LIMITS.minChars are kept, the least recently used going first.

export const MEMO_LIMITS = {
  minChars: 32_768,
  maxEntries: 96,
  /** Characters (or bytes) of the texts behind the kept results, at most: about the results' own size. */
  maxSize: 128 * 1024 * 1024,
};

interface Entry {
  value: unknown;
  size: number;
}

const memo = new Map<string, Entry>();
let size = 0;
/**
 * Results a batch being stored needs, held apart from the LRU until that batch is done (prewarm.ts): however many
 * large texts a batch holds, none is evicted before the ingest reaches it. By batch, each released on its own.
 */
const pinned = new Map<number, Map<string, unknown>>();
let nextPin = 0;
/** Set in prewarm-worker.ts: every result of the batch in hand is kept (it is sent whole, then cleared). */
let retainAll = false;

export function setRetainAll(on: boolean): void {
  retainAll = on;
}

const hashOf = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** A copy a caller may change without changing what is kept (arrays and plain objects, one level). */
function copy<T>(v: T): T {
  if (Array.isArray(v)) return [...v] as T;
  if (v && typeof v === 'object' && !Buffer.isBuffer(v) && Object.getPrototypeOf(v) === Object.prototype) return { ...(v as object) } as T;
  return v;
}

function put(key: string, value: unknown, entrySize: number): void {
  const old = memo.get(key);
  if (old) {
    size -= old.size;
    memo.delete(key);
  }
  memo.set(key, { value, size: entrySize });
  size += entrySize;
  while (!retainAll && (memo.size > MEMO_LIMITS.maxEntries || size > MEMO_LIMITS.maxSize)) {
    const first = memo.keys().next().value as string;
    size -= memo.get(first)!.size;
    memo.delete(first);
  }
}

function lookup(key: string): { hit: true; value: unknown } | { hit: false } {
  for (const batch of pinned.values()) if (batch.has(key)) return { hit: true, value: batch.get(key) };
  const e = memo.get(key);
  if (!e) return { hit: false };
  memo.delete(key);
  memo.set(key, e);
  return { hit: true, value: e.value };
}

/**
 * Whether a text of this size is looked up and kept: a large one always; a small one only while a batch's results are
 * held (pinned) or being gathered (retainAll): a batch of many small items costs as much as one large one, and its
 * results must be there too. Otherwise a small text is quicker to check again than to hash.
 */
const memoizes = (n: number) => n >= MEMO_LIMITS.minChars || retainAll || pinned.size > 0;
const keeps = (n: number) => n >= MEMO_LIMITS.minChars || retainAll;

/** compute(text), kept by the text's hash (memoizes: kind names the function, so one memo serves several). */
export function memoized<T>(kind: string, text: string, compute: () => T): T {
  if (!memoizes(text.length)) return compute();
  const key = `${kind}:${hashOf(text)}`;
  const found = lookup(key);
  if (found.hit) return copy(found.value as T);
  const value = compute();
  if (keeps(text.length)) put(key, value, text.length);
  return copy(value);
}

/** The same for bytes (an original file), with extra inputs that change the answer (its type) in `variant`. */
export function memoizedBytes<T>(kind: string, bytes: Buffer, variant: string, compute: () => T): T {
  if (!memoizes(bytes.length)) return compute();
  const key = `${kind}:${variant}:${hashOf(bytes)}`;
  const found = lookup(key);
  if (found.hit) return copy(found.value as T);
  const value = compute();
  if (keeps(bytes.length)) put(key, value, bytes.length);
  return copy(value);
}

/** Every kept result (a worker thread's, to send to the main thread: prewarm.ts). */
export function exportMemo(): [string, unknown, number][] {
  return [...memo.entries()].map(([k, e]) => [k, e.value, e.size]);
}

/** A Buffer arrives from another thread as a plain Uint8Array: made a Buffer again (redactOriginal's bytes). */
function revive(v: unknown): unknown {
  return v && typeof v === 'object' && 'bytes' in v && (v as { bytes: unknown }).bytes instanceof Uint8Array && !Buffer.isBuffer((v as { bytes: unknown }).bytes)
    ? { ...(v as object), bytes: Buffer.from((v as { bytes: Uint8Array }).bytes) }
    : v;
}

/** Results computed elsewhere, by the same functions on the same texts (prewarm.ts's worker), into the LRU. */
export function importMemo(entries: [string, unknown, number][]): void {
  for (const [k, v, s] of entries) put(k, revive(v), s);
}

/** Results computed elsewhere, held for one batch until unpinMemo(its pin): none is evicted before it is used. */
export function pinMemo(entries: [string, unknown, number][]): number {
  const pin = ++nextPin;
  pinned.set(pin, new Map(entries.map(([k, v]) => [k, revive(v)])));
  return pin;
}

export function unpinMemo(pin: number): void {
  pinned.delete(pin);
}

/** Forgets everything (tests; the worker after each batch). */
export function clearMemo(): void {
  memo.clear();
  pinned.clear();
  size = 0;
}
