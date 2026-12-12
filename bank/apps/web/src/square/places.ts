// Where a Bank inside a Square doesn't take you (TensorSquare's fork, docs/fork-ledger.md): one rule, read by the Bank's
// own registry (destinations.ts, through square.tsx) and by the Square's generated one (dev/bank-destinations.mjs
// bundles this file), so the two can't drift (QC77-2, QC77-4). No React and no CSS: the generator runs it in Node.

/** '' in plain TensorBank; '/bank' inside a Square (built with `vite build --base /bank/`). */
export const BASE = import.meta.env.BASE_URL.replace(/\/+$/, '');
export const SQUARE = BASE !== '';

/**
 * Inside a Square the Square owns these: its Today, its agents (memory access is set from each agent there), the owner's
 * account, and setting up (the Square's Setup says which of Connections, Agents and Workers you need; the Bank's guided
 * start, /start, is refused by the Square's proxy). Their screens still open from a link (Today, Setup and the guided
 * start open the Square's own: square.tsx squareAway); they are just not in the sidebar, the palette or the phone's tab bar.
 */
const SQUARE_OWNED = new Set(['/', '/connections', '/agents', '/access', '/setup', '/start']);

/**
 * Places on the Bank's other screens whose changes the Square refuses (apps/square-server/src/bank/proxy.ts), by address:
 * a place is refused when its path is this one and its address carries each of these values. In their place the Bank's
 * screen says where the Square does it (square.tsx).
 */
const SQUARE_REFUSED: { path: string; query: Record<string, string> }[] = [
  // Restoring over the Bank (the proxy refuses /restore): Operations' Backups and restore tab and its cards.
  { path: '/operations', query: { tab: 'restore' } },
  // Its triggers, "Wake a worker" on Workers (the proxy refuses changes to /triggers): the Square's Schedules wake agents.
  { path: '/operations', query: { tab: 'workers', show: 'Wake a worker' } },
  // Its own account (password, recovery codes, sessions): the owner's account is the Square's.
  { path: '/settings', query: { show: 'Account' } },
  // Its time zone (QC78-2): the owner's, set in the Square's Schedules (the proxy refuses changing it here). The card
  // still shows it, with its quiet hours (square.tsx SquareZone).
  { path: '/settings', query: { show: 'Time and quiet hours' } },
];

/**
 * Whether the Square offers Google (N2: off unless the operator sets TS_GOOGLE=on). Told by the Square's
 * answer to /session (apps/square-server/src/bank/proxy.ts); plain TensorBank always offers it.
 */
let squareGoogle = true;
export function setSquareGoogle(on: boolean): void {
  squareGoogle = on;
}
export const googleOffered = (): boolean => !SQUARE || squareGoogle;

/** A sidebar screen ('/library') the Bank lists: in a Square, not one the Square owns. */
export function inSquareNav(to: string): boolean {
  return !SQUARE || !SQUARE_OWNED.has(to);
}

/** A place (a screen, a tab or a card: '/operations?tab=workers&show=…') the Bank offers: in a Square, neither on a
 * screen the Square owns nor one it refuses (B23, QC77-2, QC77-4; destinations.ts). */
export function inSquarePlace(to: string): boolean {
  if (!SQUARE) return true;
  const u = new URL(to, 'http://x');
  if (SQUARE_OWNED.has(u.pathname)) return false;
  return !SQUARE_REFUSED.some((r) => r.path === u.pathname && Object.entries(r.query).every(([k, v]) => u.searchParams.get(k) === v));
}

/**
 * A phone's tab bar without the Square's own screens, each place they leave filled from `fill` (screens not already on
 * it): as shipped, Review takes Today's place inside a Square; a bar this phone kept is filled from the shipped one
 * (QC78-4: one kept before the Square owned its screens would otherwise show them again).
 */
export function squareTabBar(bar: string[], fill: string[] = ['/review']): string[] {
  if (!SQUARE) return bar;
  const kept = bar.filter(inSquareNav);
  for (const to of fill) if (kept.length < bar.length && inSquareNav(to) && !kept.includes(to)) kept.push(to);
  return kept;
}
