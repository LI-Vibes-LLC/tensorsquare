import { afterEach, describe, expect, it } from 'vitest';
import { ensureFixtureAgents, FIXTURE_NAMES } from '../src/fixtures.js';
import { harness, type Harness } from './helpers.js';

// QC-b2-rc4-2: the demo fixtures re-key and re-point only the agents they made (their ids in the fixtures' key file),
// never an agent of the owner's that merely carries a fixture's name.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('fixtures: only their own agents', () => {
  it('an agent named like a fixture but not made by the fixtures is refused, its key untouched; the fixtures\' own are reused', async () => {
    h = await harness({ env: { TS_ALLOW_PRIVATE_AGENT_URLS: '1' } });
    const mine = await h.addAgent({ name: FIXTURE_NAMES.fable, vendor: 'anthropic', reachability: ['pull'] });
    const keys = () => h.sq.db.prepare('SELECT id, revoked_at FROM agent_keys WHERE principal_id = ? ORDER BY id').all(mine.id);
    const before = keys();
    expect(() => ensureFixtureAgents(h.sq, 'http://127.0.0.1:9/a2a')).toThrow(/didn't make/);
    expect(keys()).toEqual(before);
    // Without it, the fixtures make their own, and on the next start re-key those (the same ids).
    await h.api('DELETE', `/api/v1/agents/${mine.id}`);
    const first = ensureFixtureAgents(h.sq, 'http://127.0.0.1:9/a2a');
    const again = ensureFixtureAgents(h.sq, 'http://127.0.0.1:10/a2a');
    expect(again.fable.id).toBe(first.fable.id);
    expect(again.grok.id).toBe(first.grok.id);
  });
});
