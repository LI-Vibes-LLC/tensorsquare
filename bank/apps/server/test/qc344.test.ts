import { describe, expect, it } from 'vitest';
import { createPrincipal } from '../src/principals.js';
import { createProfile, setAccess } from '../src/voice.js';
import { makeDeps } from './helpers.js';

describe('QC344-1: a stale access form cannot restore a revoked grant', () => {
  it('a save made from a form loaded before a revocation is refused, and the revocation stays', () => {
    const { db } = makeDeps();
    const x = createPrincipal(db, { kind: 'agent', name: 'Bot X' });
    const y = createPrincipal(db, { kind: 'agent', name: 'Bot Y' });
    const p = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, p.id, [{ principal_id: x.id, role: 'writer' }], []);
    // Tab A loads [X writer]. Tab B revokes X.
    const loadedByA = [{ principal_id: x.id, role: 'writer' as const }];
    setAccess(db, p.id, [], loadedByA);
    // Tab A grants Y and saves its whole (stale) list.
    expect(() => setAccess(db, p.id, [{ principal_id: x.id, role: 'writer' }, { principal_id: y.id, role: 'reader' }], loadedByA)).toThrow(/changed since/);
    expect(db.prepare('SELECT principal_id, role FROM voice_access WHERE profile_id = ?').all(p.id)).toEqual([]);
    // Reloaded, the change saves.
    setAccess(db, p.id, [{ principal_id: y.id, role: 'reader' }], []);
    expect(db.prepare('SELECT principal_id, role FROM voice_access WHERE profile_id = ?').all(p.id)).toEqual([{ principal_id: y.id, role: 'reader' }]);
  });
});
