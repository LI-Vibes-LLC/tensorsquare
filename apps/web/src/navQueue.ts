import type { NavPrefs } from './components/Sidebar';
import type { SectionId } from './destinations';

// Every write of the navigation arrangement (a section folded or opened, Customize's Save and Reset) goes through one
// sequence (QC77-6): each is sent once the one before it has answered. Every write is made from the arrangement as the
// Square last confirmed it to this tab, and carries its revision (QC80-4), so one made from an older arrangement is
// refused and another tab's or browser's newer one is never overwritten.
//  - A fold is queued as the sections to fold, not as a whole arrangement (QC81-3): when its turn comes it is applied to
//    the arrangement as last confirmed, so a fold queued before another tab's change, found meanwhile, keeps that change.
//    Refused because the arrangement changed elsewhere, it is applied to the current one (one more try).
//  - Customize's Save or Reset is a whole arrangement, made from the one it opened on (`base`, the count of changes
//    elsewhere this tab knew of then: QC81-2). It is refused without being sent once this tab has learnt of a later one,
//    and refused if the Square says so (and the count goes up).
// No React here, so it is tested on its own (apps/square-server/test/qc81.test.ts).

export interface NavRead {
  nav: NavPrefs | null;
  rev: string;
}

export type NavOp = { fold: SectionId[] } | { set: NavPrefs | null; base: number };

export interface NavIo {
  get(): Promise<NavRead>;
  /** Keeps `body`, made from revision `rev` (undefined: never loaded, so nothing to check). */
  put(body: NavPrefs | null, rev: string | undefined): Promise<NavRead>;
  /** `prefs` with these sections folded, the rest as they are. */
  fold(prefs: NavPrefs | null, folded: SectionId[]): NavPrefs;
  /** The error a refused write settles with. */
  conflict(): Error;
  isConflict(e: unknown): boolean;
  /** This tab learnt the arrangement changed elsewhere: the count of such changes. */
  changedElsewhere(outside: number): void;
}

export function navQueue(io: NavIo) {
  let base: { prefs: NavPrefs | null; rev: string | undefined; outside: number } = { prefs: null, rev: undefined, outside: 0 };
  let chain: Promise<unknown> = Promise.resolve();
  let latest = 0;
  const elsewhere = (fresh: NavRead) => {
    base = { prefs: fresh.nav, rev: fresh.rev, outside: base.outside + 1 };
    io.changedElsewhere(base.outside);
  };
  return {
    /** The arrangement as last confirmed. */
    current: () => base,
    /** A load's answer. */
    loaded(r: NavRead) {
      base = { ...base, prefs: r.nav, rev: r.rev };
    },
    write(op: NavOp): { latest: () => boolean; kept: Promise<NavRead> } {
      const mine = ++latest;
      const sent = chain.then(async () => {
        // Never loaded (it failed): read first, so a fold never replaces an arrangement this tab hasn't seen.
        if (base.rev === undefined) {
          const fresh = await io.get();
          base = { ...base, prefs: fresh.nav, rev: fresh.rev };
        }
        const b = base;
        if ('set' in op && op.base !== b.outside) throw io.conflict();
        try {
          return await io.put('set' in op ? op.set : io.fold(b.prefs, op.fold), b.rev);
        } catch (e) {
          if (!io.isConflict(e)) throw e;
          const fresh = await io.get();
          elsewhere(fresh);
          if ('set' in op) throw io.conflict();
          return await io.put(io.fold(fresh.nav, op.fold), fresh.rev);
        }
      });
      const kept = sent.then((out) => {
        base = { ...base, prefs: out.nav, rev: out.rev };
        return out;
      });
      chain = kept.catch(() => undefined);
      return { latest: () => mine === latest, kept };
    },
  };
}
