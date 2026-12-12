import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { DB } from '../src/db/db.js';
import { closeHandoff, createHandoff, pruneHandoffs } from '../src/handoffs.js';
import { createPrincipal } from '../src/principals.js';
import { squareHandoff } from '../src/square/handoffs.js';
import { setSquareMode } from '../src/square/mode.js';
import { makeDeps } from './helpers.js';

// TensorSquare fork (docs/fork-ledger.md), broad QC3-1: a handoff the Square carried that the hourly cleanup deletes at
// the end of its keeping period is recorded as expired first, so the Square's recovery drill (deploy/recovery.sh) can
// tell a receiver's opened handoff that ended normally from one that was lost. Plain TensorBank deletes as before.

afterEach(() => setSquareMode(undefined));

const DAY = 86400_000;

/** Two projected agents, three handoffs the Square carried between them and one the owner made. */
function seeded() {
  const { db } = makeDeps();
  const fable = createPrincipal(db, { kind: 'agent', name: 'Fable' });
  const sonnet = createPrincipal(db, { kind: 'agent', name: 'Sonnet' });
  db.exec('CREATE TABLE IF NOT EXISTS square_principals (id TEXT PRIMARY KEY, projected_at TEXT NOT NULL)');
  for (const p of [fable, sonnet]) db.prepare('INSERT INTO square_principals (id, projected_at) VALUES (?, ?)').run(p.id, new Date().toISOString());
  const carry = (n: number) =>
    squareHandoff(db, { ref: `msg_${n}:${sonnet.id}`, from: fable.id, to: sonnet.id, goal: `Summarise part ${n}`, questions: [], record_ids: [], exclude: [], project: null }).handoff_id;
  const expires = carry(1);
  const stillOpen = carry(2);
  const recentlyClosed = carry(3);
  const owners = createHandoff(db, 'owner', { to: 'Sonnet', goal: 'The owner’s own handoff' }).id;
  closeHandoff(db, expires, 'owner');
  closeHandoff(db, recentlyClosed, 'owner');
  closeHandoff(db, owners, 'owner');
  // Closed two days from now, as seen by a cleanup 91 days from now: still inside its keeping period.
  db.prepare('UPDATE handoffs SET closed_at = ? WHERE id = ?').run(new Date(Date.now() + 2 * DAY).toISOString(), recentlyClosed);
  return { db, expires, stillOpen, recentlyClosed, owners };
}

const present = (db: DB, id: string) => !!db.prepare('SELECT 1 FROM handoffs WHERE id = ?').get(id);
const hasTable = (db: DB, t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

describe('Square mode: a carried handoff that expires is recorded before it goes (broad QC3-1)', () => {
  it('records the closed, expired carried handoff (with when it closed) and deletes it; keeps the rest unrecorded', () => {
    setSquareMode(randomBytes(32));
    const s = seeded();
    const closedAt = (s.db.prepare('SELECT closed_at FROM handoffs WHERE id = ?').get(s.expires) as { closed_at: string }).closed_at;
    expect(pruneHandoffs(s.db, Date.now() + 91 * DAY)).toBe(2);
    expect(present(s.db, s.expires)).toBe(false);
    expect(present(s.db, s.owners)).toBe(false);
    expect(present(s.db, s.stillOpen)).toBe(true);
    expect(present(s.db, s.recentlyClosed)).toBe(true);
    const rows = s.db.prepare('SELECT handoff_id, closed_at FROM square_handoff_expiries').all();
    // Only the carried one: the owner's own is never named by the Square; an open or recent one isn't gone.
    expect(rows).toEqual([{ handoff_id: s.expires, closed_at: closedAt }]);
    // The Bank's own record of what it carried stays, so the drill can match the expiry to the Square's message.
    expect(s.db.prepare('SELECT ref FROM square_handoffs WHERE handoff_id = ?').get(s.expires)).toBeTruthy();
    // A second pass changes nothing.
    expect(pruneHandoffs(s.db, Date.now() + 91 * DAY)).toBe(0);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM square_handoff_expiries').get()).toEqual({ n: 1 });
  });

  it('before the Square has carried any handoff, the cleanup records nothing and makes no table', () => {
    setSquareMode(randomBytes(32));
    const { db } = makeDeps();
    createPrincipal(db, { kind: 'agent', name: 'Sonnet' });
    const id = createHandoff(db, 'owner', { to: 'Sonnet', goal: 'The owner’s own handoff' }).id;
    closeHandoff(db, id, 'owner');
    expect(pruneHandoffs(db, Date.now() + 91 * DAY)).toBe(1);
    expect(hasTable(db, 'square_handoff_expiries')).toBe(false);
  });

  it('plain TensorBank: the same cleanup deletes the same handoffs and writes nothing of the fork’s', () => {
    setSquareMode(null);
    const s = seeded();
    expect(pruneHandoffs(s.db, Date.now() + 91 * DAY)).toBe(2);
    expect(present(s.db, s.expires)).toBe(false);
    expect(present(s.db, s.stillOpen)).toBe(true);
    expect(hasTable(s.db, 'square_handoff_expiries')).toBe(false);
  });
});
