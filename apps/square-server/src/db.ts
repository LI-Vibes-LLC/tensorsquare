import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { HALL_MIGRATION } from './hall/schema.js';
import { HALL_SEE_MIGRATION } from './hall/see/schema.js';
import { HALL_HEALTH_MIGRATION } from './hall/health/schema.js';
import { SHAPE_MIGRATION } from './hall/shape/schema.js';
import { HALL_BENCH_MIGRATION } from './hall/bench/schema.js';
import { HALL_COMPARE_MIGRATION } from './hall/bench/compare-schema.js';
import { HALL_RESEARCH_MIGRATION } from './hall/research/schema.js';
import { HALL_IMPROVE_MIGRATION, HALL_IMPROVE_QC_MIGRATION } from './hall/improve/schema.js';
import { INTAKE_MIGRATION } from './intake/schema.js';
import { PLAN_MIGRATION } from './plan/schema.js';
import { HALL_INT_MIGRATION, HALL_LOOP_CHECK_MIGRATION, HALL_PLAN_AB_MIGRATION, RESTORE_ABSENT_MIGRATION, ROUND2_MIGRATION, ROUND3_MIGRATION } from './hall/int-schema.js';
import { OAUTH_MIGRATION } from './oauth/schema.js';
import { WAKE_MIGRATION, WAKE_MIGRATION_2, WAKE_MIGRATION_3, WAKE_MIGRATION_4, WAKE_MIGRATION_5 } from './wake/schema.js';

// square.db: the Square's state (owner, roster, relationships, conversations, settings). History is in history.db.
// Every row that belongs to someone carries workspace_id, so teams and agencies fit later without a migration of
// meaning: B1 has one workspace.

export type DB = Database.Database;

export const DEFAULT_WORKSPACE = 'wsp_default';

