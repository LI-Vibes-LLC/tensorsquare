import { describe, expect, it } from 'vitest';
import { createPairing, pairDevice, updateDevice } from '../src/devices.js';
import { makeDeps } from './helpers.js';

describe('QC138', () => {
  it('switching one source on or off applies to the list as it is now', () => {
    const { db } = makeDeps();
    const d = pairDevice(db, createPairing(db, 'PC', 'windows').code, {});
    expect(updateDevice(db, d.device_id, { source: { name: 'claude-code', enabled: false } })).toEqual(['codex']);
    // A later switch of the other source never turns the first back on.
    expect(updateDevice(db, d.device_id, { source: { name: 'codex', enabled: false } })).toEqual([]);
    expect(updateDevice(db, d.device_id, { source: { name: 'codex', enabled: true } })).toEqual(['codex']);
  });
});