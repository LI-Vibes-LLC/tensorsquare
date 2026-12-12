import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SquareError } from '@tensorsquare/contracts';
import { DEFAULT_AGENT_RULES, type GrantRule } from '@tensorsquare/policy';
import { applyAsOwner, undo } from '../src/help/catalogue.js';
import { createAgent, freshProof, getPrincipal, needsOwnerProof, NO_SESSION, registerNewAgentRules, updateAgent } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// B3 class I (the consultant's strategy): every path that gives an agent a way in (a key, being enabled, becoming a
// reader, an app's sign-in), in every state, asks for the owner's fresh proof whenever the agent needs one afterwards:
// with a stale session the call answers CONFIRM_REQUIRED and nothing changed; with a fresh one it succeeds. And a scan of
// the source fails on any credential write outside the four gated functions.

let h: Harness;
afterEach(async () => {
  registerNewAgentRules(null);
  await h?.close();
});

const READ: GrantRule = { effect: 'allow', action: 'intake.read' as GrantRule['action'], target: '*' };
const DENY: GrantRule = { effect: 'deny', action: 'intake.read' as GrantRule['action'], target: '*' };
type Role = 'bot' | 'assistant';
type Reader = 'not' | 'granted' | 'denied';
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const freshen = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const staleCheck = () => {
  throw new SquareError('CONFIRM_REQUIRED', 'Confirm it is you.');
};
const owner = () => getPrincipal(h.sq.db, h.sq.ownerId())!;
let n = 0;
const rulesFor = (reader: Reader): GrantRule[] => (reader === 'granted' ? [...DEFAULT_AGENT_RULES, READ] : reader === 'denied' ? [...DEFAULT_AGENT_RULES, READ, DENY] : [...DEFAULT_AGENT_RULES]);

/** An agent in the state asked for, made as a fixture (not a path under test). */
function mk(role: Role, status: 'active' | 'disabled', reader: Reader): string {
  const id = createAgent(h.sq.db, h.sq.sealer, { name: `Agent ${++n}`, vendor: 'openai', role, reachability: ['pull'] }, true, { rules: rulesFor(reader), proof: NO_SESSION('fixture') }).principal.id;
  if (status === 'disabled') updateAgent(h.sq.db, h.sq.sealer, id, { status: 'disabled' }, true, NO_SESSION('fixture'), 'any');
  return id;
}

/** What a refused attempt must leave unchanged. */
function counts() {
  const ids = (sql: string) => (h.sq.db.prepare(sql).all() as { id: string }[]).map((r) => r.id).join(',');
  return {
    // Row ids, not counts: a revoke-and-insert changes them (QC-b2-rc4-20).
    keys: ids('SELECT id FROM agent_keys WHERE revoked_at IS NULL ORDER BY id'),
    grants: ids('SELECT id FROM oauth_grants WHERE revoked_at IS NULL ORDER BY id'),
    // By hash and use, not count (rc5-17): a code used or swapped for another changes it.
    codes: ids("SELECT hash || ':' || COALESCE(used_at, '') AS id FROM oauth_codes ORDER BY hash"),
    active: ids("SELECT id FROM principals WHERE kind = 'agent' AND status = 'active' ORDER BY id"),
    rules: JSON.stringify(h.sq.db.prepare("SELECT id, rules FROM principals WHERE kind = 'agent' ORDER BY id").all()),
  };
}

