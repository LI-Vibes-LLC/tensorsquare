import { afterEach, describe, expect, it } from 'vitest';
import { resetOwner } from '../src/auth/account.js';
import { OWNER_SIGNIN_HELD } from '../src/auth/owner.js';
import { newTotpSecret } from '../src/auth/totp.js';
import { afterRestore, RESTORE_VOIDED_AT } from '../src/backup/after-restore.js';
import { getSetting } from '../src/db.js';
import { DOLLAR_BUDGET } from '../src/hall/budget.js';
import { PLAN } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';

// A3 (backup/after-restore.ts): a restore voids the authority the copy still holds, on every restore path, before
// anything listens; the same restore run again changes nothing more; a failure commits nothing.

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const T = '2026-11-22T03:00:00.000Z';
const now = () => new Date().toISOString();

/** One row of each kind a restore voids, as the copy would hold them. */
async function seed(x: Harness) {
  const agent = await x.addAgent({ name: 'Push agent', vendor: 'example', reachability: ['pull', 'a2a_push'], a2a_url: 'http://127.0.0.1:9/a2a' });
  const db = x.sq.db;
  const t = now();
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at) VALUES ('cli_1', 'registered', 'App', '[]', ?)").run(t);
  db.prepare("INSERT INTO oauth_grants (id, client_id, principal_id, created_at) VALUES ('grt_1', 'cli_1', ?, ?)").run(agent.id, t);
  db.prepare("INSERT INTO oauth_codes (hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES ('h1', 'grt_1', 'x', 'c', ?)").run(t);
  db.prepare("INSERT INTO oauth_requests (id, client_id, redirect_uri, code_challenge, expires_at) VALUES ('orq_1', 'cli_1', 'x', 'c', ?)").run(t);
  db.prepare("INSERT INTO helpers (id, name, key_hash, agents, created_at) VALUES ('hlp_1', 'Laptop', 'kh1', '[]', ?)").run(t);
  db.prepare("INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms) VALUES ('hrn_1', 'hlp_1', ?, 'codex', ?, ?)").run(agent.id, t, Date.now() + 60_000);
  db.prepare("INSERT INTO invites (id, secret_hash, label, offer, min_level, expires_ms, created_at) VALUES ('inv_1', 'sh1', 'Guest', '{}', 1, ?, ?)").run(Date.now() + 86_400_000, t);
  db.prepare("INSERT INTO road_invites (id, secret_hash, label, expires_ms, created_at) VALUES ('rin_1', 'sh2', 'Road', ?, ?)").run(Date.now() + 86_400_000, t);
  db.prepare("INSERT INTO connect_requests (id, poll_hash, name, purpose, scopes, level, state, invite_sealed, created_at, expires_ms) VALUES ('crq_1', 'ph1', 'Guest', 'x', '[]', 1, 'approved', 'sealed', ?, ?)").run(t, Date.now() + 86_400_000);
  const road = (id: string, state: string, approved: boolean) =>
    db
      .prepare("INSERT INTO roads (id, label, peer_origin, peer_key, peer_did, peer_name, peer_road_id, local_approved_at, peer_approved_at, state, settings, created_at, updated_at) VALUES (?, 'Peer', 'https://peer.example', ?, 'did:example', 'Peer', ?, ?, ?, ?, ?, ?, ?)")
      .run(id, `k-${id}`, `${id}-there`, approved ? t : null, approved ? t : null, state, JSON.stringify({ expose: [agent.id] }), t, t);
  road('rod_open0000000000000000000000', 'open', true);
  road('rod_pend0000000000000000000000', 'pending', false);
  db.prepare("INSERT INTO road_outbox (id, road_id, kind, idempotency_key, body, next_attempt_ms, created_at) VALUES ('out_1', 'rod_open0000000000000000000000', 'message', 'ik1', '{}', 0, ?)").run(t);
  db.prepare("INSERT INTO deliveries (message_id, recipient_id, state, mode, updated_at) VALUES ('msg_1', ?, 'queued', 'pass_through', ?)").run(agent.id, t);
  db.prepare("INSERT INTO requests (id, workspace_id, thread_id, message_id, asker_id, recipient_id, state, expires_ms, remote_task_id, created_at, updated_at, updated_ms) VALUES ('req_1', 'default', 'thr_1', 'msg_1', ?, ?, 'delivered', ?, 'task-1', ?, ?, ?)").run(agent.id, agent.id, Date.now() + 86_400_000, t, t, Date.now());
  db.prepare("INSERT INTO post_tasks (remote_task_id, recipient_id, thread_id, to_id, message_id, next_poll_ms, expires_ms) VALUES ('task-2', ?, 'thr_1', ?, 'msg_1', 0, ?)").run(agent.id, agent.id, Date.now() + 86_400_000);
  db.prepare("INSERT INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at) VALUES ('req_0', 'task-0', 'http://127.0.0.1:9/a2a', ?, 'sealed', ?)").run(agent.id, t);
  db.prepare("INSERT INTO agent_responses (id, recipient_id, idempotency_key, text, credentials, needs_input, decline, next_attempt_ms, created_at) VALUES ('ars_1', ?, 'ik2', 'answer', 0, 0, 0, 0, ?)").run(agent.id, t);
  db.prepare("INSERT INTO wake_subscriptions (id, principal_id, url, secret_sealed, created_at, expires_at) VALUES ('wks_1', ?, 'http://127.0.0.1:9/w', 's', ?, ?)").run(agent.id, t, t);
  db.prepare("INSERT INTO schedules (id, principal_id, name, rule, created_at, updated_at) VALUES ('sch_1', ?, 'Daily', 'daily 09:00', ?, ?)").run(agent.id, t, t);
  db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_1', 'model', 'api', 'Paid model', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(t, t);
  db.prepare("INSERT INTO oauth_states (state_hash, connection_id, verifier_sealed, scopes, expires_at) VALUES ('st1', 'con_1', 'v', '[]', ?)").run(t);
  db.prepare("INSERT INTO secret_requests (id, connection_id, name, label, why, requested_by, token_hash, status, expires_at, created_at) VALUES ('srq_1', 'con_1', 'k', 'Key', 'x', ?, 'th1', 'pending', ?, ?)").run(agent.id, t, t);
  db.prepare("INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, status, created_at, updated_at) VALUES ('eff_1', 'con_1', ?, 'send', '{}', 'h', 'held', ?, ?)").run(agent.id, t, t);
  db.prepare("INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, status, created_at, updated_at) VALUES ('eff_2', 'con_1', ?, 'send', '{}', 'h2', 'executing', ?, ?)").run(agent.id, t, t);
  db.prepare("INSERT INTO change_cards (id, principal_id, explanation, changes, basis, status, created_at, expires_at) VALUES ('chc_1', ?, 'x', '[]', '{}', 'open', ?, ?)").run(agent.id, t, t);
  db.prepare("INSERT INTO passkeys (id, credential_id, public_key, rp_id, name, created_at) VALUES ('pk_1', 'cred1', x'00', 'example.com', 'Phone', ?)").run(t);
  db.prepare("INSERT INTO settings (k, v, updated_at) VALUES (?, '{\"night_cents\":100,\"month_cents\":1000}', ?)").run(DOLLAR_BUDGET, t);
  db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('presence', '{\"mode\":\"public\"}', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(t);
  db.pragma('foreign_keys = ON');
  return agent;
}

