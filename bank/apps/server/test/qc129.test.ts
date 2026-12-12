import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { holdServerLock } from '../src/banklock.js';

describe('QC129', () => {
  it('a second service on the same data folder stops at once', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc129-'));
    holdServerLock({ dataDir });
    expect(() => holdServerLock({ dataDir }, 100)).toThrow(/Another TensorBank service/);
  });
});