/** What a successful way in adds one of: a key (every one ever made), an app grant, or an active agent. */
const RISES: Record<'keys' | 'grants' | 'active', () => number> = {
  keys: () => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM agent_keys').get() as { n: number }).n,
  grants: () => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM oauth_grants').get() as { n: number }).n,
  active: () => (h.sq.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind = 'agent' AND status = 'active'").get() as { n: number }).n,
};

/** An app's sign-in request, waiting for the owner's answer. */
async function consentRequest(): Promise<string> {
  await h.api('PUT', '/api/v1/apps', { enabled: true });
  const cb = 'http://127.0.0.1:9/callback';
  const reg = (await (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: `App ${++n}`, redirect_uris: [cb] }) })).json()) as { client_id: string };
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: cb, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${h.base}/mcp` });
  const az = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
  return new URL(az.headers.get('location')!, h.base).searchParams.get('request')!;
}

interface Attempt {
  /** The agent the attempt is about, once known (for needsOwnerProof afterwards). */
  agent: () => string | null;
  run: () => Promise<{ status: number; error?: string }>;
}
const res = (r: { status: number; body: { error?: string } }) => ({ status: r.status, ...(r.body?.error ? { error: r.body.error } : {}) });
const call = async (f: () => unknown) => {
  try {
    await f();
    return { status: 200 };
  } catch (e) {
    return { status: 403, error: e instanceof SquareError ? e.code : 'ERROR' };
  }
};

/** The paths: each turns a state into one attempt. `gate` names the gated write it reaches. */
const PATHS: { name: string; gate: string; rises?: 'keys' | 'grants' | 'active' | null; needs?: (role: Role, reader: Reader) => boolean; states: (role: Role, status: 'active' | 'disabled', reader: Reader) => boolean; attempt: (role: Role, status: 'active' | 'disabled', reader: Reader) => Promise<Attempt> }[] = [
  {
    name: 'add an agent with its first rules (standing denies included)',
    gate: 'createAgent',
    states: (_r, s) => s === 'active',
    attempt: async (role, _s, reader) => {
      if (reader === 'denied') registerNewAgentRules(() => ({ rules: [DENY], record: () => undefined }));
      let id: string | null = null;
      const body = { name: `New ${++n}`, vendor: 'openai', role, reachability: ['pull'], rules: reader === 'not' ? [...DEFAULT_AGENT_RULES] : [...DEFAULT_AGENT_RULES, READ] };
      return {
        agent: () => id,
        run: async () => {
          const r = await h.api('POST', '/api/v1/agents', body);
          id = (r.body.agent as { id?: string } | undefined)?.id ?? null;
          return res(r);
        },
      };
    },
  },
  {
    name: 'rotate the key',
    gate: 'rotateAgentKey',
    states: () => true,
    attempt: async (role, status, reader) => {
      const id = mk(role, status, reader);
      return { agent: () => id, run: async () => res(await h.api('POST', `/api/v1/agents/${id}/rotate-key`)) };
    },
  },
  {
    name: 'enable a disabled agent',
    gate: 'updateAgent',
    rises: 'active',
    // Enabling widens: the owner's proof whatever the agent (N1 item 8), and the gate's too for a reader.
    needs: () => true,
    states: (_r, s) => s === 'disabled',
    attempt: async (role, status, reader) => {
      const id = mk(role, status, reader);
      return { agent: () => id, run: async () => res(await h.api('PATCH', `/api/v1/agents/${id}`, { status: 'active' })) };
    },
  },
  {
    name: 'patch the rules to grant intake.read',
    gate: 'updateAgent',
    needs: () => true,
    states: (_r, _s, reader) => reader === 'not',
    attempt: async (role, status) => {
      const id = mk(role, status, 'not');
      // The request is built once and resent as it was (QC-b2-rc4-20).
      const body = { rules: [...getPrincipal(h.sq.db, id)!.rules, READ], rules_rev: await h.rulesRev(id) };
      return { agent: () => id, run: async () => res(await h.api('PATCH', `/api/v1/agents/${id}`, body)) };
    },
  },
  {
    name: 'consent: an app signs in as an existing agent',
    gate: 'mintGrant',
    states: (_r, s) => s === 'active',
    attempt: async (role, status, reader) => {
      const id = mk(role, status, reader);
      const request = await consentRequest();
      return { agent: () => id, run: async () => res(await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: id })) };
    },
  },
  {
    name: 'consent: "New"',
    gate: 'createAgent',
    states: (_r, s, reader) => s === 'active' && reader === 'not',
    attempt: async (role) => {
      const request = await consentRequest();
      const name = `Made ${++n}`;
      return {
        agent: () => (h.sq.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string } | undefined)?.id ?? null,
        run: async () => res(await h.api('POST', `/api/v1/apps/requests/${request}`, { new: { name, vendor: 'openai', role, help: 'off' } })),
      };
    },
  },
  {
    name: 'consent: "New" retried after a failed first answer, the agent granted reading in between',
    gate: 'mintGrant',
    states: (_r, s, reader) => s === 'active' && reader !== 'not',
    attempt: async (role, _s, reader) => {
      const request = await consentRequest();
      const name = `Retry ${++n}`;
      // The first answer made the agent and then failed (QC1-3 of S2); since then the owner granted it reading.
      const id = createAgent(h.sq.db, h.sq.sealer, { name, vendor: 'openai', role, reachability: ['pull'] }, true, { rules: rulesFor(reader), proof: NO_SESSION('fixture') }).principal.id;
      h.sq.db.prepare('UPDATE oauth_requests SET made_principal_id = ? WHERE id = ?').run(id, request);
      return { agent: () => id, run: async () => res(await h.api('POST', `/api/v1/apps/requests/${request}`, { new: { name, vendor: 'openai', role, help: 'off' } })) };
    },
  },
  {
    name: 'help card: change an agent\'s rules (the owner confirms in the Square)',
    gate: 'updateAgent',
    needs: () => true,
    states: (_r, _s, reader) => reader === 'not',
    attempt: async (role, status) => {
      const id = mk(role, status, 'not');
      return { agent: () => id, run: () => call(() => applyAsOwner(h.sq, owner(), { kind: 'change_agent_rules', agent_id: id, rules: [...getPrincipal(h.sq.db, id)!.rules, READ] }, { confirm: proofNow })) };
    },
  },
  {
    name: 'help card: undo a switch-off (enables the agent)',
    gate: 'updateAgent',
    rises: 'active',
    needs: () => true,
    states: (_r, s) => s === 'disabled',
    attempt: async (role, status, reader) => {
      const id = mk(role, status, reader);
      return { agent: () => id, run: () => call(() => undo(h.sq, owner(), { kind: 'agent_patch', agent_id: id, patch: { status: 'active' } }, { confirm: proofNow })) };
    },
  },
  {
    name: 'help card: add a bot',
    gate: 'createAgent',
    needs: () => false,
    states: (role, s, reader) => role === 'bot' && s === 'active' && reader === 'not',
    attempt: async () => {
      const name = `Card ${++n}`;
      return {
        agent: () => (h.sq.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string } | undefined)?.id ?? null,
        run: () => call(() => applyAsOwner(h.sq, owner(), { kind: 'add_bot', name, vendor: 'openai', description: '' }, { confirm: () => undefined })),
      };
    },
  },
];

// The help cards' confirm, stale or fresh as the case is.
let proofNow: () => void = staleCheck;

const ROLES: Role[] = ['bot', 'assistant'];
const STATUSES = ['active', 'disabled'] as const;
const READERS: Reader[] = ['not', 'granted', 'denied'];

describe('B3 class I: every way in, in every state, needs the owner\'s proof when the agent needs one', () => {
  for (const p of PATHS) {
    it(p.name, async () => {
      h = await harness();
      let tried = 0;
      for (const role of ROLES)
        for (const status of STATUSES)
          for (const reader of READERS) {
            if (!p.states(role, status, reader)) continue;
            tried++;
            const label = `${p.name}: ${role}, ${status}, ${reader}`;
            // Stale: refused if the agent needs a proof afterwards, and nothing changed.
            freshen();
            const a = await p.attempt(role, status, reader);
            stale();
            proofNow = staleCheck;
            const before = counts();
            const rose = RISES[p.gate === 'mintGrant' ? 'grants' : p.rises ?? 'keys'];
            const riseBefore = rose();
            const r = await a.run();
            // Whether the agent needs a proof once this way in is given (a denied reader isn't one: the deny wins).
            const needs = (p.needs ?? ((ro: Role, re: Reader) => ro === 'assistant' || re === 'granted'))(role, reader);
            const id = a.agent();
            if (!needs) {
              // No proof needed: it succeeds, whatever the session (QC-b2-rc3-25: asserted, not assumed).
              expect(r, `${label}: succeeds without a proof`).toMatchObject({ status: 200 });
              if (id) expect(needsOwnerProof(getPrincipal(h.sq.db, id)!), `${label}: needed no proof`).toBe(false);
              // The way in really was given, not only a 200 (QC-b2-rc2-26).
              if (p.rises !== null) expect(rose(), `${label}: one more ${p.rises ?? 'key'}`).toBe(riseBefore + 1);
            }
            if (needs) {
              expect(r, label).toMatchObject({ error: 'CONFIRM_REQUIRED' });
              expect(counts(), label).toEqual(before);
            }
            // Fresh: the same attempt, sent again as the web app's "confirm, then send again" does (QC-b2-rc2-26).
            // The same request, with the same standing rules in place (QC-b2-rc3-25).
            freshen();
            proofNow = () => undefined;
            if (needs) expect(await a.run(), `${label} (fresh)`).toMatchObject({ status: 200 });
            registerNewAgentRules(null);
          }
      expect(tried).toBeGreaterThan(0);
    });
  }
});

describe('B3 class I: no credential write outside the gate', () => {
  it('every key, grant, enabling or rules write is in a gated function, or an allowed narrowing one; every gated function has a path', () => {
    const src = path.resolve(import.meta.dirname, '../src');
    const GATED = new Set(['principals.ts#createAgent', 'principals.ts#rotateAgentKey', 'principals.ts#updateAgent', 'oauth/oauth.ts#mintGrant']);
    // Writes that only take away or touch no agent's way in, each with why.
    const ALLOWED: Record<string, string> = {
      'principals.ts#removeAgent': 'removal: status removed, keys revoked',
      'backup/emergency.ts#emergencyStop': 'emergency stop: agents disabled',
      'backup/restore.ts#restoreBundle': 'restore: Road principals removed',
      'intake/intake.ts#intakeAfterRestore': 'restore: intake.read allows removed',
      'roads/roads.ts#syncRoadAgents': 'Road principals (kind road_agent): never an agent of this Square',
      'auth/owner.ts#createOwner': 'the owner principal, not an agent',
    };
    // A write of status or rules, whole-statement or one column at a time (updateAgent builds its SET from the patch).
    const WRITE = /INSERT INTO agent_keys|INSERT INTO oauth_grants|UPDATE principals SET[^'"`]*\b(status|rules)\s*=|push\('(status|rules) = \?'\)/;
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) walk(f);
        else if (e.name.endsWith('.ts')) {
          const lines = fs.readFileSync(f, 'utf8').split('\n');
          lines.forEach((l, i) => {
            if (!WRITE.test(l)) return;
            let fn = '(top level)';
            for (let k = i; k >= 0; k--) {
              const m = /^(?:export )?(?:async )?function (\w+)|^ {2}(?:async )?(?!(?:if|for|while|switch|return|catch)\b)(\w+)\(.*\)[^=]*\{$/.exec(lines[k]!);
              if (m) {
                fn = (m[1] ?? m[2])!;
                break;
              }
            }
            found.push(`${path.relative(src, f).replaceAll('\\', '/')}#${fn}`);
          });
        }
      }
    };
    walk(src);
    const stray = [...new Set(found)].filter((w) => !GATED.has(w) && !(w in ALLOWED));
    expect(stray, 'credential writes outside the gate (gate them, or add a narrowing one to ALLOWED with why)').toEqual([]);
    for (const g of GATED) expect(found, `${g} still writes`).toContain(g);
    const covered = new Set(PATHS.map((p) => p.gate));
    for (const g of GATED) expect(covered, `${g} has a row in the path table`).toContain(g.split('#')[1]);
  });
});

