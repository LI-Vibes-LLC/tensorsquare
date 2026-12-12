import type { DB } from './db/db.js';
import { nowIso } from './util.js';
import { squarePaused } from './square/pause.js'; // TensorSquare fork (docs/fork-ledger.md)

// Owner settings (Settings screen): a few switches and numbers, by key. Read where they apply (each read is one
// primary-key lookup), so a change takes effect at once, in every process.

export const SETTING_KEYS = {
  /** Automatic collection paused: collectors, Google, GitHub (uploads, notes and app saves still work). */
  pauseCollection: 'pause.collection',
  /** AI work paused: no worker (ChatGPT, Claude Code, Codex, OpenRouter) is given work, no webhook is called. */
  pauseAi: 'pause.ai',
  /** Freshness half-lives in days (freshness.ts). */
  halfLifeTransient: 'halflife.transient',
  halfLifeOrdinary: 'halflife.ordinary',
  /** The admin GUI's sidebar as the owner arranged it: { order, hidden } (screen paths). */
  sidebar: 'ui.sidebar',
  /** Saved views of the graph (admin/settings.ts GraphViews). */
  graphViews: 'ui.graph_views',
  /** What bots read of a project's brief: 'accepted' (the default: the one the owner accepted) or 'newest' (digests.ts). */
  briefsBotsRead: 'briefs.bots_read',
  /** The guided first workflow (firstrun.ts): when it started, its project, what was asked, when the first result was accepted. */
  firstRun: 'firstrun.state',
} as const;

export function getSetting(db: DB, key: string): string | null {
  return (db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
}

export function setSetting(db: DB, key: string, value: string | null): void {
  if (value === null) db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  else db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, nowIso());
}

/** Whether automatic collection is paused (Settings, or after a restore until the owner resumes it). */
export function collectionPaused(db: DB): boolean {
  return getSetting(db, SETTING_KEYS.pauseCollection) === '1';
}

/** Whether AI work is paused. */
export function aiPaused(db: DB): boolean {
  return getSetting(db, SETTING_KEYS.pauseAi) === '1' || squarePaused(db); // TensorSquare fork (docs/fork-ledger.md): the Square's pause too (B18)
}
