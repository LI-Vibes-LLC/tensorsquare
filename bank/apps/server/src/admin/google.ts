import type { Express, Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { clearClient, clearToken, GoogleApi, GoogleError, parseClientJson, refreshToken, saveClient } from '../google/client.js';
import { callbackParams, finishConnect, revoke, startConnect } from '../google/connect.js';
import { availableCalendars, removeCalendar, saveCalendar } from '../google/calendar.js';
import { findFolders, removeFolder, saveFolder, subfoldersOf } from '../google/drive.js';
import { refreshLabels, setLabel } from '../google/gmail.js';
import { googleStatus, googleSync, sealKey } from '../google/index.js';
import { SealError } from '../google/seal.js';
import { refuseCredentials } from '../records.js';

// Admin routes for the Google connector (Import → Google): the OAuth client file, signing in and
// out, which Gmail labels to collect (and share with apps), which Drive folders and calendars, and sync now.

const ClientBody = z.object({ json: z.string().min(10).max(20_000) });
const FinishBody = z.object({ url: z.string().min(10).max(6000) });
const LabelBody = z.object({ collect: z.boolean().optional(), share_apps: z.boolean().optional() });
const FolderBody = z.object({
  name: z.string().trim().min(1).max(200),
  project: z.string().trim().max(80).nullable().optional(),
  collect: z.boolean().optional(),
  subfolder_mode: z.enum(['all', 'only', 'except']).optional(),
  subfolders: z.array(z.object({ id: z.string().regex(/^[\w-]{5,200}$/), name: z.string().max(200) })).max(200).optional(),
});
const FolderQuery = z.object({ q: z.string().max(100).optional() });
const CalendarBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  project: z.string().trim().max(80).nullable().optional(),
  collect: z.boolean().optional(),
  bots: z.boolean().optional(),
});
/** Calendar IDs: an address (you@example.com, …@group.calendar.google.com) or Google's own forms. */
const CALENDAR_ID = /^[\w.@#+-]{3,300}$/;

function fail(res: import('express').Response, err: unknown): void {
  if (err instanceof GoogleError || err instanceof SealError) {
    res.status(err instanceof GoogleError && err.status === 401 ? 409 : 400).json({ error: 'google', message: err.message });
    return;
  }
  throw err;
}

export function googleRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const api = () => new GoogleApi(db, sealKey(config), deps.fetch ?? fetch);
  /** The stored refresh token, if it can be opened (one that can't is simply dropped). */
  const takeToken = (): string | null => {
    try {
      return refreshToken(db, sealKey(config));
    } catch {
      return null;
    }
  };

  r.get('/google', (_req, res) => {
    res.json(googleStatus(db, config));
  });

  r.put('/google/client', (req, res) => {
    const b = ClientBody.parse(req.body);
    try {
      saveClient(db, sealKey(config), parseClientJson(b.json));
    } catch (err) {
      return fail(res, err);
    }
    audit(db, { actor: 'owner', action: 'google.client', outcome: 'ok' });
    res.json(googleStatus(db, config));
  });

  r.delete('/google/client', async (_req, res) => {
    // Cleared here first (a new generation: nothing started before applies), then the captured
    // sign-in is revoked at Google: a slow revocation can't undo anything done meanwhile.
    const t = takeToken();
    clearClient(db);
    if (t) await revoke(t, deps.fetch ?? fetch);
    audit(db, { actor: 'owner', action: 'google.client_removed', outcome: 'ok' });
    res.json(googleStatus(db, config));
  });

  r.post('/google/connect', (_req, res) => {
    try {
      res.json({ url: startConnect(db, sealKey(config), config.googleRedirectUri) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Finishes a sign-in from the return address the owner pasted (Google's page back to the loopback didn't load). */
  r.post('/google/finish', async (req, res) => {
    const b = FinishBody.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: 'invalid', message: 'Paste the address Google sent you to.' });
    try {
      const out = await finishConnect(db, sealKey(config), config.googleRedirectUri, callbackParams(b.data.url, config.googleRedirectUri), deps.fetch ?? fetch);
      audit(db, { actor: 'owner', action: 'google.connect', outcome: out.ok ? 'ok' : 'denied', detail: out.ok ? { scopes: out.scopes, via: 'pasted' } : { reason: out.message, via: 'pasted' } });
      if (!out.ok) return res.status(400).json({ error: 'google', message: out.message });
      res.json(googleStatus(db, config));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/google/disconnect', async (_req, res) => {
    const t = takeToken();
    clearToken(db);
    if (t) await revoke(t, deps.fetch ?? fetch);
    audit(db, { actor: 'owner', action: 'google.disconnect', outcome: 'ok' });
    res.json(googleStatus(db, config));
  });

  r.post('/google/labels/refresh', async (_req, res) => {
    try {
      await refreshLabels(db, api());
      res.json(googleStatus(db, config));
    } catch (err) {
      fail(res, err);
    }
  });

  r.patch('/google/labels/:id', (req, res) => {
    const b = LabelBody.parse(req.body);
    const row = setLabel(db, req.params.id, b);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'No such label. Refresh the labels.' });
    audit(db, { actor: 'owner', action: 'google.label', target: row.label_id, outcome: 'ok', detail: { collect: row.collect, share_apps: row.share_apps } });
    res.json(googleStatus(db, config));
  });

  r.get('/google/drive/folders', async (req, res) => {
    const q = FolderQuery.parse(req.query);
    try {
      res.json({ folders: await findFolders(api(), q.q ?? '') });
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/google/drive/folders/:id', (req, res) => {
    const b = FolderBody.parse(req.body);
    if (!/^[\w-]{5,200}$/.test(req.params.id)) return res.status(400).json({ error: 'invalid', message: 'Not a Drive folder ID.' });
    refuseCredentials([req.params.id, b.name, b.project]); // the ID is stored, audited and shown too
    saveFolder(db, { folder_id: req.params.id, name: b.name, project: b.project || null, collect: b.collect ?? true, subfolder_mode: b.subfolder_mode, subfolders: b.subfolders });
    audit(db, { actor: 'owner', action: 'google.folder', target: req.params.id, outcome: 'ok' });
    res.json(googleStatus(db, config));
  });

  /** One level of a folder's subfolders, for choosing which are collected. */
  r.get('/google/drive/folders/:id/subfolders', async (req, res) => {
    if (!/^[\w-]{5,200}$/.test(req.params.id)) return res.status(400).json({ error: 'invalid', message: 'Not a Drive folder ID.' });
    try {
      res.json({ folders: await subfoldersOf(api(), req.params.id) });
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/google/drive/folders/:id', (req, res) => {
    removeFolder(db, req.params.id);
    res.json(googleStatus(db, config));
  });

  r.get('/google/calendars', async (_req, res) => {
    try {
      res.json({ calendars: await availableCalendars(api()) });
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/google/calendars/:id', (req, res) => {
    const b = CalendarBody.parse(req.body);
    if (!CALENDAR_ID.test(req.params.id)) return res.status(400).json({ error: 'invalid', message: 'Not a calendar ID.' });
    refuseCredentials([req.params.id, b.name, b.project]); // the ID is stored, audited and shown too
    // Only the fields given change; the rest stay as the calendar has them now (read in the same transaction), so a
    // stale page changing one switch can't put another, such as bot sharing, back.
    const saved = db.transaction(() => {
      const now = db.prepare('SELECT name, project, collect, bots FROM calendars WHERE calendar_id = ?').get(req.params.id) as { name: string; project: string | null; collect: number; bots: number } | undefined;
      const name = b.name ?? now?.name;
      if (!name) return null;
      const c = { calendar_id: req.params.id, name, project: b.project !== undefined ? b.project || null : (now?.project ?? null), collect: b.collect ?? (now ? now.collect === 1 : true), bots: b.bots ?? (now ? now.bots === 1 : false) };
      saveCalendar(db, c);
      return c;
    })();
    if (!saved) return res.status(400).json({ error: 'invalid', message: 'Name the calendar.' });
    audit(db, { actor: 'owner', action: 'google.calendar', target: req.params.id, outcome: 'ok', detail: { collect: saved.collect, bots: saved.bots } });
    res.json(googleStatus(db, config));
  });

  r.delete('/google/calendars/:id', (req, res) => {
    removeCalendar(db, req.params.id);
    res.json(googleStatus(db, config));
  });

  r.post('/google/sync', (_req, res) => {
    const started = googleSync(db, config, deps.fetch ?? fetch, { force: true }); // Sync now: every part, due or not
    res.json({ started: started !== null, ...googleStatus(db, config) });
  });
}

/**
 * Google's redirect after the owner signs in (a browser navigation, so no bearer header: the
 * one-time state from the authenticated start request is what ties it to the owner). Sends the
 * owner back to Import with the outcome.
 */
export function googleCallback(app: Express, deps: AppDeps): void {
  app.get('/google/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 2000) : undefined);
    let target = '/import?google=connected';
    try {
      const out = await finishConnect(deps.db, sealKey(deps.config), deps.config.googleRedirectUri, { code: str(req.query.code), state: str(req.query.state), error: str(req.query.error) }, deps.fetch ?? fetch);
      audit(deps.db, { actor: 'owner', action: 'google.connect', outcome: out.ok ? 'ok' : 'denied', detail: out.ok ? { scopes: out.scopes } : { reason: out.message } });
      if (!out.ok) target = `/import?google_error=${encodeURIComponent(out.message)}`;
    } catch (err) {
      target = `/import?google_error=${encodeURIComponent(err instanceof SealError || err instanceof GoogleError ? err.message : 'The sign-in could not be completed.')}`;
    }
    res.redirect(303, target);
  });
}
