import type { Request, Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import { changeOwnerPassword, MAX_PASSWORD_LENGTH, ownerUsername, regenerateRecoveryCodes, unusedRecoveryCodes } from '../auth/owner.js';
import { StepUpBody, verifyStepUp } from './stepup.js';
import { backupStatus } from '../backup.js';
import { schemaVersion } from '../db/db.js';
import { deletionStatus } from '../deletion.js';
import type { AppDeps } from '../deps.js';
import { DEFAULT_HALF_LIVES, HALF_LIFE_LIMITS, halfLives } from '../freshness.js';
import { SERVER_VERSION } from '../version.js';
import { monthSpend, openRouterSettings } from '../openrouter.js';
import { listPrincipals } from '../principals.js';
import { RecordError, refuseCredentials } from '../records.js';
import { aiPaused, collectionPaused, getSetting, SETTING_KEYS, setSetting } from '../settings.js';
import { sha256hex } from '../util.js';
import { revokeAllSessions } from './sessions.js';

// Settings: the owner's account (recovery codes, password, sessions), the pause switches, freshness half-lives,
// and an overview of providers, usage, backups and deletions. Account changes re-check the password and a
// current authenticator code (or a recovery code), whatever session asks.

const PutBody = z.object({
  pause_collection: z.boolean().optional(),
  pause_ai: z.boolean().optional(),
  halflife_transient: z.number().int().min(HALF_LIFE_LIMITS.min).max(HALF_LIFE_LIMITS.max).optional(),
  halflife_ordinary: z.number().int().min(HALF_LIFE_LIMITS.min).max(HALF_LIFE_LIMITS.max).optional(),
});

/** The sidebar as arranged: screen paths (/library), in order, and those under More. */
const ScreenPath = z.string().regex(/^\/[a-z-]{0,30}$/);
const SidebarBody = z
  .object({ order: z.array(ScreenPath).max(40), hidden: z.array(ScreenPath).max(40) })
  .refine((s) => new Set(s.order).size === s.order.length && new Set(s.hidden).size === s.hidden.length, 'A screen is listed twice.')
  .nullable();

/**
 * Saved views of the graph: what is shown (project, fixtures, relations, inferred links, a neighbourhood around a
 * record) and from where (the camera, its zoom relative to the fitted one). Names are the owner's words.
 */
const Finite = z.number().finite();
const GraphView = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  name: z.string().trim().min(1).max(60),
  project: z.string().max(80).nullable(),
  fixtures: z.enum(['include', 'exclude']),
  rels: z.number().int().min(0).max(63),
  inferred: z.boolean(),
  hops: z.number().int().min(0).max(2),
  selected: z.string().regex(/^rec_[0-9a-z]{26}$/).nullable(),
  limit: z.number().int().min(50).max(10_000).nullable().optional(),
  camera: z
    .object({ yaw: Finite, pitch: Finite, zoom: z.number().finite().positive().max(1000), tx: Finite, ty: Finite, tz: Finite, ox: Finite.optional(), oy: Finite.optional() })
    .nullable(),
});
const GraphViewsBody = z
  .array(GraphView)
  .max(24)
  .refine((v) => new Set(v.map((x) => x.id)).size === v.length, 'A view is listed twice.');

const PasswordBody = StepUpBody.extend({ new_password: z.string().min(1).max(MAX_PASSWORD_LENGTH) });

function currentTokenHash(req: Request): string | null {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? sha256hex(h.slice(7).trim()) : null;
}