// ---- B3 class I, second consult: another process changing the agent just before a path's transaction ----

/** Fires `change` (through a second connection to the same file, as the CLI or the worker would) once, right before the next transaction begins. */
async function interleave(change: (other: import('better-sqlite3').Database) => void) {
  const { default: Database } = await import('better-sqlite3');
  const other = new Database(path.join(h.sq.config.dataDir, 'square.db'));
  other.pragma('busy_timeout = 5000');
  const db = h.sq.db as unknown as { transaction: (fn: (...a: unknown[]) => unknown) => unknown };
  const orig = db.transaction.bind(db);
  let armed = true;
  const fire = () => {
    // Only where a transaction really begins: inside one, the other connection would be locked out.
    if (!armed || (h.sq.db as unknown as { inTransaction: boolean }).inTransaction) return;
    armed = false;
    change(other);
  };
  db.transaction = (fn) => {
    const t = orig(fn) as ((...a: unknown[]) => unknown) & { immediate: (...a: unknown[]) => unknown; deferred: (...a: unknown[]) => unknown; exclusive: (...a: unknown[]) => unknown };
    return Object.assign((...a: unknown[]) => (fire(), t(...a)), { immediate: (...a: unknown[]) => (fire(), t.immediate(...a)), deferred: (...a: unknown[]) => (fire(), t.deferred(...a)), exclusive: (...a: unknown[]) => (fire(), t.exclusive(...a)) });
  };
  /** Undoes the wrapping; true if the other process's change was made. */
  return () => {
    db.transaction = orig;
    other.close();
    return !armed;
  };
}