const count = (x: Harness, sql: string, ...p: unknown[]) => (x.sq.db.prepare(sql).get(...p) as { n: number }).n;

describe('afterRestore', () => {
  it('voids every kind of authority the copy holds, and holds owner sign-in until a reset link sets new factors', async () => {
    h = await harness();
    const agent = await seed(h);
    expect((await h.api('GET', '/api/v1/agents')).status).toBe(200);
    const report = afterRestore(h.sq, { restoreStartedAt: T });
    // Sign-ins: the session is gone, and the copy's password and code open nothing.
    expect((await h.api('GET', '/api/v1/agents')).status).toBe(401);
    const login = await h.api('POST', '/api/v1/session', { password: 'correct horse battery', code: '000000' }, { cookie: null, csrf: null });
    expect(login.status).toBe(403);
    expect(String(login.body.message)).toMatch(/restored from a recovery point/);
    expect(getSetting(h.sq.db, OWNER_SIGNIN_HELD)).toBe(T);
    // No passkey ceremony either (QC-a3-24).
    const pk = await h.api('POST', '/api/v1/passkeys/sign-in/options', {}, { cookie: null, csrf: null });
    expect([pk.status, String(pk.body.message)]).toEqual([403, expect.stringMatching(/restored from a recovery point/)]);
    expect(count(h, 'SELECT COUNT(*) AS n FROM passkeys')).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL')).toBe(0);
    // The agent's key, its app grant, a helper's key: revoked.
    expect((await h.a2a(agent.key, agent.id, 'message/send', {})).status).toBe(401);
    expect(count(h, 'SELECT COUNT(*) AS n FROM agent_keys WHERE revoked_at IS NULL')).toBe(0);
    expect(count(h, "SELECT COUNT(*) AS n FROM oauth_grants WHERE revoked_at IS NULL")).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM oauth_codes WHERE used_at IS NULL')).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM oauth_requests')).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM helpers WHERE revoked_at IS NULL')).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM helper_runs WHERE ended_at IS NULL')).toBe(0);
    // Invitations and requests to connect: revoked, nothing left to poll.
    expect(count(h, 'SELECT COUNT(*) AS n FROM invites WHERE revoked_at IS NULL')).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM road_invites WHERE revoked_at IS NULL')).toBe(0);
    expect(h.sq.db.prepare("SELECT state, invite_sealed, poll_hash FROM connect_requests WHERE id = 'crq_1'").get()).toMatchObject({ state: 'expired', invite_sealed: null });
    // Endpoints: nothing pushed, no bearer, no remote task followed or cancelled from the copy.
    // Its request (a remote task) ended above, so the queued delivery ends with it, never a "release" with nothing to send.
    expect(h.sq.db.prepare("SELECT state FROM deliveries WHERE message_id = 'msg_1'").get()).toEqual({ state: 'failed' });
    expect(h.sq.db.prepare("SELECT state FROM requests WHERE id = 'req_1'").get()).toEqual({ state: 'canceled' });
    for (const t of ['post_tasks', 'remote_cancellations', 'agent_responses', 'delivery_credentials', 'oauth_states']) expect(count(h, `SELECT COUNT(*) AS n FROM ${t}`), t).toBe(0);
    expect(JSON.parse((h.sq.db.prepare('SELECT reachability FROM principals WHERE id = ?').get(agent.id) as { reachability: string }).reachability)).toEqual(['pull']);
    expect(count(h, 'SELECT COUNT(*) AS n FROM wake_subscriptions WHERE ended_at IS NULL')).toBe(0);
    // What recurs or costs: off until the owner turns it on.
    expect(h.sq.db.prepare("SELECT enabled FROM schedules WHERE id = 'sch_1'").get()).toEqual({ enabled: 0 });
    expect(h.sq.db.prepare("SELECT status FROM connections WHERE id = 'con_1'").get()).toEqual({ status: 'setup' });
    expect(getSetting(h.sq.db, DOLLAR_BUDGET)).toBeNull();
    expect(h.sq.db.prepare("SELECT status FROM secret_requests WHERE id = 'srq_1'").get()).toEqual({ status: 'canceled' });
    expect(h.sq.db.prepare("SELECT status FROM effects WHERE id = 'eff_1'").get()).toEqual({ status: 'canceled' });
    // One running at the copy may have happened at the other end: unknown, never "propose it again" (rc2-11).
    expect(h.sq.db.prepare("SELECT status FROM effects WHERE id = 'eff_2'").get()).toEqual({ status: 'unknown' });
    expect(h.sq.db.prepare("SELECT status FROM change_cards WHERE id = 'chc_1'").get()).toEqual({ status: 'expired' });
    // B's plan: the copy's plan session ended, at the restore's own time.
    expect(getSetting(h.sq.db, PLAN.restoredAt)).toBe(T);
    // Public and paused.
    expect(JSON.parse(getSetting(h.sq.db, 'presence')!)).toMatchObject({ mode: 'stealth', until: null });
    expect(h.sq.paused()).toBe(true);
    // Roads (class R1): every one not closed is held and nothing queued is left to send (what a held Road refuses, and
    // the fresh pairing that leaves it: road-restore.test.ts).
    expect(h.sq.db.prepare('SELECT id, state FROM roads ORDER BY id').all()).toEqual([
      { id: 'rod_open0000000000000000000000', state: 'held' },
      { id: 'rod_pend0000000000000000000000', state: 'held' },
    ]);
    expect(count(h, 'SELECT COUNT(*) AS n FROM road_outbox')).toBe(0);
    // What each rule changed, by table and settings key.
    expect(report.counts).toMatchObject({ roads: 2, road_outbox: 1, schedules: 1, 'setting:paused': 1 });
    // The operator's reset link sets new factors: sign-in opens again.
    await resetOwner(h.sq, { password: 'a brand new password', secret: newTotpSecret(), step: 0 }, () => {});
    expect(getSetting(h.sq.db, OWNER_SIGNIN_HELD)).toBeNull();
  });

  it('run again (a3-qc2, class R3: no "already done" shortcut): every rule runs, and the second run changes nothing more', async () => {
    h = await harness();
    await seed(h);
    afterRestore(h.sq, { restoreStartedAt: T });
    // The rules' own rows; B's plan step counts a generation, and the voided poll hashes and connect-request values are
    // fresh random text each time (harmless), so those aren't compared.
    const snapshot = () =>
      ['roads', 'road_outbox', 'agent_keys', 'deliveries', 'schedules', 'connections', 'invites', 'principals', 'sessions', 'passkeys', 'oauth_grants', 'helpers', 'requests', 'effects']
        .map((t) => JSON.stringify(h!.sq.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()))
        .join('\n');
    const before = snapshot();
    const again = afterRestore(h.sq, { restoreStartedAt: T });
    expect(Object.entries(again.counts).filter(([k, n]) => n > 0 && !['plan_attempts', 'connect_requests', 'setting:paused', 'setting:owner_signin_held', 'setting:presence'].includes(k))).toEqual([]);
    expect(snapshot()).toBe(before);
    expect(getSetting(h.sq.db, RESTORE_VOIDED_AT)).toBe(T);
  });

  it('a copy that already holds this restore’s marker (a point of a restored Square, the clock set back to it: rc-6) is voided all the same', async () => {
    h = await harness();
    const agent = await seed(h);
    h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(RESTORE_VOIDED_AT, T, T);
    expect((await h.api('GET', '/api/v1/agents')).status).toBe(200);
    afterRestore(h.sq, { restoreStartedAt: T });
    expect((await h.api('GET', '/api/v1/agents')).status).toBe(401);
    expect((await h.a2a(agent.key, agent.id, 'message/send', {})).status).toBe(401);
    expect(h.sq.db.prepare("SELECT state FROM roads WHERE id = 'rod_open0000000000000000000000'").get()).toEqual({ state: 'held' });
  });

  it('on a Square holding none of these rows it changes nothing but the pause (and ends the plan session)', async () => {
    h = await harness({ noOwner: true });
    const r = afterRestore(h.sq, { restoreStartedAt: T });
    expect(Object.entries(r.counts).filter(([, n]) => n > 0)).toEqual([['plan_attempts', 1], ['setting:paused', 1]]);
    expect(h.sq.paused()).toBe(true);
    expect(getSetting(h.sq.db, OWNER_SIGNIN_HELD)).toBeNull();
  });

  it('a failure part way commits nothing (the restore then reports it and opens nothing)', async () => {
    h = await harness();
    await seed(h);
    h.sq.db.exec("CREATE TEMP TRIGGER fail_schedules BEFORE UPDATE ON schedules BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
    expect(() => afterRestore(h!.sq, { restoreStartedAt: T })).toThrow(/disk trouble/);
    h.sq.db.exec('DROP TRIGGER fail_schedules');
    expect(count(h, 'SELECT COUNT(*) AS n FROM sessions')).toBeGreaterThan(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM agent_keys WHERE revoked_at IS NULL')).toBeGreaterThan(0);
    expect(getSetting(h.sq.db, RESTORE_VOIDED_AT)).toBeNull();
    expect(h.sq.db.prepare("SELECT state FROM roads WHERE id = 'rod_open0000000000000000000000'").get()).toEqual({ state: 'open' });
  });

  it('B’s intake step: its receipt goes into history once the restore has committed (Track B’s rc-13 fix, a3-qc3)', async () => {
    h = await harness();
    expect((await h.api('POST', '/api/v1/intakes', { name: 'Support form' })).status).toBe(201);
    const events = () => h!.sq.journal.list({ limit: 500 }).filter((e) => e.type === 'intake.restored');
    afterRestore(h.sq, { restoreStartedAt: T });
    expect(events().length).toBe(1);
    expect(events()[0]!.payload).toMatchObject({ keys: 1 });
    expect(getSetting(h.sq.db, 'intake_restore_receipt') || null).toBeNull();
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM intakes WHERE key_hash IS NOT NULL').get()).toEqual({ n: 0 });
  });

  it('refuses a restore time that is not a time', async () => {
    h = await harness();
    expect(() => afterRestore(h!.sq, { restoreStartedAt: 'yesterday' })).toThrow(/not a time/);
  });
});
