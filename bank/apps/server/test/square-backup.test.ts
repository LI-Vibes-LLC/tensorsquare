import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reclaimInterrupted } from '../src/square/backups.js';

// TensorSquare fork (docs/fork-ledger.md): what an interrupted backup left is reclaimed by the next (QC39-6).

describe('TensorSquare fork: interrupted backups', () => {
  it('removes staging directories and partial files, never a finished backup or the lock', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-bk-'));
    fs.mkdirSync(path.join(dir, '.stage-abc'));
    fs.writeFileSync(path.join(dir, '.stage-abc', 'tensorbank.db'), 'x');
    fs.mkdirSync(path.join(dir, 'nightly'));
    fs.writeFileSync(path.join(dir, 'nightly', 'tensorbank-1.tbbk.partial'), 'x');
    fs.writeFileSync(path.join(dir, 'nightly', 'tensorbank-0.tbbk'), 'done');
    fs.writeFileSync(path.join(dir, '.backup-lock.db'), '');
    expect(reclaimInterrupted(dir)).toBe(2);
    expect(fs.readdirSync(dir).sort()).toEqual(['.backup-lock.db', 'nightly']);
    expect(fs.readdirSync(path.join(dir, 'nightly'))).toEqual(['tensorbank-0.tbbk']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
