import { describe, expect, it } from 'vitest';
import { compareBriefs } from '../src/briefdiff.js';
import { afterBrief, briefStatus, refreshBrief, scheduleBriefs } from '../src/digests.js';
import { readable } from '../src/memory.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { renameProject } from '../src/projects.js';
import { reconcileBriefs } from '../src/restore.js';
import { getRecord, insertRecord, setLifecycle, setReviewState } from '../src/records.js';
import { setSetting } from '../src/settings.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { makeDeps } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
  const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Fenna inbox', perHour: 60 } }));
  for (const t of ['Kickoff', 'Supplier call']) insertRecord(db, { kind: 'source', type: 'note', title: t, project: 'Launch', source: 'manual', bodyMd: `${t}: the launch is in March.`, originKind: 'owner', reviewState: 'confirmed' });
  /** A brief as the worker's submission stores it (work.ts calls afterBrief in submitResult). */
  const brief = (body: string, basis = 'b1') => {
    const id = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: body, originKind: 'ai', reviewState: 'unreviewed' });
    afterBrief(db, { project: 'Launch', project_folded: 'launch', basis }, id);
    return id;
  };
  const row = () => db.prepare('SELECT * FROM briefs WHERE project_folded = ?').get('launch') as { brief_record_id: string; pending_record_id: string | null; accepted_at: string | null; rejected_basis: string | null };
  return { db, app: getPrincipal(db, app.id)!, bot: getPrincipal(db, bot.id)!, brief, row };
}

