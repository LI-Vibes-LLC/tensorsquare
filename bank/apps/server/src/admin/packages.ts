import { randomBytes } from 'node:crypto';
import type { Router } from 'express';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { importPackage, previewPackage } from '../packages.js';
import { RecordError } from '../records.js';
import { discard, receiveToTemp } from './receive.js';

// Import → A TensorBank package (packages.ts, K): the file is uploaded once, previewed, and imported (into an empty or,
// add-only, a bank in use) by the token the preview gave, within the hour; the uploaded file is removed after it, or after the hour.

const MAX_BYTES = 8 * 1024 ** 3;
const KEEP_MS = 3600_000;
/** Each uploaded package, with the plan its preview showed: the import must still match it (packages.ts, QC410-10). */
const held = new Map<string, { dir: string; file: string; at: number; plan: string }>();

function forget(token: string): void {
  const h = held.get(token);
  if (!h) return;
  held.delete(token);
  discard(h.dir);
}

export function packageRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const sweep = setInterval(() => {
    for (const [t, h] of held) if (Date.now() - h.at > KEEP_MS) forget(t);
  }, 60_000);
  sweep.unref();

  r.post('/uploads/package', async (req, res) => {
    const got = await receiveToTemp(req, { maxBytes: MAX_BYTES, prefix: 'tb-package-', tooLarge: 'A package is at most 8 GB.' });
    if (!got.ok) return res.status(got.status).json({ error: got.error, message: got.message });
    const { dir, file } = got;
    try {
      const { plan, ...preview } = await previewPackage(db, file);
      const token = randomBytes(16).toString('hex');
      held.set(token, { dir, file, at: Date.now(), plan });
      res.json({ token, preview });
    } catch (err) {
      discard(dir);
      throw err instanceof RecordError ? err : new RecordError('That file can’t be read as a TensorBank package.');
    }
  });

  r.post('/packages/:token/import', async (req, res) => {
    // Claimed by this import alone, before anything waits: out of the expiry sweep's reach and any other import's, and
    // removed by this request when it ends (QC415-4).
    const token = String(req.params.token);
    const h = held.get(token);
    if (!h) throw new RecordError('That preview has expired or is already being imported: upload the package again.', 'not_found');
    held.delete(token);
    try {
      const counts = await importPackage(db, config, h.file, { plan: h.plan });
      audit(db, { actor: 'owner', action: 'package.import', outcome: 'ok', detail: counts });
      res.json({ ok: true, counts });
    } finally {
      discard(h.dir);
    }
  });

  r.delete('/packages/:token', (req, res) => {
    forget(String(req.params.token));
    res.json({ ok: true });
  });
}