export function settingsRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;


  // The sidebar as the owner arranged it (null: as shipped), the same in every browser they sign in from.
  r.get('/ui/sidebar', (_req, res) => {
    const v = getSetting(db, SETTING_KEYS.sidebar);
    let parsed: ReturnType<typeof SidebarBody.safeParse> | null = null;
    try {
      parsed = v ? SidebarBody.safeParse(JSON.parse(v)) : null;
    } catch {
      parsed = null; // unreadable: as shipped
    }
    res.json({ sidebar: parsed?.success ? parsed.data : null });
  });

  r.put('/ui/sidebar', (req, res) => {
    const b = SidebarBody.parse(req.body?.sidebar ?? null);
    setSetting(db, SETTING_KEYS.sidebar, b ? JSON.stringify(b) : null);
    res.json({ sidebar: b });
  });


  r.get('/ui/graph-views', (_req, res) => {
    res.json({ views: readViews() });
  });

  // One view at a time, each a read-modify-write in one transaction: two browsers saving at once both keep theirs.
  const readViews = (): z.infer<typeof GraphViewsBody> => {
    try {
      const v = getSetting(db, SETTING_KEYS.graphViews);
      const list = v ? (JSON.parse(v) as unknown) : [];
      // Each view on its own: one that no longer reads (a credential redacted out of it, say) doesn't take the rest.
      return Array.isArray(list) ? list.flatMap((x) => {
        const p = GraphView.safeParse(x);
        return p.success ? [p.data] : [];
      }).slice(0, 24) : [];
    } catch {
      return [];
    }
  };
  r.post('/ui/graph-views', (req, res) => {
    const view = GraphView.parse(req.body?.view);
    refuseCredentials([view.name, view.project]); // the owner's words, kept
    const views = db.transaction(() => {
      const list = readViews().filter((v) => v.id !== view.id);
      if (list.length >= 24) throw new RecordError('At most 24 saved views; delete one first.', 'conflict');
      const next = [...list, view];
      setSetting(db, SETTING_KEYS.graphViews, JSON.stringify(next));
      return next;
    }).immediate();
    res.status(201).json({ views });
  });

  r.delete('/ui/graph-views/:id', (req, res) => {
    const views = db.transaction(() => {
      const next = readViews().filter((v) => v.id !== req.params.id);
      setSetting(db, SETTING_KEYS.graphViews, next.length ? JSON.stringify(next) : null);
      return next;
    }).immediate();
    res.json({ views });
  });
  r.get('/settings', (req, res) => {
    const current = currentTokenHash(req);
    const sessions = (
      db.prepare('SELECT token_hash, created_at, last_seen_at, expires_at, ip, user_agent FROM admin_sessions WHERE revoked_at IS NULL AND expires_at > unixepoch() ORDER BY last_seen_at DESC').all() as {
        token_hash: string;
        created_at: number;
        last_seen_at: number;
        expires_at: number;
        ip: string | null;
        user_agent: string | null;
      }[]
    ).map((s) => ({
      current: s.token_hash === current,
      created_at: new Date(s.created_at * 1000).toISOString(),
      last_seen_at: new Date(s.last_seen_at * 1000).toISOString(),
      ip: s.ip,
      user_agent: s.user_agent?.slice(0, 120) ?? null,
    }));
    const kinds = listPrincipals(db).reduce<Record<string, number>>((a, p) => ((a[p.kind] = (a[p.kind] ?? 0) + 1), a), {});
    const or = openRouterSettings(db);
    res.json({
      owner: { username: ownerUsername(db) ?? null, recovery_codes_left: unusedRecoveryCodes(db) },
      sessions,
      pause: { collection: collectionPaused(db), ai: aiPaused(db) },
      freshness: { ...halfLives(db), defaults: DEFAULT_HALF_LIVES, limits: HALF_LIFE_LIMITS },
      providers: { connections: kinds, openrouter: { enabled: or.enabled, has_key: or.has_key, monthly_cap_usd: or.monthly_cap_usd, spent_usd: monthSpend(db) } },
      backups: { ...backupStatus(db), keep: config.backupKeep },
      deletions: deletionStatus(db),
      versions: { server: SERVER_VERSION, schema: schemaVersion(db) },
    });
  });

  r.put('/settings', (req, res) => {
    const b = PutBody.parse(req.body);
    if (b.pause_collection !== undefined) setSetting(db, SETTING_KEYS.pauseCollection, b.pause_collection ? '1' : null);
    if (b.pause_ai !== undefined) setSetting(db, SETTING_KEYS.pauseAi, b.pause_ai ? '1' : null);
    if (b.halflife_transient !== undefined) setSetting(db, SETTING_KEYS.halfLifeTransient, String(b.halflife_transient));
    if (b.halflife_ordinary !== undefined) setSetting(db, SETTING_KEYS.halfLifeOrdinary, String(b.halflife_ordinary));
    audit(db, { actor: 'owner', action: 'settings.update', outcome: 'ok', detail: { ...b }, ip: req.ip ?? null });
    res.json({ pause: { collection: collectionPaused(db), ai: aiPaused(db) }, freshness: halfLives(db) });
  });

  r.post('/settings/recovery-codes', async (req, res) => {
    const b = StepUpBody.parse(req.body);
    // (regenerateRecoveryCodes and changeOwnerPassword check the generation themselves, in their own transaction)
    const generation = await verifyStepUp(db, b, 'owner.recovery_codes', req.ip);
    let codes: string[];
    try {
      codes = regenerateRecoveryCodes(db, generation);
    } catch (err) {
      throw new RecordError(err instanceof Error ? err.message : 'New recovery codes could not be made.', 'invalid');
    }
    audit(db, { actor: 'owner', action: 'owner.recovery_codes', outcome: 'ok', ip: req.ip ?? null });
    // Shown once; never stored in the clear or logged.
    res.json({ codes });
  });

  r.post('/settings/password', async (req, res) => {
    const b = PasswordBody.parse(req.body);
    const generation = await verifyStepUp(db, b, 'owner.password', req.ip);
    let ended = 0;
    try {
      // Every admin session ends with the change (one transaction), this one too: sign in again with the new password.
      await changeOwnerPassword(db, b.new_password, generation, () => {
        ended = revokeAllSessions(db);
      });
    } catch (err) {
      throw new RecordError(err instanceof Error ? err.message : 'The password could not be changed.', 'invalid');
    }
    audit(db, { actor: 'owner', action: 'owner.password', outcome: 'ok', detail: { sessions_ended: ended }, ip: req.ip ?? null });
    res.json({ ok: true, signed_out: true });
  });

  r.post('/settings/sessions/revoke-others', (req, res) => {
    const current = currentTokenHash(req);
    const n = db.prepare('UPDATE admin_sessions SET revoked_at = unixepoch() WHERE revoked_at IS NULL AND token_hash <> ?').run(current ?? '').changes;
    audit(db, { actor: 'owner', action: 'admin.sessions_revoked', outcome: 'ok', detail: { sessions: n }, ip: req.ip ?? null });
    res.json({ revoked: n });
  });
}
