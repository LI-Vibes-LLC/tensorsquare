// While a change of version is not over (upgrade.journal), the first thing somebody really changes here is written into it. From then on the backup from before is never put back over the data by itself (bin/recover.sh).
// Written right before the first row is, so a program that dies in the middle has then said so. Whoever only looks, asks whether something is done yet, or is refused before anything was written, has not used it.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './core/db.ts';

export interface Use {
  /** Somebody does something here: what is written because of it, also a while later, is use. What this app writes by itself is not. */
  <T>(work: () => T | Promise<T>): Promise<T>;
  /** The same for something that is not one piece of work. */
  now(): void;
}
/** `home`: TensorSquare's own folder. `release`: the folder this copy runs from. */
export function noteUse(home: string | null, release: string, db: Pick<Db, 'onWrite'>): Use {
  const file = path.join(home ?? '', 'upgrade.journal'), by = new AsyncLocalStorage<true>();
  let open = false;
  try {
    open = !!home && fs.readFileSync(file, 'utf8').split('\n').includes(`to_app=releases/${path.basename(release)}`);
  } catch { /* nothing is under way */ }
  const over = () => { open = false; db.onWrite = null; };
  /** The last word counts (`of` in bin/recover.sh). */
  const say = (used: 'yes' | 'no') => {
    if (fs.existsSync(file)) try {
      fs.appendFileSync(file, `used=${used}\n`, { flush: true });
    } catch {
      // No room to write it down. Without the journal nothing is put back either.
      if (used === 'yes') fs.rmSync(file, { force: true });
    } else over(); // it is over
  };
  // Before each row, and once more with how many there were. One that found nothing to change was no use, so that is taken back.
  if (open) db.onWrite = (rows) => {
    if (!by.getStore()) return;
    if (rows === null) say('yes');
    else if (rows) over();
    else say('no');
  };
  return Object.assign(async <T>(work: () => T | Promise<T>): Promise<T> => (open ? by.run(true, work) : work()), { now: () => { if (open) { say('yes'); over(); } } });
}
