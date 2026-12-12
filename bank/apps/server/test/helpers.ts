import { onTestFinished } from 'vitest';
import path from 'node:path';
import { OAuthService } from '../src/auth/oauth.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { registerLessonHooks } from '../src/lessons.js';
import { registerJobKind } from '../src/jobs.js';
import type { AppDeps } from '../src/deps.js';
import type { Embedder } from '../src/vectors/embedder.js';

export const PLAYBOOKS_DIR = path.resolve(import.meta.dirname, '../../../playbooks');

export function makeDeps(publicUrl = 'http://127.0.0.1:7410', fetchImpl?: typeof fetch): AppDeps {
  const config = loadConfig({ TB_PUBLIC_URL: publicUrl, TB_DATA_DIR: '/nonexistent', TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  config.dbFile = ':memory:';
  const db = openDb(config.dbFile);
  registerLessonHooks();
  registerJobKind(undefined);
  // Closed when the test that made it ends, failed or not (CQ348-2); one made outside a test (a describe or beforeAll) is
  // left to its file, as before. Closing twice is harmless.
  try {
    onTestFinished(() => {
      if (db.open) db.close();
    });
  } catch {
    /* not inside a test */
  }
  return { config, db, oauth: new OAuthService(db, config, fetchImpl) };
}

// Words that mean the same thing to the stand-in model.
const SYNONYMS: Record<string, string> = {
  postponed: 'late',
  delayed: 'late',
  delay: 'late',
  slipped: 'late',
  tardy: 'late',
  colour: 'color',
  hue: 'color',
  automobile: 'car',
  vehicle: 'car',
};

/**
 * A deterministic stand-in for the embedding model: a hashed bag of words in which synonyms share
 * a slot, so "postponed" lands near "late" with no keyword in common. Counts calls for tests.
 */
export function fakeEmbedder(dims = 256): Embedder & { calls: number } {
  const vec = (text: string): Float32Array => {
    const v = new Float32Array(dims);
    for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
      const key = SYNONYMS[w] ?? w;
      let h = 2166136261;
      for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
      v[(h >>> 0) % dims]! += 1;
    }
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  };
  const e = {
    model: `fake-${dims}`,
    dims,
    calls: 0,
    embedDocuments: async (texts: string[]) => {
      e.calls += texts.length;
      return texts.map(vec);
    },
    embedQuery: async (text: string) => vec(text),
  };
  return e;
}
