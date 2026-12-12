import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { presenceSettings } from '../src/presence/presence.js';
import { longBody } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC79: the first QC round after B25 (the hill climb's candidate 5 with its six fixes). The web apps' parts are checked
// by their source, as b24.test.ts does.

const root = path.resolve(import.meta.dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC79-1: a Presence save from settings that have changed since', () => {
  it('may show less at once, but never republishes what another tab hid', async () => {
    const first = await h.api('GET', '/api/v1/presence');
    const rev0 = (first.body as { rev: string }).rev;
    expect(rev0).toMatch(/^[0-9a-f]{32}$/);
    // Tab A publishes the profile with a public field.
    const open = await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', audiences: { people: true }, profile: { name: { value: 'Builder', chip: 'public' } }, expected_rev: rev0 });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const rev1 = (open.body as { rev: string }).rev;
    expect(rev1).not.toBe(rev0);
    const tabB = presenceSettings(h.sq);
    // Tab A then hides it: Stealth.
    const hide = await h.api('PUT', '/api/v1/presence', { ...tabB, mode: 'stealth', expected_rev: rev1 });
    expect(hide.status, JSON.stringify(hide.body)).toBe(200);
    // Tab B, still on rev1, saves its old (published) snapshot: refused, nothing changes.
    const stale = await h.api('PUT', '/api/v1/presence', { ...tabB, expected_rev: rev1 });
    expect(stale.status).toBe(409);
    expect(presenceSettings(h.sq).mode).toBe('stealth');
    // A stale save that shows less still applies at once.
    const less = await h.api('PUT', '/api/v1/presence', { ...tabB, mode: 'stealth', profile: { ...tabB.profile, name: { value: 'Builder', chip: 'only_me' } }, expected_rev: rev1 });
    expect(less.status, JSON.stringify(less.body)).toBe(200);
    expect(presenceSettings(h.sq).profile.name.chip).toBe('only_me');
    // A malformed revision is refused.
    const bad = await h.api('PUT', '/api/v1/presence', { mode: 'stealth', expected_rev: 7 });
    expect(bad.status).toBe(400);
    // The screen sends the revision it loaded, and reloads on a conflict.
    const screen = read('apps/web/src/screens/Presence.tsx');
    expect(screen).toContain("api.put('/presence', { ...s, expected_rev: d.rev })");
    expect(screen).toContain('e.status === 409) q.reload()');
  });
});

describe('QC79-5: every spelling of a long import gets the long deadline', () => {
  it('at the Square (the gateway: apps/gateway/test/qc79.test.ts)', () => {
    for (const p of ['/bank/api/uploads/package', '/bank/api/uploads/package/', '/BANK/api/Uploads/ChatGPT-Export', '/bank/api//uploads/chatgpt-export//', '/bank/api/uploads/%70ackage']) {
      expect(longBody('POST', p), p).toBe(true);
    }
    for (const p of ['/bank/api/uploads/file', '/bank/api/uploads/package/x', '/api/v1/uploads/package']) {
      expect(longBody('POST', p), p).toBe(false);
    }
    expect(longBody('PUT', '/bank/api/uploads/package')).toBe(false);
  });
});

describe('QC79-2, 3, 4: the web apps', () => {
  it('a held message’s editor takes focus only when asked for', () => {
    const card = read('apps/web/src/components/HeldCard.tsx');
    expect(card).not.toContain('autoFocus aria-label="Edit before sending"');
    expect(card).toContain('requestAnimationFrame(() => editor.current?.focus())');
    expect(card).toContain("else if (key === 'e') startEdit();");
  });

  it('Today says when its refresh failed, over what last loaded', () => {
    const today = read('apps/web/src/screens/Today.tsx');
    expect(today).toContain('{q.error && d ? (');
    expect(today).toContain('Couldn’t refresh Today');
  });

  it('the Bank app on a Square without TensorBank shows the not-installed page', () => {
    const app = read('bank/apps/web/src/App.tsx');
    expect(app).toContain('setError(squareNoBank(e) ? SQUARE_NO_BANK :');
    expect(app).toContain('if (error === SQUARE_NO_BANK) return <SquareNoBank />;');
    const square = read('bank/apps/web/src/square/square.tsx');
    expect(square).toContain('return SQUARE && e instanceof ApiError && e.status === 404;');
  });
});
