import type { Router } from 'express';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as z from 'zod';
import { audit } from '../audit.js';
import { asVerified, StepUpBody, verifyStepUp } from './stepup.js';
import { isBackupName } from '../backup.js';
import type { AppDeps } from '../deps.js';
import { RecordError } from '../records.js';
import {
  stagePreview,
  discardStage,
  stagingInProgress,
  previousData,
  removePreviousData,
  requestActivation,
  restorableBackups,
  RestoreError,
  stageRestore,
  UPLOAD_DIR,
} from '../restore.js';
import { getSetting } from '../settings.js';

// Operations → Restore (restore.ts): choose or upload a backup, enter its key, check it, see what restoring it
// means, then put it in place (password and authenticator again; the service restarts).

const UPLOAD_MAX = 50 * 1024 ** 3;
const StageBody = z.object({ file: z.string().max(80), where: z.enum(['nightly', 'uploaded']), key: z.string().min(1).max(200) });

export function restoreRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const uploading = new Set<string>();
  const restart = deps.restart ?? (() => process.exit(75)); // non-zero: systemd starts it again (Restart=on-failure)
  const invalid = (err: unknown) => (err instanceof RestoreError ? new RecordError(err.message, 'invalid') : err);
  const parse = (key: string) => {
    const v = getSetting(db, key);
    try {
      return v ? (JSON.parse(v) as unknown) : null;
    } catch {
      return null;
    }
  };

  r.get('/restore', (_req, res) => {
    res.json({
      backups: restorableBackups(config),
      stage: stagePreview(db, config),
      last: parse('restore.last'),
      last_error: parse('restore.error'),
      previous: previousData(config),
    });
  });

  // A backup kept off the server, streamed to the uploaded folder under its own name.
  r.post('/restore/upload', async (req, res) => {
    const name = z.string().max(80).parse(req.query.name);
    if (!isBackupName(name)) throw new RecordError('Choose a TensorBank backup file (tensorbank-….tbbk).', 'invalid');
    if (!req.is('application/octet-stream')) return res.status(415).json({ error: 'octet_stream_required' });
    const dir = path.join(config.backupsDir, UPLOAD_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // One upload of a name at a time, each into its own file (created exclusively), never over one already there.
    if (uploading.has(name)) return res.status(409).json({ error: 'upload_in_progress', message: 'That backup is already being uploaded.' });
    const dest = path.join(dir, name);
    if (fs.existsSync(dest)) return res.status(409).json({ error: 'exists', message: 'That backup is already uploaded; choose it in the list.' });
    uploading.add(name);
    const part = path.join(dir, `.${name}.${randomBytes(8).toString('hex')}.part`);
    let n = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        n += chunk.length;
        done(n > UPLOAD_MAX ? new Error('too_large') : null, chunk);
      },
    });
    try {
      try {
        await pipeline(req, cap, fs.createWriteStream(part, { mode: 0o600, flags: 'wx' }));
      } catch (err) {
        fs.rmSync(part, { force: true });
        const big = err instanceof Error && err.message === 'too_large';
        return res.status(big ? 413 : 400).json({ error: big ? 'too_large' : 'upload_failed', message: big ? 'That file is too large.' : 'The upload was interrupted. Try again.' });
      }
      try {
        fs.linkSync(part, dest); // fails if the name appeared meanwhile: never replaces a backup
      } catch {
        return res.status(409).json({ error: 'exists', message: 'That backup is already uploaded; choose it in the list.' });
      } finally {
        fs.rmSync(part, { force: true });
      }
    } finally {
      uploading.delete(name);
    }
    audit(db, { actor: 'owner', action: 'backup.upload', target: name, outcome: 'ok', detail: { bytes: n }, ip: req.ip ?? null });
    res.json({ ok: true, file: name, bytes: n });
  });

  r.post('/restore/stage', async (req, res) => {
    const b = StageBody.parse(req.body);
    try {
      const stage = await stageRestore(db, config, b.file, b.where, b.key);
      audit(db, { actor: 'owner', action: 'backup.stage', target: b.file, outcome: stage.ok ? 'ok' : 'error', detail: { problems: stage.problems.length, records: stage.restored.records }, ip: req.ip ?? null });
      res.json(stage);
    } catch (err) {
      audit(db, { actor: 'owner', action: 'backup.stage', target: isBackupName(b.file) ? b.file : '(not a backup name)', outcome: 'error', ip: req.ip ?? null });
      throw invalid(err);
    }
  });

  r.delete('/restore/stage', (req, res) => {
    try {
      if (stagingInProgress()) throw new RestoreError('A backup is being checked; discard it when that has finished.');
      discardStage(config);
    } catch (err) {
      throw invalid(err);
    }
    audit(db, { actor: 'owner', action: 'backup.stage_discard', outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.post('/restore/activate', async (req, res) => {
    const b = StepUpBody.extend({ stage_id: z.string().regex(/^[0-9a-f]{16}$/) }).parse(req.body);
    const generation = await verifyStepUp(db, b, 'backup.activate', req.ip);
    try {
      asVerified(db, generation, () => requestActivation(db, config, b.stage_id));
    } catch (err) {
      throw invalid(err);
    }
    audit(db, { actor: 'owner', action: 'backup.activate', outcome: 'ok', ip: req.ip ?? null });
    res.json({ restarting: true });
    // After the answer has gone: the service restarts and puts the restore in place before opening the database.
    setTimeout(restart, 1500).unref?.();
  });

  r.post('/restore/previous/remove', async (req, res) => {
    const b = StepUpBody.extend({ dir: z.string().max(80) }).parse(req.body);
    const generation = await verifyStepUp(db, b, 'backup.previous_remove', req.ip);
    if (!asVerified(db, generation, () => removePreviousData(config, b.dir))) throw new RecordError('No such earlier data.', 'not_found');
    audit(db, { actor: 'owner', action: 'backup.previous_remove', target: b.dir, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });
}
