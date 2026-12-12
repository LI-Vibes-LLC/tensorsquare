import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFor, clearToken, githubSync, saveRepo, saveToken } from '../src/github.js';
import { keyGeneration, saveKey } from '../src/openrouter.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createWorkItem, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;

describe('QC round 95', () => {
  afterEach(() => vi.useRealTimers());

  it('GitHub: a version is settled by when its page was listed, not when it was stored', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const T0 = Date.UTC(2026, 9, 24, 12, 0, 0);
    vi.setSystemTime(T0);
    const { db } = makeDeps();
    const key = randomBytes(32);
    const T = new Date(T0).toISOString();
    let body = 'First.';
    let delayed = false;
    const impl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/user') return Response.json({ login: 'tom' });
      if (url.pathname.endsWith('/comments')) {
        if (!delayed) {
          delayed = true;
          body = 'Second, same second.'; // edited right after the list was read, keeping its time
          vi.setSystemTime(T0 + 65_000); // comments are slow: storing happens over a minute later
        }
        return Response.json([{ user: { login: 'sam' }, body: 'A comment.' }]);
      }
      return Response.json([{ number: 1, title: 'I', state: 'open', body, comments: 1, updated_at: T }]);
    }) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', {});
    await githubSync(db, apiFor(db, key, impl)!);
    await githubSync(db, apiFor(db, key, impl)!);
    expect((db.prepare("SELECT body_md FROM records WHERE source_ref = 'acme/app#1'").get() as { body_md: string }).body_md).toContain('Second, same second.');
  });

  it('a work result naming a record by bare id outside its inputs is refused, existing or not', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Launch moved to May.', originKind: 'owner', reviewState: 'confirmed' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Other.', originKind: 'owner', reviewState: 'confirmed' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [rec]);
    const submit = (extra: string) => submitResult(db, pb, app, { work_id: w, playbook_version: pb.version, model: 'm', title: 'Plan', summary_md: `- Launch moved to May. [${rec}] ${extra}` });
    const a = submit(other);
    const b = submit('rec_01k8z3abcdefghjkmnpqrstvwx');
    expect(a).toMatchObject({ status: 'rejected' });
    expect(b).toMatchObject({ status: 'rejected' });
    expect(a.status === 'rejected' && b.status === 'rejected' && a.errors).toEqual(b.status === 'rejected' && b.errors);
  });

  it('a token or key removed while a new one is checked stays removed', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const impl = (async () => (clearToken(db), Response.json({ login: 'tom' }))) as unknown as typeof fetch;
    await expect(saveToken(db, key, TOKEN, impl)).rejects.toThrow(/changed or removed/);
    expect(db.prepare('SELECT token_sealed FROM github_connection').get()).toEqual({ token_sealed: null });
    const gen = keyGeneration(db);
    saveKey(db, key, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`); // another save lands first
    expect(() => saveKey(db, key, `sk-or-v1-${'e5f6a7b8'.repeat(8)}`, gen)).toThrow(/changed or removed/);
  });
});