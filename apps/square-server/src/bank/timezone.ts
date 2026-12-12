import type { Square } from '../square.js';
import { chosenTimeZone, renumberTimeZone } from '../schedule/schedules.js';

// The owner's time zone reaches the Bank (B21): TensorBank keeps its own (its morning briefing, weekly review and built-in
// schedules run in it), UTC until set. The owner sets one in the Square (Schedules), and the Bank is told whenever it holds
// an older command: at once after a change (kickBankTimeZone) and on each pass of the worker's Bank loop. Commands are
// numbered with the zone (QC70-12: the number and the zone are written together, and the Bank applies only a newer
// number), so a pass that read an older zone can never undo a newer one. Until the owner has chosen one, the Bank's own
// setting is left alone. A Bank holding a later number with another zone (kept past a restore of an older Square, or
// sent a mismatched pair: QC71-5) is given the owner's choice numbered above its own.

export async function syncBankTimeZone(sq: Square): Promise<'sent' | 'unchanged'> {
  if (!sq.bank) return 'unchanged';
  const want = chosenTimeZone(sq);
  if (!want) return 'unchanged';
  const r = await sq.bank.admin('GET', '/square/time-zone');
  if (r.status !== 200) throw new Error(`TensorBank didn’t say its time zone (${r.status})`);
  const b = r.body as { time_zone?: unknown; rev?: unknown } | null;
  const held = Number.isSafeInteger(b?.rev) ? (b!.rev as number) : 0;
  if (held >= want.rev && b?.time_zone === want.time_zone) return 'unchanged';
  const cmd = held >= want.rev ? renumberTimeZone(sq, want, held) : want;
  if (!cmd) return 'unchanged';
  const put = await sq.bank.admin('PUT', '/square/time-zone', cmd);
  if (put.status !== 200) throw new Error(`TensorBank refused the time zone (${put.status})`);
  // Not applied: the Bank took a later number meanwhile; the next pass looks again.
  return (put.body as { applied?: unknown } | null)?.applied === false ? 'unchanged' : 'sent';
}

let kicked: Promise<unknown> = Promise.resolve();

export function kickBankTimeZone(sq: Square): void {
  if (!sq.bank) return;
  kicked = kicked.then(() => syncBankTimeZone(sq)).catch(() => undefined);
}