describe('living briefs (J)', () => {
  it('until the owner accepts one, a new brief is current at once (as before)', () => {
    const { brief, row, db } = setup();
    const a = brief('## Status\nMarch.');
    const b = brief('## Status\nApril.', 'b2');
    expect(row()).toMatchObject({ brief_record_id: b, pending_record_id: null, accepted_at: null });
    expect(getRecord(db, a)!.lifecycle_state).toBe('superseded');
  });

  it('once accepted, a newer brief waits; bots read the accepted one unless the owner lets them read the newest', () => {
    const { db, app, bot, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    expect(row().accepted_at).not.toBeNull();
    const b = brief('## Status\nApril.\n\n## Risks\nThe supplier.', 'b2');
    expect(row()).toMatchObject({ brief_record_id: a, pending_record_id: b });
    expect(getRecord(db, a)!.lifecycle_state).toBe('active');
    expect(readable(db, bot, a)).toBe(true);
    expect(readable(db, bot, b)).toBe(false);
    // The owner's apps see both.
    expect(readable(db, app, b)).toBe(true);
    setSetting(db, 'briefs.bots_read', 'newest');
    expect(readable(db, bot, b)).toBe(true);
    setSetting(db, 'briefs.bots_read', null);
    // The hub's comparison: a changed section and an added one.
    const cmp = compareBriefs(getRecord(db, a)!.body_md, getRecord(db, b)!.body_md);
    expect(cmp.changed.map((c) => c.name)).toEqual(['Status']);
    expect(cmp.added.map((c) => c.name)).toEqual(['Risks']);
    expect(briefStatus(db, 'Launch')).toMatchObject({ pending_record_id: b });
  });

  it('accepting the pending one makes it current; a newer pending one replaces the older', () => {
    const { db, bot, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    const c = brief('## Status\nMay.', 'b3');
    expect(getRecord(db, b)!.lifecycle_state).toBe('superseded');
    expect(row().pending_record_id).toBe(c);
    setReviewState(db, c, 'confirmed');
    expect(row()).toMatchObject({ brief_record_id: c, pending_record_id: null });
    expect(getRecord(db, a)!.lifecycle_state).toBe('superseded');
    expect(readable(db, bot, c)).toBe(true);
  });

  it('rejecting the pending one archives it, and the same inputs aren’t written up again', () => {
    const { db, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    // Queued from the inputs as they are now, then rejected.
    db.prepare("UPDATE briefs SET updated_at = '2020-01-01T00:00:00.000Z'").run();
    expect(scheduleBriefs(db)).toHaveLength(1);
    const work = db.prepare("SELECT params FROM work_items WHERE task = 'brief' AND status = 'pending'").get() as { params: string };
    const basis = (JSON.parse(work.params) as { basis: string }).basis;
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = 'brief'").run();
    const b = brief('## Status\nApril.', basis);
    setReviewState(db, b, 'rejected');
    expect(row()).toMatchObject({ brief_record_id: a, pending_record_id: null, rejected_basis: basis });
    expect(getRecord(db, b)!.lifecycle_state).toBe('archived');
    db.prepare("UPDATE briefs SET updated_at = '2020-01-01T00:00:00.000Z'").run();
    expect(scheduleBriefs(db)).toHaveLength(0);
    expect(refreshBrief(db, 'Launch')).toBe('current');
    // A new input: written again, Refresh now not held to the once-a-day limit.
    insertRecord(db, { kind: 'source', type: 'note', title: 'Delay', project: 'Launch', source: 'manual', bodyMd: 'The launch slips a week.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE briefs SET updated_at = ?").run(new Date().toISOString());
    expect(scheduleBriefs(db)).toHaveLength(0);
    expect(refreshBrief(db, 'Launch')).toBe('queued');
    expect(refreshBrief(db, 'Launch')).toBe('queued_already');
  });

  it('rejecting the accepted one ends the acceptance: a waiting one is retired, not made current (QC390-3)', () => {
    const { db, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    setReviewState(db, a, 'rejected');
    expect(row()).toMatchObject({ brief_record_id: a, pending_record_id: null, accepted_at: null });
    expect(getRecord(db, b)!.lifecycle_state).toBe('archived');
  });

  it('a change only in whitespace is not a change', () => {
    const cmp = compareBriefs('## Status\nThe launch  is in March.\n', '## Status\n\nThe launch is in\nMarch.');
    expect(cmp).toMatchObject({ changed: [], added: [], removed: [], unchanged: 1 });
  });
});

describe('QC390', () => {
  it('QC390-1: a waiting brief stays held when it is replaced or its project merges away', () => {
    const { db, bot, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    const c = brief('## Status\nMay.', 'b3');
    expect(getRecord(db, b)!.lifecycle_state).toBe('superseded');
    expect(readable(db, bot, b)).toBe(false);
    expect(readable(db, bot, c)).toBe(false);
    // Merged into a project with its own brief: the waiting one is retired, still held.
    for (const t of ['One', 'Two']) insertRecord(db, { kind: 'source', type: 'note', title: t, project: 'Other', source: 'manual', bodyMd: `${t} note.`, originKind: 'owner', reviewState: 'confirmed' });
    const o = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Other: current state', project: 'Other', source: 'tensorbank', bodyMd: '## Status\nFine.', originKind: 'ai', reviewState: 'unreviewed' });
    afterBrief(db, { project: 'Other', project_folded: 'other', basis: 'o1' }, o);
    renameProject(db, 'Launch', 'Other');
    expect(row()).toBeUndefined();
    expect(getRecord(db, c)!.lifecycle_state).toBe('archived');
    expect(readable(db, bot, c)).toBe(false);
  });

  it('QC390-3 and 4: rejecting the accepted brief retires the waiting one, and its inputs are written up again', () => {
    const { db, bot, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    // A newer one, from the inputs as they are now, rejected.
    db.prepare("UPDATE briefs SET updated_at = '2020-01-01T00:00:00.000Z'").run();
    scheduleBriefs(db);
    const basis = (JSON.parse((db.prepare("SELECT params FROM work_items WHERE task = 'brief' AND status = 'pending'").get() as { params: string }).params) as { basis: string }).basis;
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = 'brief'").run();
    const b = brief('## Status\nApril.', basis);
    setReviewState(db, b, 'rejected');
    expect(row().rejected_basis).toBe(basis);
    expect(refreshBrief(db, 'Launch')).toBe('current');
    // Then the accepted one rejected too: nothing is left to keep, so the same inputs are written up again.
    setReviewState(db, a, 'rejected');
    expect(row()).toMatchObject({ pending_record_id: null, accepted_at: null, rejected_basis: null });
    expect(readable(db, bot, b)).toBe(false);
    expect(refreshBrief(db, 'Launch')).toBe('queued');
  });

  it('QC390-5: accepting a waiting brief archived since retires it; the accepted one stays current', () => {
    const { db, bot, brief, row } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(db, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    setLifecycle(db, b, 'archived');
    setReviewState(db, b, 'confirmed');
    expect(row()).toMatchObject({ brief_record_id: a, pending_record_id: null });
    expect(getRecord(db, a)!.lifecycle_state).toBe('active');
    expect(readable(db, bot, b)).toBe(false);
  });

  it('QC390-2: a restore keeps the stricter setting and every hold of the earlier bank', () => {
    // The earlier bank: an accepted brief and a newer one held for review, bots reading the accepted one.
    const { db: prev, brief } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(prev, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    // The restored bank: the same records, from a backup taken with bots reading the newest, no hold, nothing accepted.
    const restored = new Database(prev.serialize());
    restored.prepare('DELETE FROM brief_proposals').run();
    restored.prepare('UPDATE briefs SET accepted_at = NULL').run();
    setSetting(restored, 'briefs.bots_read', 'newest');
    reconcileBriefs(restored, prev);
    expect((restored.prepare('SELECT value FROM app_settings WHERE key = ?').get('briefs.bots_read') as { value: string } | undefined)?.value).toBeUndefined();
    expect((restored.prepare('SELECT state FROM brief_proposals WHERE record_id = ?').get(b) as { state: string }).state).toBe('waiting');
    expect((restored.prepare('SELECT accepted_at FROM briefs').get() as { accepted_at: string | null }).accepted_at).not.toBeNull();
    restored.close();
  });
});

describe('QC391', () => {
  it('QC391-1: a brief replaced before migration 192 is held by the repair', () => {
    const { db, bot, brief } = setup();
    const a = brief('## Status\nMarch.');
    const old = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: '## Status\nFebruary.', originKind: 'ai', reviewState: 'unreviewed' });
    db.prepare("UPDATE records SET lifecycle_state = 'superseded' WHERE id = ?").run(old);
    // As a bank at schema 192 had it: no review table, the indexes not unique.
    db.exec('DROP TABLE brief_review; DROP INDEX briefs_current; CREATE INDEX briefs_current ON briefs (brief_record_id); DROP INDEX briefs_pending; CREATE INDEX briefs_pending ON briefs (pending_record_id) WHERE pending_record_id IS NOT NULL;');
    db.exec(MIGRATIONS.find((m) => m.version === 193)!.sql);
    expect(readable(db, bot, old)).toBe(false);
    expect(readable(db, bot, a)).toBe(true);
  });

  it('QC391-2: a restore keeps the stricter hold: retired over waiting', () => {
    const { db: prev, brief } = setup();
    const a = brief('## Status\nMarch.');
    setReviewState(prev, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    // The backup: B waiting. Today: B replaced by C, so retired.
    const restored = new Database(prev.serialize());
    brief('## Status\nMay.', 'b3');
    setSetting(prev, 'briefs.bots_read', 'newest');
    setSetting(restored, 'briefs.bots_read', 'newest');
    reconcileBriefs(restored, prev);
    expect((restored.prepare('SELECT state FROM brief_proposals WHERE record_id = ?').get(b) as { state: string }).state).toBe('retired');
    expect((restored.prepare('SELECT pending_record_id FROM briefs').get() as { pending_record_id: string | null }).pending_record_id).toBeNull();
    expect((restored.prepare('SELECT lifecycle_state FROM records WHERE id = ?').get(b) as { lifecycle_state: string }).lifecycle_state).toBe('archived');
    restored.close();
  });

  it('QC391-3: a restore from before the owner accepted keeps the project’s briefs waiting for review', () => {
    // A copy opened as TensorBank opens a bank (its SQL functions registered).
    const copyOf = (d: InstanceType<typeof Database>) => {
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-bl-')), 'bank.db');
      fs.writeFileSync(f, d.serialize());
      return openDb(f);
    };
    const { db: prev, brief, bot } = setup();
    brief('## Status\nMarch.');
    const restored = copyOf(prev);
    const b = brief('## Status\nApril.', 'b2');
    setReviewState(prev, b, 'confirmed');
    reconcileBriefs(restored, prev);
    // The next brief on the restored bank: current (nothing accepted to keep), but held until accepted.
    const c = insertRecord(restored, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: '## Status\nMay.', originKind: 'ai', reviewState: 'unreviewed' });
    afterBrief(restored, { project: 'Launch', project_folded: 'launch', basis: 'b3' }, c);
    expect(readable(restored, getPrincipal(restored, bot.id)!, c)).toBe(false);
    setReviewState(restored, c, 'confirmed');
    expect(readable(restored, getPrincipal(restored, bot.id)!, c)).toBe(true);
    restored.close();
  });
});