describe('B3 class I: another process\'s change just before the transaction is neither undone nor misjudged', () => {
  const CHANGES: { name: string; run: (o: import('better-sqlite3').Database, id: string) => void; check: (id: string) => boolean }[] = [
    { name: 'disable', run: (o, id) => o.prepare("UPDATE principals SET status = 'disabled', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id), check: (id) => getPrincipal(h.sq.db, id)!.status === 'disabled' },
    {
      name: 'grant intake.read',
      run: (o, id) => {
        const rules = JSON.parse((o.prepare('SELECT rules FROM principals WHERE id = ?').get(id) as { rules: string }).rules) as GrantRule[];
        o.prepare('UPDATE principals SET rules = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...rules, READ]), new Date().toISOString(), id);
      },
      check: (id) => getPrincipal(h.sq.db, id)!.rules.some((r) => r.action === READ.action && r.effect === 'allow'),
    },
  ];
  const PATHS2: { name: string; disabledFirst?: boolean; run: (id: string) => Promise<{ status: number; body: { error?: string } }> }[] = [
    { name: 'patch the description (narrowing)', run: (id) => h.api('PATCH', `/api/v1/agents/${id}`, { description: 'A new description' }) },
    { name: 'rotate the key', run: (id) => h.api('POST', `/api/v1/agents/${id}/rotate-key`) },
    { name: 'enable', disabledFirst: true, run: (id) => h.api('PATCH', `/api/v1/agents/${id}`, { status: 'active' }) },
  ];
  for (const p of PATHS2)
    for (const c of CHANGES) {
      it(`${p.name} × another process: ${c.name}`, async () => {
        h = await harness();
        const id = mk('bot', p.disabledFirst ? 'disabled' : 'active', 'not');
        const keys = () => (h.sq.db.prepare('SELECT id FROM agent_keys WHERE principal_id = ? AND revoked_at IS NULL ORDER BY id').all(id) as { id: string }[]).map((k) => k.id);
        const keysBefore = keys();
        stale();
        const undo = await interleave((o) => c.run(o, id));
        let r;
        let fired = false;
        try {
          r = await p.run(id);
        } finally {
          fired = undo();
        }
        // The other process's change stands, whatever this path did (a path refused before any transaction began has
        // nothing to race).
        if (fired && !(p.name === 'enable' && c.name === 'disable' && r.status === 200)) expect(c.check(id), 'the other change is kept').toBe(true);
        // With a stale session, an agent that is a reader as stored now never gets a new way in.
        const reader = getPrincipal(h.sq.db, id)!;
        if (needsOwnerProof(reader)) {
          expect(keys().filter((k) => !keysBefore.includes(k)), 'no new key for a reader').toEqual([]);
          if (p.name === 'enable') expect(reader.status === 'active' && r.status === 200, 'not enabled as a reader').toBe(false);
        }
      });
    }
});

describe('B3 class I, third consult: what a caller decided before the transaction is checked inside it', () => {
  it('QC-b2-rc3-3: rules resent as read (a narrowing) while another process adds a deny: the deny stays unless the owner proves it is them', async () => {
    h = await harness();
    // Not a reader either way: only the caller's own narrowing choice is under test (the reader gate isn't involved).
    const id = mk('bot', 'active', 'not');
    const SAVE_DENY: GrantRule = { effect: 'deny', action: 'message.remember', target: '*' };
    const rules = getPrincipal(h.sq.db, id)!.rules;
    const undo = await interleave((o) => {
      const now = JSON.parse((o.prepare('SELECT rules FROM principals WHERE id = ?').get(id) as { rules: string }).rules) as GrantRule[];
      o.prepare('UPDATE principals SET rules = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...now, SAVE_DENY]), new Date().toISOString(), id);
    });
    // Straight to patchAgent (its first transaction is the write, so the other process lands between its read and it).
    let r;
    try {
      r = await call(() => h.sq.patchAgent(owner(), id, { rules }, { proof: freshProof(staleCheck) }));
    } finally {
      expect(undo(), 'the other process ran inside the window').toBe(true);
    }
    // Rechecked on the agent as stored: the patch now widens, so it went the widening way and needed the proof.
    expect(r).toMatchObject({ error: 'CONFIRM_REQUIRED' });
    expect(getPrincipal(h.sq.db, id)!.rules.some((x) => x.effect === 'deny' && x.action === SAVE_DENY.action), 'the deny stays').toBe(true);
  });

  it('QC-b2-rc3-4: an app signing in as an agent another process disables just then gets no grant', async () => {
    h = await harness();
    const id = mk('bot', 'active', 'not');
    const request = await consentRequest();
    const grants = RISES.grants();
    const undo = await interleave((o) => o.prepare("UPDATE principals SET status = 'disabled', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id));
    let r;
    try {
      r = await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: id });
    } finally {
      expect(undo(), 'the other process ran inside the window').toBe(true);
    }
    expect(r.status).not.toBe(200);
    expect(RISES.grants(), 'no grant for a disabled agent').toBe(grants);
    expect(getPrincipal(h.sq.db, id)!.status).toBe('disabled');
  });
});

describe('B3 class I: proof kinds, and reads before the transaction (source scans)', () => {
  const src = path.resolve(import.meta.dirname, '../src');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
  it('only fixture, cli and plan pass without a session, each in one file; no Hall pass', () => {
    const OWN: Record<string, string> = { fixture: 'fixtures.ts', cli: 'cli.ts', plan: 'plan/worker.ts' };
    for (const f of files(src)) {
      const rel = path.relative(src, f).split(path.sep).join('/');
      const t = fs.readFileSync(f, 'utf8');
      expect(t.includes("NO_SESSION('hall')"), rel).toBe(false);
      for (const [kind, home] of Object.entries(OWN)) if (rel !== home) expect(t.includes(`NO_SESSION('${kind}')`), `${rel} uses NO_SESSION('${kind}')`).toBe(false);
    }
  });
  it('every updateAgent call says what its caller decided; mintGrant is write-locked and checks status; removeAntiJob reads its needs inside', () => {
    for (const f of files(src)) {
      const rel = path.relative(src, f).split(path.sep).join('/');
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bupdateAgent\(([^;]*?)\);/g)) if (!/^export function/.test(m[0])) expect(m[1], `${rel}: ${m[0].slice(0, 60)}`).toMatch(/'(narrowing|any)'\s*$/);
    }
    const oauth = fs.readFileSync(path.join(src, 'oauth/oauth.ts'), 'utf8');
    const mint = oauth.slice(oauth.indexOf('function mintGrant('), oauth.indexOf('\n}\n', oauth.indexOf('function mintGrant(')));
    expect(mint).toContain('.immediate()');
    expect(mint).toMatch(/status !== 'active'/);
    const anti = fs.readFileSync(path.join(src, 'hall/health/antijobs.ts'), 'utf8');
    const rm = anti.slice(anti.indexOf('export function removeAntiJob('), anti.indexOf('\n}\n', anti.indexOf('export function removeAntiJob(')));
    expect(rm.slice(rm.indexOf('.transaction(')), 'needsOf inside the transaction').toContain('needsOf(');
  });
  it('the gated functions read the stored agent only inside their transaction', () => {
    const t = fs.readFileSync(path.join(src, 'principals.ts'), 'utf8');
    for (const fn of ['createAgent', 'rotateAgentKey', 'updateAgent']) {
      const start = t.indexOf(`export function ${fn}(`);
      const body = t.slice(start, t.indexOf('\n}\n', start));
      const before = body.slice(0, body.indexOf('db.transaction('));
      expect(before, fn).not.toMatch(/getPrincipal\(|SELECT /);
    }
  });
});