// Versioned in schema_migrations. Migration 1 is the first schema; any later change is a new entry here,
// never an edit to an earlier one, so an existing square.db is upgraded in place.
export const MIGRATIONS: string[] = [
  // 1: B1
  `
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
  -- Humans in a workspace and their role (in the schema from the first migration; the UI shows only the owner until
  -- teams).
  CREATE TABLE memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    principal_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, principal_id)
  );

  CREATE TABLE owner (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    principal_id TEXT NOT NULL,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    totp_secret TEXT NOT NULL,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE recovery_codes (code_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, used_at TEXT);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_hash TEXT NOT NULL,
    generation TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE principals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    vendor TEXT,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    reachability TEXT NOT NULL DEFAULT '["pull"]',
    a2a_url TEXT,
    acts_as TEXT NOT NULL DEFAULT 'own_identity',
    rules TEXT NOT NULL DEFAULT '[]',
    parent_id TEXT REFERENCES principals(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_seen_at TEXT
  );
  -- Names are unique among the principals that are still on the roster.
  CREATE UNIQUE INDEX principals_name ON principals(workspace_id, name_key) WHERE status != 'removed';

  CREATE TABLE agent_keys (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    key_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT
  );
  CREATE INDEX agent_keys_principal ON agent_keys(principal_id);

  -- What the Square presents to an agent's own A2A endpoint (a2a_push), sealed with the instance's secret key.
  CREATE TABLE delivery_credentials (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    sealed TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE relationships (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    from_id TEXT NOT NULL REFERENCES principals(id),
    to_id TEXT NOT NULL REFERENCES principals(id),
    mode TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (from_id, to_id)
  );

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    context_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES principals(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE thread_participants (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    joined_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, principal_id)
  );
  CREATE INDEX thread_participants_principal ON thread_participants(principal_id);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    sender_id TEXT NOT NULL REFERENCES principals(id),
    kind TEXT NOT NULL,
    binding TEXT NOT NULL,
    hop INTEGER NOT NULL,
    request_id TEXT,
    in_reply_to TEXT REFERENCES messages(id),
    digest TEXT NOT NULL,
    -- What a repeat with the same idempotency key must match: the whole command (intent, addressing, flags, text).
    command_digest TEXT NOT NULL,
    -- Loop detection: the same words from the same sender in the same thread (or to the same people, in a new one).
    loop_key TEXT NOT NULL,
    -- For a message that opened a thread: the same words to the same people in another new thread is a loop too.
    open_key TEXT,
    idempotency_key TEXT,
    created_at TEXT NOT NULL,
    created_ms INTEGER NOT NULL
  );
  CREATE INDEX messages_thread ON messages(thread_id, created_ms);
  CREATE INDEX messages_sender ON messages(sender_id, created_ms);
  CREATE INDEX messages_loop ON messages(sender_id, loop_key, created_ms);
  CREATE INDEX messages_open ON messages(sender_id, open_key, created_ms) WHERE open_key IS NOT NULL;
  CREATE UNIQUE INDEX messages_idempotency ON messages(sender_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

  CREATE TABLE message_versions (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id),
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    author_id TEXT NOT NULL REFERENCES principals(id),
    note TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (message_id, seq)
  );
  -- The original (and every later version) is kept as written.
  CREATE TRIGGER message_versions_immutable BEFORE UPDATE ON message_versions BEGIN SELECT RAISE(ABORT, 'message versions are immutable'); END;

  CREATE TABLE deliveries (
    message_id TEXT NOT NULL REFERENCES messages(id),
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    state TEXT NOT NULL,
    version_id TEXT REFERENCES message_versions(id),
    mode TEXT NOT NULL,
    reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (message_id, recipient_id)
  );
  CREATE INDEX deliveries_recipient ON deliveries(recipient_id, state);
  CREATE INDEX deliveries_state ON deliveries(state, next_attempt_ms);

  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    message_id TEXT NOT NULL REFERENCES messages(id),
    asker_id TEXT NOT NULL REFERENCES principals(id),
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    state TEXT NOT NULL,
    lease_until_ms INTEGER,
    expires_ms INTEGER NOT NULL,
    needs_input_rounds INTEGER NOT NULL DEFAULT 0,
    remote_task_id TEXT,
    answer_message_id TEXT REFERENCES messages(id),
    -- When the one asked first received it: before that, it can't see the request at all (whatever its state).
    delivered_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_ms INTEGER NOT NULL
  );
  CREATE INDEX requests_recipient ON requests(recipient_id, state);
  CREATE INDEX requests_asker ON requests(asker_id, state);
  CREATE INDEX requests_thread ON requests(thread_id);
  CREATE INDEX requests_open ON requests(state, expires_ms);

  CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL);

  -- Things waiting to go to TensorBank (B2 delivers them): history summaries after retention.
  CREATE TABLE bank_outbox (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    bank_ref TEXT
  );

  -- Long-running remote tasks an agent started in reply to a pushed thread message (no request): polled until they
  -- settle (24 hours at most), when their reply is admitted like any other.
  CREATE TABLE post_tasks (
    remote_task_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    to_id TEXT NOT NULL REFERENCES principals(id),
    message_id TEXT NOT NULL REFERENCES messages(id),
    next_poll_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    PRIMARY KEY (recipient_id, remote_task_id)
  );

  -- Remote A2A tasks of an agent being removed: the worker asks its endpoint to cancel each (with the credential the
  -- removal took aside), and logs the outcome, certain or not.
  CREATE TABLE remote_cancellations (
    request_id TEXT PRIMARY KEY,
    remote_task_id TEXT NOT NULL,
    url TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    sealed TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  -- What an agent's own A2A endpoint answered, kept until it is through the pipeline (retried after transient refusals).
  -- Text is stored with credentials already removed (credentials counts them, so the answer is still held).
  -- An answer to a request names it; a reply to a pushed thread message names the thread and whom it goes to.
  CREATE TABLE agent_responses (
    id TEXT PRIMARY KEY,
    request_id TEXT REFERENCES requests(id),
    thread_id TEXT REFERENCES threads(id),
    to_id TEXT REFERENCES principals(id),
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    idempotency_key TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL,
    credentials INTEGER NOT NULL,
    needs_input INTEGER NOT NULL,
    decline INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 2 (B2, QC4-9): the ask that opened each request, never changed (message_id follows the latest prompt: a follow-up
  // input replaces it), so replaying the ask finds its requests.
  `
  ALTER TABLE requests ADD COLUMN ask_message_id TEXT REFERENCES messages(id);
  UPDATE requests SET ask_message_id = message_id WHERE message_id IN (SELECT id FROM messages WHERE kind = 'ask');
  CREATE INDEX requests_ask ON requests(ask_message_id);
  -- QC4-13: a summary the Bank refuses waits (backing off) without holding up the ones after it.
  ALTER TABLE bank_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE bank_outbox ADD COLUMN next_attempt_ms INTEGER NOT NULL DEFAULT 0;
  `,
  // 3 (QC5-6): requests that already had follow-up input when migration 2 ran: their ask is the asker's ask in that
  // thread delivered to that recipient, the last one made at or before the request.
  `
  UPDATE requests SET ask_message_id = (
    SELECT m.id FROM messages m JOIN deliveries d ON d.message_id = m.id AND d.recipient_id = requests.recipient_id
    WHERE m.thread_id = requests.thread_id AND m.sender_id = requests.asker_id AND m.kind = 'ask' AND m.created_at <= requests.created_at
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1
  ) WHERE ask_message_id IS NULL;
  `,
  // 4 (QC5-12): the roster's revision for the Bank: a counter bumped in the same write as any change to who is on the
  // roster or their status, so snapshots are ordered whatever the clock does.
  `
  INSERT OR IGNORE INTO settings (k, v, updated_at) VALUES ('roster_revision', '1', '');
  CREATE TRIGGER roster_revision_insert AFTER INSERT ON principals BEGIN
    UPDATE settings SET v = CAST(v AS INTEGER) + 1 WHERE k = 'roster_revision';
  END;
  CREATE TRIGGER roster_revision_update AFTER UPDATE OF name, status ON principals
    WHEN OLD.name IS NOT NEW.name OR OLD.status IS NOT NEW.status BEGIN
    UPDATE settings SET v = CAST(v AS INTEGER) + 1 WHERE k = 'roster_revision';
  END;
  `,
  // 5 (B3): invites, guests and requests to connect.
  `
  -- An invite: a single-use, expiring credential (tsiv_<id>_<secret>, the secret stored hashed) and what it offers.
  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL,
    label TEXT NOT NULL,
    offer TEXT NOT NULL,
    min_level INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    used_at TEXT,
    used_by TEXT REFERENCES principals(id),
    revoked_at TEXT,
    -- Made by approving a request to connect: that request.
    request_id TEXT
  );

  -- A challenge to sign for a key-proof (levels 1 and 3): single use, minutes long.
  CREATE TABLE challenges (
    id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL,
    purpose TEXT NOT NULL,
    expires_ms INTEGER NOT NULL
  );

  -- A guest: someone else's agent that joined with an invite, at the level it proved.
  CREATE TABLE guest_profiles (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    invite_id TEXT NOT NULL REFERENCES invites(id),
    level INTEGER NOT NULL,
    key_fingerprint TEXT,
    did TEXT,
    offer TEXT NOT NULL,
    joined_at TEXT NOT NULL
  );

  -- A request to connect: quarantined (it grants nothing) until the owner approves it (an invite of the owner's
  -- choosing, handed to the requester when it polls) or declines it. Its free text is untrusted and stored redacted.
  CREATE TABLE connect_requests (
    id TEXT PRIMARY KEY,
    poll_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    purpose TEXT NOT NULL,
    scopes TEXT NOT NULL,
    level INTEGER NOT NULL,
    identity TEXT,
    domain TEXT,
    state TEXT NOT NULL,
    invite_sealed TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    expires_ms INTEGER NOT NULL
  );
  CREATE INDEX connect_requests_state ON connect_requests(state, created_at);
  `,
  // 6 (B4): Roads to other Squares.
  `
  CREATE TABLE road_invites (
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL,
    label TEXT NOT NULL,
    expires_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    used_at TEXT,
    road_id TEXT,
    revoked_at TEXT
  );

  -- A Road: the other Square (its origin, pinned key, handle and its id for this Road), both owners' approvals, its
  -- state here, whether the other side has paused it, and what this side lets cross (settings).
  CREATE TABLE roads (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    peer_origin TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    peer_did TEXT NOT NULL,
    peer_name TEXT NOT NULL,
    peer_road_id TEXT,
    local_approved_at TEXT,
    peer_approved_at TEXT,
    state TEXT NOT NULL,
    peer_paused INTEGER NOT NULL DEFAULT 0,
    settings TEXT NOT NULL,
    invite_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE UNIQUE INDEX roads_peer ON roads(peer_key) WHERE state != 'closed';

  -- The other Square's agents here (road_agent principals), by that Square's id for each.
  CREATE TABLE road_agents (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    road_id TEXT NOT NULL REFERENCES roads(id),
    remote_id TEXT NOT NULL,
    remote_name TEXT NOT NULL,
    UNIQUE (road_id, remote_id)
  );

  -- Which of our messages is which of theirs (an ask and its copy on the other side), so answers find their request.
  CREATE TABLE road_links (
    road_id TEXT NOT NULL,
    local_message_id TEXT NOT NULL,
    remote_message_id TEXT NOT NULL,
    PRIMARY KEY (road_id, local_message_id)
  );
  CREATE INDEX road_links_remote ON road_links(road_id, remote_message_id);

  -- What waits to cross (idempotency key per item; checked again against the Road when sent).
  CREATE TABLE road_outbox (
    id TEXT PRIMARY KEY,
    road_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL,
    local_message_id TEXT,
    recipient_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  -- What arrived (its idempotency key: the same item twice is one), also the rate window.
  CREATE TABLE road_inbox (
    road_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    local_message_id TEXT,
    created_at TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (road_id, idempotency_key)
  );
  CREATE INDEX road_inbox_time ON road_inbox(road_id, created_ms);

  -- Signature nonces seen (replay protection), kept past the signature window.
  CREATE TABLE road_nonces (
    keyid TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_ms INTEGER NOT NULL,
    PRIMARY KEY (keyid, nonce)
  );
  `,
  // 7 (QC10): whether the other Square still shows each of its agents (QC10-11), and state changes in order (QC10-13).
  `
  ALTER TABLE road_agents ADD COLUMN advertised INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE roads ADD COLUMN state_rev INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE roads ADD COLUMN peer_state_rev INTEGER NOT NULL DEFAULT 0;
  `,
  // 8 (QC11): the Road's settings revision (saves based on an older one are refused, QC11-13) and the newest roster
  // revision taken from the other side (an older answer doesn't undo a newer one, QC11-9).
  `
  ALTER TABLE roads ADD COLUMN settings_rev INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE roads ADD COLUMN peer_roster_rev INTEGER NOT NULL DEFAULT -1;
  `,
  // 9 (QC12-2): the vendor the other Square claims for its agent, for display only (policy never matches on it).
  `
  ALTER TABLE road_agents ADD COLUMN remote_vendor TEXT;
  `,
  // 10 (B5): presence analytics: documents asked for, by audience, served or refused, per day.
  `
  CREATE TABLE presence_hits (
    day TEXT NOT NULL,
    doc TEXT NOT NULL,
    audience TEXT NOT NULL,
    served INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (day, doc, audience, served)
  );
  `,
  // 11 (QC13-1): road agents made before migration 9 kept the vendor their Square claimed as their policy vendor. It
  // becomes display only, like every newer one: policy never matches a road agent by vendor.
  `
  UPDATE road_agents SET remote_vendor = (SELECT vendor FROM principals WHERE principals.id = road_agents.principal_id) WHERE remote_vendor IS NULL;
  UPDATE principals SET vendor = NULL WHERE kind = 'road_agent';
  `,
  // 12 (B6): connections: the vault (secrets under per-secret data keys), one-time credential entry links,
  // OAuth sign-ins in progress, effects (writes and sends, held for the owner, with their receipts) and model budgets.
  `
  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    class TEXT NOT NULL,
    name TEXT NOT NULL,
    account TEXT,
    identity TEXT NOT NULL CHECK (identity IN ('as_owner', 'own')),
    status TEXT NOT NULL CHECK (status IN ('setup', 'connected', 'disconnected')),
    config TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    agents TEXT NOT NULL,
    qualification TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    connected_at TEXT,
    disconnected_at TEXT
  );
  CREATE TABLE vault_secrets (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections(id),
    name TEXT NOT NULL,
    wrapped_key TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    UNIQUE (connection_id, name)
  );
  CREATE TABLE secret_requests (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections(id),
    name TEXT NOT NULL,
    label TEXT NOT NULL,
    why TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'canceled')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    done_at TEXT
  );
  CREATE TABLE oauth_states (
    state_hash TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections(id),
    verifier_sealed TEXT NOT NULL,
    scopes TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE effects (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections(id),
    actor_id TEXT NOT NULL REFERENCES principals(id),
    op TEXT NOT NULL,
    args TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    precondition TEXT,
    status TEXT NOT NULL CHECK (status IN ('held', 'executing', 'done', 'failed', 'unknown', 'rejected', 'canceled')),
    note TEXT,
    receipt TEXT,
    decided_by TEXT,
    decided_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX effects_status ON effects (status, created_at);
  CREATE TABLE connection_usage (
    connection_id TEXT NOT NULL REFERENCES connections(id),
    day TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (connection_id, day)
  );
  `,
  // 13 (QC16): what an effect's approval is bound to besides its arguments: the connection's settings it was proposed
  // under (connections.ts configDigest). Effects from before carry none and are checked against the target as now.
  `
  ALTER TABLE effects ADD COLUMN config_digest TEXT;
  `,
  // 14 (QC17): a connection's revision (a change names the one it was made from: a stale editor can't restore what was
  // taken away), and held changes from before approvals were bound to settings can't be checked: they end.
  `
  ALTER TABLE connections ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
  UPDATE effects SET status = 'canceled', note = 'Proposed before changes were bound to the connection’s settings: ask again.' WHERE status = 'held' AND config_digest IS NULL;
  `,
  // 15 (QC18-5): a request can have more than one remote task to cancel (one at an old address, one at a new): each
  // cancellation is its own row, by request, task and address, so a second is never lost to the first.
  `
  CREATE TABLE remote_cancellations_new (
    request_id TEXT NOT NULL,
    remote_task_id TEXT NOT NULL,
    url TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    sealed TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (request_id, remote_task_id, url)
  );
  INSERT INTO remote_cancellations_new SELECT request_id, remote_task_id, url, principal_id, sealed, attempts, created_at FROM remote_cancellations;
  DROP TABLE remote_cancellations;
  ALTER TABLE remote_cancellations_new RENAME TO remote_cancellations;
  `,
  // 16 (B7): the work layer: work items with frozen criteria revisions, immutable results and
  // artifact versions (bytes in the instance's artifacts directory, by hash), independent reviews bound to a result
  // and a criteria revision, proposals (suggested edits to a message or an artifact), notices to their authors, and
  // Workbench sessions with one fenced controller and their event trail.
  `
  CREATE TABLE work_items (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    criteria TEXT NOT NULL,
    criteria_rev INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES principals(id),
    assignee_id TEXT REFERENCES principals(id),
    reviewer_id TEXT REFERENCES principals(id),
    state TEXT NOT NULL CHECK (state IN ('draft','ready','working','submitted','under_review','changes_requested','accepted','canceled')),
    rev INTEGER NOT NULL,
    accepted_result_id TEXT,
    accepted_note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES work_items(id),
    name TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES principals(id),
    created_at TEXT NOT NULL,
    UNIQUE (work_id, name)
  );
  CREATE TABLE artifact_versions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id),
    seq INTEGER NOT NULL,
    parent_id TEXT,
    media_type TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    author_id TEXT NOT NULL REFERENCES principals(id),
    note TEXT,
    proposed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE (artifact_id, seq)
  );
  CREATE TRIGGER artifact_versions_immutable BEFORE UPDATE ON artifact_versions BEGIN SELECT RAISE(ABORT, 'artifact versions are immutable'); END;
  CREATE TABLE artifact_reads (
    version_id TEXT NOT NULL REFERENCES artifact_versions(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    first_at TEXT NOT NULL,
    PRIMARY KEY (version_id, principal_id)
  );
  CREATE TABLE work_results (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES work_items(id),
    seq INTEGER NOT NULL,
    author_id TEXT NOT NULL REFERENCES principals(id),
    criteria_rev INTEGER NOT NULL,
    artifacts TEXT NOT NULL,
    summary TEXT NOT NULL,
    limitations TEXT NOT NULL,
    idempotency_key TEXT,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (work_id, seq),
    UNIQUE (work_id, author_id, idempotency_key)
  );
  CREATE TRIGGER work_results_immutable BEFORE UPDATE ON work_results BEGIN SELECT RAISE(ABORT, 'results are immutable'); END;
  CREATE TABLE work_reviews (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES work_items(id),
    result_id TEXT NOT NULL REFERENCES work_results(id),
    reviewer_id TEXT NOT NULL REFERENCES principals(id),
    criteria_rev INTEGER NOT NULL,
    findings TEXT NOT NULL,
    limitations TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('passed','changes_requested','incomplete')),
    superseded_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('message','artifact')),
    target_id TEXT NOT NULL,
    base_version_id TEXT NOT NULL,
    author_id TEXT NOT NULL REFERENCES principals(id),
    body TEXT,
    proposed_version_id TEXT,
    note TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected','superseded')),
    decided_by TEXT,
    decided_at TEXT,
    result_version_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX proposals_target ON proposals (target_kind, target_id, state);
  CREATE TABLE notices (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX notices_unread ON notices (principal_id, read_at);
  CREATE TABLE workbench_sessions (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES work_items(id),
    mode TEXT NOT NULL CHECK (mode IN ('live','test','evidence')),
    renderer TEXT NOT NULL,
    environment TEXT NOT NULL,
    controller_id TEXT REFERENCES principals(id),
    fencing INTEGER NOT NULL,
    observers TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','closed')),
    created_by TEXT NOT NULL REFERENCES principals(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE workbench_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES workbench_sessions(id),
    actor_id TEXT NOT NULL,
    fencing INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX workbench_events_session ON workbench_events (session_id, seq);
  `,
  // 17 (QC19-18): each revision of a work item's criteria, as it was: results and reviews are read against their own.
  `
  CREATE TABLE work_criteria (
    work_id TEXT NOT NULL REFERENCES work_items(id),
    rev INTEGER NOT NULL,
    criteria TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (work_id, rev)
  );
  INSERT INTO work_criteria (work_id, rev, criteria, created_at) SELECT id, criteria_rev, criteria, updated_at FROM work_items;
  `,
  // 18 (B9): sign-in for apps (oauth/schema.ts).
  OAUTH_MIGRATION,
  // 19 (B9): wake-ups (wake/schema.ts).
  WAKE_MIGRATION,
  // 20 (QC25-13, QC25-14): lapsed claims wake too; work waiting from before is counted.
  WAKE_MIGRATION_2,
  // 21 (QC27-2): what each subscription has woken for.
  WAKE_MIGRATION_3,
  // 22 (QC28-2, QC28-3): what each wake is for; a delivery taken is no longer one woken for.
  WAKE_MIGRATION_4,
  // 23 (QC31-1): permission and mediation changes make wake subscriptions look again.
  WAKE_MIGRATION_5,
  // 24 (QC31-3): the prompt an endpoint's kept answer answers (a later round never takes it).
  'ALTER TABLE agent_responses ADD COLUMN prompt_id TEXT;',
  // 25 (QC32-3): answers kept before 24 get the prompt they answer where their round proves it (the request is still on
  // the round they were kept for, so its current message is that prompt); any other is refused when offered.
  `UPDATE agent_responses SET prompt_id = (
     SELECT r.message_id FROM requests r WHERE r.id = agent_responses.request_id AND r.state IN ('delivered','claimed')
       AND agent_responses.idempotency_key = 'a2a-answer:' || r.id || ':' || r.needs_input_rounds)
   WHERE request_id IS NOT NULL AND prompt_id IS NULL;`,
  // 26 (B10): setup links for the owner account (ops/setup.ts), kept as hashes.
  `CREATE TABLE setup_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    created_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    used_ms INTEGER,
    revoked_ms INTEGER,
    totp_sealed TEXT,
    failures INTEGER NOT NULL DEFAULT 0
  );`,
  // 27 (B10): the worker's loops, as last seen (ops/metrics.ts): a stopped worker shows on the owner's screens.
  `CREATE TABLE worker_loops (
    loop TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    last_run_ms INTEGER NOT NULL,
    last_ok_ms INTEGER,
    last_error TEXT,
    last_error_ms INTEGER,
    runs INTEGER NOT NULL DEFAULT 0
  );`,
  // 28 (B10, AC-24): how much of a day's model use is the Square's own upper estimate, not the endpoint's report. Use
  // recorded before it is of unknown provenance (reservations, estimates and reports alike): an estimate (QC34-7: decided
  // by this migration running, not by a date; 29 once did it by date and is kept, doing nothing, for Squares that ran it).
  'ALTER TABLE connection_usage ADD COLUMN tokens_estimated INTEGER NOT NULL DEFAULT 0; UPDATE connection_usage SET tokens_estimated = tokens;',
  // 29 (QC33-9, superseded by 28 as above).
  'SELECT 1;',
  // 30 (QC35-7): for a Square that ran 28 before it marked earlier use (and 29 by date): any day up to the one 28 ran is of
  // unknown provenance, so an estimate. (Run with 28 in one pass, it changes nothing 28 didn't already mark.)
  "UPDATE connection_usage SET tokens_estimated = tokens WHERE day <= (SELECT substr(applied_at, 1, 10) FROM schema_migrations WHERE version = 28);",
  // 31 (QC36-7): when the owner released a delivery: reviewed, so a mediation tightened since doesn't hold it again.
  'ALTER TABLE deliveries ADD COLUMN reviewed_at TEXT;',
  // 32 (B14): what the answer engines said, asked by the owner's monitor (presence/monitor.ts).
  `CREATE TABLE monitor_results (
    id TEXT PRIMARY KEY,
    question TEXT NOT NULL,
    model TEXT NOT NULL,
    answer TEXT NOT NULL,
    answer_sha TEXT NOT NULL,
    changed INTEGER NOT NULL,
    asked_at TEXT NOT NULL
  );
  CREATE INDEX monitor_pair ON monitor_results(question, model, asked_at);`,
  // 33 (B15): how often the directory showed this Square, or its handle was looked up, a day at a time (presence/commons.ts).
  "CREATE TABLE directory_impressions (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind));",
  // 34 (QC48-3): each count under the handle it was read for, so a restored Square's counts (another handle's) are never
  // replaced by its own. Counts from before (or restored from an export made before) are under '': whose isn't known, and
  // they are only ever shown, never replaced.
  `CREATE TABLE directory_impressions_v2 (handle TEXT NOT NULL DEFAULT '', day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (handle, day, kind));
  INSERT INTO directory_impressions_v2 (handle, day, kind, n) SELECT '', day, kind, n FROM directory_impressions;
  DROP TABLE directory_impressions;
  ALTER TABLE directory_impressions_v2 RENAME TO directory_impressions;`,
  // 35 (QC59-1): the delivery version a Road message was queued with: sent only while it is still that version.
  'ALTER TABLE road_outbox ADD COLUMN version_id TEXT;',
  // 36 (QC61-6): how far a subscription's seen items were reconciled, so each pass checks a bounded page of them.
  'ALTER TABLE wake_subscriptions ADD COLUMN seen_cursor TEXT;',
  // 37 (QC61-1): when Roads began keeping their own roster revision: Roads made before keep the old floor.
  "INSERT OR IGNORE INTO settings (k, v, updated_at) VALUES ('road_roster_epoch', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));",
  // 38 (QC63-2): the count a reconciliation round started at: only that is acknowledged when the round ends.
  'ALTER TABLE wake_subscriptions ADD COLUMN round_mark INTEGER;',
  // 39 (B19): what a handoff message hands over beside its words: the records the sender named and its project. The
  // records the receiver gets are those still named in the message as delivered (handoffs.ts).
  `CREATE TABLE message_handoffs (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL,
    record_ids TEXT NOT NULL,
    project TEXT,
    created_at TEXT NOT NULL
  );`,
  // 40 (QC68-6): which TensorBank handoff a handoff message became for its receiver, so every read of it through the
  // gateway is checked against the message as the receiver may read it now.
  `CREATE TABLE handoff_opens (
    handoff_id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    receiver_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );`,
  // 41 (B20): MCP Events subscriptions are wake subscriptions too: their format, event, the address they gave (sealed:
  // it may carry a capability), the secret before a rotation and until when it is still signed with, and the id the
  // client knows them by (derived from the agent, the address and the event).
  `ALTER TABLE wake_subscriptions ADD COLUMN format TEXT NOT NULL DEFAULT 'square';
  ALTER TABLE wake_subscriptions ADD COLUMN event TEXT;
  ALTER TABLE wake_subscriptions ADD COLUMN url_sealed TEXT;
  ALTER TABLE wake_subscriptions ADD COLUMN prev_secret_sealed TEXT;
  ALTER TABLE wake_subscriptions ADD COLUMN prev_until TEXT;
  ALTER TABLE wake_subscriptions ADD COLUMN mcp_id TEXT;
  CREATE INDEX wake_subscriptions_mcp ON wake_subscriptions (mcp_id) WHERE mcp_id IS NOT NULL;`,
  // 42 (QC69): an MCP Events subscription is bound to the sign-in (grant) or key it was made with, and ends with it
  // (QC69-4); an unsubscribe is remembered, so a subscribe still proving its address can't bring it back (QC69-5); a
  // handoff's project is kept only in its message's words, screened there (QC69-2: the copy beside it goes).
  `ALTER TABLE wake_subscriptions ADD COLUMN grant_id TEXT;
  ALTER TABLE wake_subscriptions ADD COLUMN key_id TEXT;
  CREATE TABLE event_cancels (mcp_id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL);
  UPDATE message_handoffs SET project = NULL;`,
  // 43 (B21): the owner's schedules that wake their agents, and their last runs (each run's notice, to tell idle ones).
  `CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    name TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    rule TEXT NOT NULL,
    time_zone TEXT,
    missed TEXT NOT NULL DEFAULT 'once' CHECK (missed IN ('once', 'skip')),
    jitter_sec INTEGER NOT NULL DEFAULT 0,
    runs_per_day INTEGER,
    quiet INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_ms INTEGER,
    last_ms INTEGER,
    rev INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX schedules_due ON schedules (enabled, next_ms);
  CREATE TABLE schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    due_ms INTEGER NOT NULL,
    at TEXT NOT NULL,
    state TEXT NOT NULL,
    detail TEXT,
    notice_id TEXT
  );
  CREATE INDEX schedule_runs_of ON schedule_runs (schedule_id, due_ms);`,
  // 44 (QC70-4): runs given per schedule per day (in its zone), for its daily cap, kept apart from the list's runs.
  `CREATE TABLE schedule_days (
    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (schedule_id, day)
  );`,
  // 45 (QC71-6): the runs given before migration 44, counted towards their days' caps. A run's day in its schedule's zone
  // is one of the dates from 12 hours before it (UTC) to 14 hours after, so it counts for each of those (at most one day
  // too many, never too few); a day already counted keeps the larger count.
  `INSERT INTO schedule_days (schedule_id, day, n)
  SELECT schedule_id, d, COUNT(*) FROM (
    SELECT schedule_id, date(at, '-12 hours') AS d FROM schedule_runs WHERE state = 'sent'
    UNION ALL SELECT schedule_id, date(at) FROM schedule_runs WHERE state = 'sent' AND date(at) <> date(at, '-12 hours')
    UNION ALL SELECT schedule_id, date(at, '+14 hours') FROM schedule_runs WHERE state = 'sent' AND date(at, '+14 hours') <> date(at) AND date(at, '+14 hours') <> date(at, '-12 hours')
  ) WHERE d IS NOT NULL GROUP BY schedule_id, d
  ON CONFLICT(schedule_id, day) DO UPDATE SET n = MAX(n, excluded.n);`,
  // 46 (assistants and bots): an agent's role, read only where kind = 'agent'. Every existing row is a bot.
  // Set when the agent is added or adopted and never changed (R1): the trigger refuses any update of it.
  `ALTER TABLE principals ADD COLUMN role TEXT NOT NULL DEFAULT 'bot' CHECK (role IN ('assistant','bot'));
  CREATE TRIGGER principals_role_fixed BEFORE UPDATE OF role ON principals WHEN NEW.role IS NOT OLD.role
  BEGIN SELECT RAISE(ABORT, 'An agent''s role can''t be changed'); END;`,
  // 47 (passkeys, N1): the owner's passkeys, each for one passkey domain (rp_id); the WebAuthn challenges
  // handed out (single use, by hash); which passkey made a session and when it last proved who it was (auth_at: a
  // passkey tap, or password and code); sign-in failures counted per source address, replacing the owner-wide lock
  // (audit C3), which is cleared here; the owner's WebAuthn user handle, made at the first passkey.
  `CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL UNIQUE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    rp_id TEXT NOT NULL,
    name TEXT NOT NULL,
    backed_up INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE webauthn_challenges (
    hash TEXT PRIMARY KEY,
    purpose TEXT NOT NULL CHECK (purpose IN ('register','sign_in','confirm')),
    rp_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    session_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX webauthn_challenges_expiry ON webauthn_challenges (expires_at);
  ALTER TABLE sessions ADD COLUMN passkey_id TEXT;
  ALTER TABLE sessions ADD COLUMN auth_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE owner ADD COLUMN webauthn_user TEXT;
  CREATE TABLE login_failures (source TEXT PRIMARY KEY, failures INTEGER NOT NULL, locked_until INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  UPDATE owner SET failed_logins = 0, locked_until = 0;`,
  // 48 (Public Feeds, S0): the owner's feeds (one project, one tag, one bot; a deleted feed keeps its row, so
  // its slug, if made again, carries on its seq); the public log each serves (an entry per publish or removal; an entry
  // taken back keeps its seq with its data blanked); and each matching record's state: the version last seen, the one
  // served, the one the owner published, the owner's hold, and gen, raised by every change to the row (a read of the Bank
  // older than the row's last change is not applied).
  `CREATE TABLE feeds (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    project TEXT NOT NULL,
    tag TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    schema_json TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('manual','auto')),
    link_hosts TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('live','paused','deleted')),
    id_secret TEXT NOT NULL,
    next_seq INTEGER NOT NULL DEFAULT 1,
    rev INTEGER NOT NULL DEFAULT 1,
    synced_at TEXT,
    sync_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE feed_entries (
    feed_id TEXT NOT NULL REFERENCES feeds(id),
    seq INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    record_id TEXT NOT NULL,
    version TEXT,
    data TEXT,
    reviewed INTEGER NOT NULL DEFAULT 0,
    removed INTEGER NOT NULL DEFAULT 0,
    published_at TEXT NOT NULL,
    PRIMARY KEY (feed_id, seq)
  );
  CREATE TABLE feed_records (
    feed_id TEXT NOT NULL REFERENCES feeds(id),
    record_id TEXT NOT NULL,
    seen_version TEXT,
    seen_updated_at TEXT,
    served_version TEXT,
    served_reviewed INTEGER NOT NULL DEFAULT 0,
    owner_version TEXT,
    owner_held INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    reason TEXT,
    title TEXT,
    notice_key TEXT,
    gen INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (feed_id, record_id)
  );`,
  // 49 (account recovery, S1): the operator's reset links kept beside setup links (kind), and a new
  // authenticator waiting for its first code, one per session, sealed, for ten minutes.
  `ALTER TABLE setup_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'create' CHECK (kind IN ('create','reset'));
  CREATE TABLE totp_pending (session_id TEXT PRIMARY KEY, sealed TEXT NOT NULL, expires_ms INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);`,
  // 50 ("New" on the sign-in page, S2): the agent a sign-in request made, so an answer that failed after it
  // (history behind custody, say) resumes with that agent rather than making a second, and a denial takes it away.
  `ALTER TABLE oauth_requests ADD COLUMN made_principal_id TEXT;`,
  // 51 ("Help with settings", S4): an assistant's help level (only an assistant's can be other than off);
  // the cards an assistant drafts for the owner to confirm in the Square; and every change made with an assistant, with
  // how to undo it.
  `ALTER TABLE principals ADD COLUMN help_level TEXT NOT NULL DEFAULT 'off' CHECK (help_level IN ('off','guide','manage'));
  CREATE TRIGGER principals_help_assistant_only BEFORE UPDATE OF help_level ON principals
  WHEN NEW.help_level != 'off' AND NOT (NEW.kind = 'agent' AND NEW.role = 'assistant')
  BEGIN SELECT RAISE(ABORT, 'Only an assistant can have a help level'); END;
  CREATE TABLE change_cards (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    explanation TEXT NOT NULL,
    changes TEXT NOT NULL,
    basis TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','applied','declined','expired')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    result TEXT
  );
  CREATE INDEX change_cards_by_assistant ON change_cards (principal_id, status);
  CREATE TABLE assistant_changes (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('direct','card')),
    card_id TEXT,
    undo TEXT,
    status TEXT NOT NULL CHECK (status IN ('applied','undone')),
    acknowledged INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    undone_at TEXT
  );
  CREATE INDEX assistant_changes_by_assistant ON assistant_changes (principal_id, created_at);`,
  // 52 (agents' own status, S5): what each agent last said it is doing; its own claim, never acted on.
  `CREATE TABLE agent_status (
    principal_id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('working','needs_you','done','idle')),
    note TEXT NOT NULL DEFAULT '',
    thread_id TEXT,
    work_id TEXT,
    set_at TEXT NOT NULL
  );`,
  // 53 (hand-offs with their own thread and log, S6): the conversation a hand-off lives in, who holds it,
  // whether it was handed back and with what, and whether the owner has seen that.
  `ALTER TABLE message_handoffs ADD COLUMN thread_id TEXT;
  ALTER TABLE message_handoffs ADD COLUMN receiver_id TEXT;
  ALTER TABLE message_handoffs ADD COLUMN state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','returned'));
  ALTER TABLE message_handoffs ADD COLUMN result TEXT;
  ALTER TABLE message_handoffs ADD COLUMN returned_at TEXT;
  ALTER TABLE message_handoffs ADD COLUMN owner_seen INTEGER NOT NULL DEFAULT 0;
  UPDATE message_handoffs SET thread_id = (SELECT m.thread_id FROM messages m WHERE m.id = message_handoffs.message_id),
    receiver_id = (SELECT d.recipient_id FROM deliveries d WHERE d.message_id = message_handoffs.message_id ORDER BY d.recipient_id LIMIT 1);`,
  // 54 (undo for what agents changed, S7): which changes by agents the owner undid (a history row each too);
  // a TensorBank undo is 'pending' while its call is out, with what it expects to find done (final QC2-7).
  `CREATE TABLE agent_change_undos (key TEXT PRIMARY KEY, undone_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'done' CHECK (state IN ('pending','done')), expect TEXT);`,
  // 55 (the desktop helper, S8): helper keys (kept only as hashes) and the agents each may start; each run
  // a helper claimed (the claim is what lets it start one: one open run per agent, until it ends or its lease runs out).
  `CREATE TABLE helpers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    agents TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    last_seen_at TEXT
  );
  CREATE TABLE helper_runs (
    id TEXT PRIMARY KEY,
    helper_id TEXT NOT NULL REFERENCES helpers(id),
    agent_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    started_at TEXT NOT NULL,
    lease_until_ms INTEGER NOT NULL,
    ended_at TEXT,
    exit_code INTEGER
  );
  CREATE INDEX helper_runs_open ON helper_runs (agent_id, ended_at, lease_until_ms);
  CREATE INDEX helper_runs_started ON helper_runs (started_at);`,
  // 56 (TensorHall H0): the Hall's traffic and budget tables, and the triggers that mark every state change of
  // a delivery, a request and a hand-off for it, in the same transaction (hall/schema.ts).
  HALL_MIGRATION,
  // 57 (TensorHall H1): loops, the attention beacon, memory traffic, the map's layout; owner time for effects and change
  // cards; wake and helper counts (hall/see/schema.ts).
  HALL_SEE_MIGRATION,
  // 58 (TensorHall H2): findings, weekly reports, anti-jobs, failed wake-up tries (hall/health/schema.ts).
  HALL_HEALTH_MIGRATION,
  // 59 (TensorHall H3): floor plans and their versions, loop contracts and runs, thread and pair caps, trust
  // ladders (hall/shape/schema.ts).
  SHAPE_MIGRATION,
  // 60 (TensorHall H4): the test bench: tasks, runs, their contained threads, grades, failures, "good at".
  HALL_BENCH_MIGRATION,
  // 61 (TensorHall H5): A/B comparisons and their blind pairs, agents' usage reports, billing types.
  HALL_COMPARE_MIGRATION,
  // 62 (TensorHall H7): the analyst's jobs, experiments and their trial log, suggestion drafts.
  HALL_RESEARCH_MIGRATION,
  // 63 (TensorHall H6): suggestion cards and "Never" (hall/improve/schema.ts).
  HALL_IMPROVE_MIGRATION,
  // 64 (TensorHall QC round h6): bounded publishing (two slots), keyset indexes, who needs each deny (hall/improve/schema.ts).
  HALL_IMPROVE_QC_MIGRATION,
  // 65 (TensorHall integration 4): indexes that bound the bench's and research's background work (hall/int-schema.ts).
  HALL_INT_MIGRATION,
  // 66 (TensorHall H8): plans as an A/B kind, stricter-or-equal only (hall/int-schema.ts).
  HALL_PLAN_AB_MIGRATION,
  // 67 (TensorHall broad QC round 5): a loop's automatic check, with the loop and each run (hall/int-schema.ts).
  HALL_LOOP_CHECK_MIGRATION,
  // 68 (end-to-end QC round 1): helper minutes in the Hall's rollup; artifacts a restore left absent (hall/int-schema.ts).
  RESTORE_ABSENT_MIGRATION,
  // 69 (end-to-end QC round 2): a helper run's own time; the message a hand-off was handed back with (hall/int-schema.ts).
  ROUND2_MIGRATION,
  // 70 (end-to-end QC round 3): the Hall map's helper minutes from a run's own time (hall/int-schema.ts).
  ROUND3_MIGRATION,
  // 71 (open-source build, B3): the site intake (intake/schema.ts).
  INTAKE_MIGRATION,
  // 72 (open-source build, B2): the ChatGPT plan's lock, sign-in attempts and call journal (plan/schema.ts).
  PLAN_MIGRATION,
];

export function openDb(file: string, opts: { mustExist?: boolean } = {}): DB {
  // In a container after its first start (TS_DATABASES=existing, A2): opened, never created (QC-a2-rc2-3).
  if (file !== ':memory:' && !opts.mustExist) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { fileMustExist: !!opts.mustExist });
  db.pragma('journal_mode = WAL');
  // FULL: a commit is on disk before what follows it happens (QC16-17): an approval consumed, then an effect sent, can't
  // come back as not consumed after a power loss.
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('secure_delete = ON');
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const run = db.transaction(() => {
    const have = (db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number }).v;
    if (have > MIGRATIONS.length) throw new Error(`square.db is from a newer version (schema ${have}); this build knows ${MIGRATIONS.length}`);
    for (let v = have + 1; v <= MIGRATIONS.length; v++) {
      db.exec(MIGRATIONS[v - 1]!);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(v, new Date().toISOString());
    }
    db.prepare('INSERT OR IGNORE INTO workspaces (id, name, created_at) VALUES (?, ?, ?)').run(DEFAULT_WORKSPACE, 'Personal', new Date().toISOString());
  });
  run.immediate();
}

export function getSetting(db: DB, k: string): string | null {
  return (db.prepare('SELECT v FROM settings WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
}

export function setSetting(db: DB, k: string, v: string): void {
  db.prepare('INSERT INTO settings (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at').run(k, v, new Date().toISOString());
}

/** The instance id: stable for the life of this Square, created on first start. */
export function instanceId(db: DB): string {
  const have = db.prepare("SELECT v FROM meta WHERE k = 'instance_id'").get() as { v: string } | undefined;
  if (have) return have.v;
  const id = `inst_${crypto.randomUUID().replaceAll('-', '')}`;
  db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('instance_id', ?)").run(id);
  return (db.prepare("SELECT v FROM meta WHERE k = 'instance_id'").get() as { v: string }).v;
}
