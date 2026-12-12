import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { createHandoff } from '../src/handoffs.js';
import { createPrincipal } from '../src/principals.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { posterFromFetch } from '../src/safefetch.js';
import { setSetting, SETTING_KEYS } from '../src/settings.js';
import { checkTriggers, createTrigger } from '../src/triggers.js';
import { retryWakes } from '../src/wake.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function hook(status = 202) {
  const calls: string[] = [];
  const impl = (async (_u: string | URL | Request, init?: RequestInit) => {
    calls.push(String(init?.body));
    return new Response('', { status });
  }) as typeof fetch;
  return { impl, calls };
}

describe('QC405 handoff wakes', () => {
  it('a routine wake recorded but never handed over is sent after a stop, not abandoned (QC405-1)', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const chatgpt = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
    createTrigger(db, key, { name: 'Routine', kind: 'claude-routine', fires_on: 'handoffs', trigger_id: 'trig_abc123', secret: 'routine-token-0123456789', principal_id: claude.id });
    createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Fix the export button.' });
    const h = hook();
    await expect(
      checkTriggers(db, {
        sealKey: (): Buffer => {
          throw new Error('stopped');
        },
        playbooksDir: PLAYBOOKS_DIR,
        fetchImpl: h.impl,
      }),
    ).rejects.toThrow(/stopped/);
    expect(db.prepare('SELECT outcome, status FROM wake_deliveries').all()).toEqual([{ outcome: 'sending', status: 'prepared' }]);
    expect(await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(h.impl), nowMs: Date.now() + 3 * 60_000 })).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(JSON.parse(h.calls[0]!)).toMatchObject({ text: expect.stringMatching(/1 handoff waits for Claude Code/) });
  });

  it('after a restore, each handoff trigger wakes again for the restored bank’s open handoffs (QC405-2)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc405-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    const master = ensureBackupKey(config);
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const chatgpt = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
    createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: 'https://t3.example.net/hooks/x', principal_id: claude.id });
    const handed = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Fix the export button.' });
    const backup = await runBackup(db, config, 'test', master);
    // After the backup: the trigger claims it, and the call fails (to be retried, in the bank the restore replaces).
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook(503).impl })).toBe(1);
    expect(db.prepare('SELECT handoff_since FROM work_triggers').get()).not.toEqual({ handoff_since: null });
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    applied.release();
    expect(db.prepare('SELECT handoff_since, handoff_since_rid FROM work_triggers').get()).toEqual({ handoff_since: null, handoff_since_rid: null });
    setSetting(db, SETTING_KEYS.pauseAi, null); // a restore pauses AI work; the owner turns it back on
    const h = hook();
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: h.impl, nowMs: Date.now() + 6 * 60_000 })).toBe(1);
    expect((JSON.parse(h.calls[0]!) as { handoffs: { handoff_id: string }[] }).handoffs.map((x) => x.handoff_id)).toEqual([handed.id]);
    db.close();
  });
});
