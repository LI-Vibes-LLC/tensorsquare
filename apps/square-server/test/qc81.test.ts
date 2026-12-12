import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// QC81: B25's third round. QC81-1 (the Bank's package originals, numbers and JSON Lines) is tested in the Bank's own
// suite (bank/apps/server/test/square-originals.test.ts). Here, the owner app's queue of navigation writes against a
// Square that refuses a write from an older revision, as ops/nav.ts does; and the shell's scroll restore, by its source.

const root = path.resolve(import.meta.dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

interface Prefs {
  daily: string[];
  order: string[];
  folded: string[];
}
interface NavRead {
  nav: Prefs | null;
  rev: string;
}
interface NavIo {
  get(): Promise<NavRead>;
  put(body: Prefs | null, rev: string | undefined): Promise<NavRead>;
  fold(prefs: Prefs | null, folded: string[]): Prefs;
  conflict(): Error;
  isConflict(e: unknown): boolean;
  changedElsewhere(outside: number): void;
}
type NavOp = { fold: string[] } | { set: Prefs | null; base: number };
interface NavQueue {
  current(): { prefs: Prefs | null; rev: string | undefined; outside: number };
  loaded(r: NavRead): void;
  write(op: NavOp): { latest: () => boolean; kept: Promise<NavRead> };
}

/** apps/web/src/navQueue.ts, loaded as the web app has it (it is the web app's, not type-checked here). */
async function navQueue(io: NavIo): Promise<NavQueue> {
  const m = (await import(path.join(root, 'apps/web/src/navQueue.ts'))) as { navQueue(io: NavIo): NavQueue };
  return m.navQueue(io);
}

class Conflict extends Error {}

/** The Square's /ui/nav: a revision per write; a write from an older one refused. */
function fakeSquare(start: Prefs | null) {
  let stored = { nav: start, rev: 1 };
  const io: NavIo = {
    get: async () => ({ nav: stored.nav, rev: String(stored.rev) }),
    put: async (body, rev) => {
      await Promise.resolve();
      if (rev !== undefined && rev !== String(stored.rev)) throw new Conflict('changed');
      stored = { nav: body, rev: stored.rev + 1 };
      return { nav: stored.nav, rev: String(stored.rev) };
    },
    fold: (p, folded) => ({ ...(p ?? { daily: ['/'], order: ['/'], folded: [] }), folded }),
    conflict: () => new Conflict('refused'),
    isConflict: (e) => e instanceof Conflict,
    changedElsewhere: () => {},
  };
  return {
    io,
    /** Another tab or browser saves. */
    elsewhere: (nav: Prefs) => (stored = { nav, rev: stored.rev + 1 }),
    now: () => stored.nav,
  };
}

const mine: Prefs = { daily: ['/'], order: ['/', '/work'], folded: [] };
const theirs: Prefs = { daily: ['/', '/presence'], order: ['/presence', '/', '/work'], folded: [] };

describe('QC81-3: folds queued before another tab’s change', () => {
  it('each applies to the arrangement as last confirmed, so that change is kept', async () => {
    const sq = fakeSquare(mine);
    const q = await navQueue(sq.io);
    q.loaded(await sq.io.get());
    sq.elsewhere(theirs);
    const a = q.write({ fold: ['admin'] });
    const b = q.write({ fold: ['admin', 'reach'] });
    await Promise.all([a.kept, b.kept]);
    expect(sq.now()).toEqual({ ...theirs, folded: ['admin', 'reach'] });
    expect(a.latest()).toBe(false);
    expect(b.latest()).toBe(true);
  });
});

describe('QC81-2: Customize’s draft after a change elsewhere', () => {
  it('is refused, and refused again on a second Save, never saved with the newer revision', async () => {
    const sq = fakeSquare(mine);
    let outside = 0;
    const q = await navQueue({ ...sq.io, changedElsewhere: (n) => (outside = n) });
    q.loaded(await sq.io.get());
    const base = q.current().outside;
    sq.elsewhere(theirs);
    const draft: Prefs = { daily: ['/', '/work'], order: ['/', '/work'], folded: [] };
    await expect(q.write({ set: draft, base }).kept).rejects.toBeInstanceOf(Conflict);
    expect(outside).toBe(1);
    await expect(q.write({ set: draft, base }).kept).rejects.toBeInstanceOf(Conflict);
    expect(sq.now()).toEqual(theirs);
    // Opened again on the current arrangement: its Save is kept.
    await q.write({ set: draft, base: q.current().outside }).kept;
    expect(sq.now()).toEqual(draft);
    // And the dialog closes on a refusal, so its draft goes with it.
    expect(read('apps/web/src/components/Sidebar.tsx')).toContain('if (e instanceof ApiError && e.status === 409) onClose();');
  });

  it('a fold this tab queued meanwhile, then learnt of a change through, refuses a draft from before it', async () => {
    const sq = fakeSquare(mine);
    const q = await navQueue(sq.io);
    q.loaded(await sq.io.get());
    const base = q.current().outside;
    sq.elsewhere(theirs);
    await q.write({ fold: ['admin'] }).kept;
    await expect(q.write({ set: mine, base }).kept).rejects.toBeInstanceOf(Conflict);
    expect(sq.now()).toEqual({ ...theirs, folded: ['admin'] });
  });
});

describe('QC81-4: the shell’s scroll restore', () => {
  it('stops once the owner has moved on, and when the shell goes', () => {
    const shell = read('packages/shell/src/Shell.tsx');
    expect(shell).toContain('if (!el || at() !== saved.href) return;');
    expect(shell).toContain('return () => window.clearTimeout(timer);');
  });
});
