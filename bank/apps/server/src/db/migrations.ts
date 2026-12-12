import type Database from 'better-sqlite3';
import { indexRecord } from '../search/indexer.js';
import { ID_PATTERN, newId, sha256hex } from '../util.js';
import { nameKey, spelledIn } from '../names.js';
import { callsUncitedTool, recordIdsIn } from '../textrefs.js';

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /** Rebuilds tables that others reference, so it runs with foreign key enforcement off (SQLite's 12-step ALTER procedure). */
  foreignKeysOff?: boolean;
  /** Data step run after `sql`, inside the same transaction. */
  run?: (db: Database.Database) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init',
    sql: `
CREATE TABLE owner (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  totp_secret TEXT NOT NULL,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE recovery_codes (
  code_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  used_at TEXT
);

-- Non-owner identities that call TensorBank: the ChatGPT plugin and, later, each agent bot.
CREATE TABLE principals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('chatgpt', 'agent')),
  name TEXT NOT NULL UNIQUE,
  team TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  registration TEXT NOT NULL CHECK (registration IN ('dcr', 'cimd')),
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL,
  client_secret_hash TEXT,
  jwks_uri TEXT,
  metadata TEXT NOT NULL,
  fetched_at INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  family_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  family_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX oauth_tokens_principal ON oauth_tokens(principal_id);

-- Layer 1 (original) lives in artifacts/ addressed by original_sha256; layer 2 is body_md.
CREATE TABLE records (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('source', 'derived')),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  project TEXT,
  source TEXT NOT NULL,
  source_ref TEXT,
  original_sha256 TEXT,
  body_md TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  origin_principal_id TEXT REFERENCES principals(id),
  review_state TEXT NOT NULL DEFAULT 'reviewed' CHECK (review_state IN ('unreviewed', 'reviewed')),
  is_fixture INTEGER NOT NULL DEFAULT 0 CHECK (is_fixture IN (0, 1)),
  occurred_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX records_project ON records(project);
CREATE INDEX records_source ON records(source, source_ref);

-- Graph edges between records (derived_from, cites, ...).
CREATE TABLE edges (
  id TEXT PRIMARY KEY,
  src_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  dst_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  rel TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (src_id, dst_id, rel)
);
CREATE INDEX edges_dst ON edges(dst_id, rel);

-- Provenance of every AI-produced record: which playbook version and model produced it.
CREATE TABLE enrichments (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  playbook_version INTEGER NOT NULL,
  playbook_sha256 TEXT NOT NULL,
  model_reported TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  work_item_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled')),
  input_record_ids TEXT NOT NULL,
  is_fixture INTEGER NOT NULL DEFAULT 0 CHECK (is_fixture IN (0, 1)),
  result_record_id TEXT REFERENCES records(id),
  rejected_submissions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX work_items_pending ON work_items(task, status, created_at);

CREATE TABLE work_submissions (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'duplicate')),
  errors TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  outcome TEXT NOT NULL,
  detail TEXT,
  ip TEXT
);
CREATE INDEX audit_at ON audit_log(at);
`,
  },
  {
    version: 2,
    name: 'record-store',
    foreignKeysOff: true,
    sql: `
-- Layer 1: originals exactly as received, content-addressed under the artifacts directory.
CREATE TABLE artifacts (
  sha256 TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  filename TEXT,
  storage TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Records gain separate processing, review and lifecycle states, source timestamps and an
-- owner-override flag. created_at is the ingestion time; source_created_at is the original time.
CREATE TABLE records_v2 (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('source', 'derived')),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  project TEXT,
  source TEXT NOT NULL,
  source_ref TEXT,
  original_sha256 TEXT REFERENCES artifacts(sha256),
  body_md TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  current_revision_id TEXT,
  revision_count INTEGER NOT NULL DEFAULT 1,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('source', 'owner', 'ai', 'agent', 'system')),
  origin_principal_id TEXT REFERENCES principals(id),
  processing_state TEXT NOT NULL DEFAULT 'accepted' CHECK (processing_state IN ('accepted', 'extracting', 'indexing', 'ready', 'partial', 'failed')),
  review_state TEXT NOT NULL DEFAULT 'unreviewed' CHECK (review_state IN ('unreviewed', 'suggested', 'confirmed', 'disputed', 'rejected')),
  lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('active', 'superseded', 'archived', 'deletion_pending', 'deleted')),
  owner_override INTEGER NOT NULL DEFAULT 0 CHECK (owner_override IN (0, 1)),
  stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  importance REAL NOT NULL DEFAULT 0.5 CHECK (importance BETWEEN 0 AND 1),
  is_fixture INTEGER NOT NULL DEFAULT 0 CHECK (is_fixture IN (0, 1)),
  source_created_at TEXT,
  source_modified_at TEXT,
  observed_at TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO records_v2 (id, kind, type, title, project, source, source_ref, original_sha256, body_md, body_sha256,
  origin_kind, origin_principal_id, review_state, is_fixture, source_created_at, observed_at, created_at, updated_at)
SELECT r.id, r.kind, r.type, r.title, r.project, r.source,
  CASE WHEN r.is_fixture = 1 AND r.kind = 'source' THEN COALESCE(r.project, 'fixture') || '/' || r.id ELSE r.source_ref END,
  NULL, r.body_md, r.body_sha256,
  CASE WHEN r.kind = 'source' THEN 'source' WHEN p.kind = 'agent' THEN 'agent' ELSE 'ai' END,
  r.origin_principal_id,
  CASE r.review_state WHEN 'reviewed' THEN 'confirmed' ELSE 'unreviewed' END,
  r.is_fixture, r.occurred_at, r.created_at, r.created_at, r.updated_at
FROM records r LEFT JOIN principals p ON p.id = r.origin_principal_id;

DROP TABLE records;
ALTER TABLE records_v2 RENAME TO records;
CREATE INDEX records_project ON records(project);
CREATE INDEX records_updated ON records(lifecycle_state, updated_at);
CREATE INDEX records_review ON records(kind, review_state);
CREATE UNIQUE INDEX records_source_item ON records(source, source_ref) WHERE source_ref IS NOT NULL AND kind = 'source';

-- Every change to a record's text is a revision. records.body_md mirrors the current one.
CREATE TABLE revisions (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  original_sha256 TEXT,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('source', 'owner', 'ai', 'agent', 'system')),
  actor TEXT NOT NULL,
  note TEXT,
  applied INTEGER NOT NULL DEFAULT 1 CHECK (applied IN (0, 1)),
  source_modified_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (record_id, seq)
);

CREATE TABLE record_tags (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('source', 'rule', 'ai', 'owner')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (record_id, tag)
);
CREATE INDEX record_tags_tag ON record_tags(tag);

-- Layer 3: the plain-text index copy. search_docs maps a stable integer doc number to each record
-- and remembers which body version is indexed; search_fts holds the weighted columns.
CREATE TABLE search_docs (
  doc_no INTEGER PRIMARY KEY,
  record_id TEXT NOT NULL UNIQUE REFERENCES records(id) ON DELETE CASCADE,
  indexed_sha256 TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE search_fts USING fts5(title, headings, tags, body, tokenize = 'porter unicode61 remove_diacritics 2');
CREATE TRIGGER search_docs_delete AFTER DELETE ON search_docs BEGIN
  DELETE FROM search_fts WHERE rowid = old.doc_no;
END;

-- Nodes group records; a node's synthesis is a derived record that goes stale when members change.
CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'topic',
  synthesis_record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE node_members (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  added_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, record_id)
);
CREATE INDEX node_members_record ON node_members(record_id);

-- When a record's text changes, results derived from it and nodes containing it become stale.
CREATE TRIGGER records_body_changed AFTER UPDATE OF body_sha256 ON records WHEN old.body_sha256 IS NOT new.body_sha256 BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = new.updated_at WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;

-- Private admin GUI sessions. Only the token's sha256 is stored.
CREATE TABLE admin_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  ip TEXT,
  user_agent TEXT
);
`,
    run: (db) => {
      // Give every existing record its first revision and index it.
      const rows = db.prepare('SELECT id, title, body_md, body_sha256, origin_kind, origin_principal_id, created_at FROM records').all() as {
        id: string;
        title: string;
        body_md: string;
        body_sha256: string;
        origin_kind: string;
        origin_principal_id: string | null;
        created_at: string;
      }[];
      const insRev = db.prepare(
        `INSERT INTO revisions (id, record_id, seq, title, body_md, body_sha256, origin_kind, actor, note, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'imported by migration 2', ?)`,
      );
      const setRev = db.prepare("UPDATE records SET current_revision_id = ?, processing_state = 'ready' WHERE id = ?");
      for (const r of rows) {
        const revId = newId('rev');
        insRev.run(revId, r.id, r.title, r.body_md, r.body_sha256, r.origin_kind, r.origin_principal_id ?? 'source', r.created_at);
        setRev.run(revId, r.id);
        indexRecord(db, r.id);
      }
    },
  },
  {
    version: 3,
    name: 'assistant-connections',
    foreignKeysOff: true,
    sql: `
-- Connections may now be other owner apps (Codex, ...) besides ChatGPT and bots.
CREATE TABLE principals_v3 (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('chatgpt', 'assistant', 'agent')),
  name TEXT NOT NULL UNIQUE,
  team TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO principals_v3 SELECT id, kind, name, team, status, created_at, updated_at FROM principals;
DROP TABLE principals;
ALTER TABLE principals_v3 RENAME TO principals;

-- Memory saves are deduplicated and rate-limited per connection.
CREATE INDEX records_origin ON records(origin_principal_id, created_at);
`,
  },
  {
    version: 4,
    name: 'vectors-backups-ask-agents-graph',
    sql: `
-- Vector index bookkeeping. The vectors themselves live in the sqlite-vec table vec_chunks, which is
-- created at runtime because its width depends on the embedding model. chunk_no is its rowid.
CREATE TABLE vector_chunks (
  chunk_no INTEGER PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  start_char INTEGER NOT NULL,
  end_char INTEGER NOT NULL,
  model TEXT NOT NULL
);
CREATE INDEX vector_chunks_record ON vector_chunks(record_id);
CREATE TABLE vector_state (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  indexed_sha256 TEXT NOT NULL,
  model TEXT NOT NULL,
  chunks INTEGER NOT NULL,
  indexed_at TEXT NOT NULL
);
-- Each record's closest records by meaning, refreshed when its vectors change (graph "similar" edges).
CREATE TABLE record_neighbors (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  neighbor_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  sim REAL NOT NULL,
  PRIMARY KEY (record_id, neighbor_id)
);
CREATE INDEX record_neighbors_neighbor ON record_neighbors(neighbor_id);

-- Encrypted backups made by the backup job, and when the owner's PC last copied each one.
CREATE TABLE backup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  file TEXT,
  bytes INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'ok', 'error')),
  error TEXT,
  pulled_at TEXT
);

-- Task parameters for work items (the question, for Ask).
ALTER TABLE work_items ADD COLUMN params TEXT;

-- Bot read/write policy (JSON); null means the default for the connection kind.
ALTER TABLE principals ADD COLUMN policy TEXT;

-- Graph layout the owner arranged, per record.
CREATE TABLE graph_positions (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  x REAL NOT NULL,
  y REAL NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 5,
    name: 'transitive-staleness',
    sql: `
-- A result derived from a stale result is stale too (e.g. an Ask answer citing a summary whose
-- source changed). Fires per level; needs PRAGMA recursive_triggers = ON (set in openDb).
CREATE TRIGGER records_stale_propagate AFTER UPDATE OF stale ON records WHEN new.stale = 1 AND old.stale = 0 BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
END;
-- Results already derived from stale inputs.
UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (
  SELECT e.src_id FROM edges e JOIN records s ON s.id = e.dst_id WHERE e.rel = 'derived_from' AND s.stale = 1
);
`,
  },
  {
    version: 6,
    name: 'title-staleness',
    sql: `
-- Models are given each input's title as well as its text, so a title change makes results stale too.
CREATE TRIGGER records_title_changed AFTER UPDATE OF title ON records WHEN old.title IS NOT new.title BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = new.updated_at WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
`,
  },
  {
    version: 7,
    name: 'node-staleness-propagation',
    sql: `
-- A node synthesised from a result that has gone stale (directly or transitively) is stale too.
DROP TRIGGER records_stale_propagate;
CREATE TRIGGER records_stale_propagate AFTER UPDATE OF stale ON records WHEN new.stale = 1 AND old.stale = 0 BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = new.updated_at WHERE stale = 0 AND id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
-- Nodes that already have stale members.
UPDATE nodes SET stale = 1 WHERE stale = 0 AND id IN (
  SELECT m.node_id FROM node_members m JOIN records r ON r.id = m.record_id WHERE r.stale = 1
);
`,
  },
  {
    version: 8,
    name: 'client-jwks-cache',
    sql: `
-- The last good copy of a private_key_jwt client's published keys (src/auth/oauth.ts clientKeys).
ALTER TABLE oauth_clients ADD COLUMN jwks_cache TEXT;
ALTER TABLE oauth_clients ADD COLUMN jwks_fetched_at INTEGER;
`,
  },
  {
    version: 9,
    name: 'node-staleness-time',
    sql: `
-- A node that goes stale is stamped with the time it happened, not the triggering record's
-- updated_at: a derived record made stale by propagation keeps its older updated_at, and copying
-- that would backdate the node past a queued synthesis (src/work.ts compares the two).
DROP TRIGGER records_body_changed;
CREATE TRIGGER records_body_changed AFTER UPDATE OF body_sha256 ON records WHEN old.body_sha256 IS NOT new.body_sha256 BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_title_changed;
CREATE TRIGGER records_title_changed AFTER UPDATE OF title ON records WHEN old.title IS NOT new.title BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_stale_propagate;
CREATE TRIGGER records_stale_propagate AFTER UPDATE OF stale ON records WHEN new.stale = 1 AND old.stale = 0 BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  -- Already-stale nodes are re-stamped too: a synthesis queued before this change must not clear it.
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
`,
  },
  {
    version: 10,
    name: 'tag-exclusions-review-staleness',
    sql: `
-- Tags the owner removed from a record; source updates don't bring them back (records.ts).
CREATE TABLE record_tag_exclusions (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (record_id, tag)
);
-- Models are told each input's review state (confirmed, disputed, ...), so a change makes the
-- results built on it stale, like a text change.
CREATE TRIGGER records_review_changed AFTER UPDATE OF review_state ON records WHEN old.review_state IS NOT new.review_state BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
`,
  },
  {
    version: 11,
    name: 'metadata-and-deletion-staleness',
    sql: `
-- Models are also given each input's project and type, so correcting them makes results stale.
CREATE TRIGGER records_meta_changed AFTER UPDATE OF project, type ON records
WHEN old.project IS NOT new.project OR old.type IS NOT new.type BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel = 'derived_from');
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
-- A result whose input or cited record goes away (deleted, purged, fixtures cleared) is stale:
-- it keeps claims and citations that no longer have evidence. Runs before the cascade removes the
-- edges; transitive dependents follow through records_stale_propagate.
CREATE TRIGGER records_removed BEFORE DELETE ON records BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = old.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = old.id);
END;
CREATE TRIGGER records_deleted AFTER UPDATE OF lifecycle_state ON records
WHEN new.lifecycle_state IN ('deleted', 'deletion_pending') AND old.lifecycle_state NOT IN ('deleted', 'deletion_pending') BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
`,
  },
  {
    version: 12,
    name: 'utc-source-times',
    sql: `
-- Source times in one UTC form (as nowIso writes), so text order is time order (records.ts
-- toInstant). SQLite's date functions apply any +HH:MM offset. Unparseable values are left alone.
UPDATE records SET source_created_at = strftime('%Y-%m-%dT%H:%M:%fZ', source_created_at)
  WHERE source_created_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', source_created_at) IS NOT NULL;
UPDATE records SET source_modified_at = strftime('%Y-%m-%dT%H:%M:%fZ', source_modified_at)
  WHERE source_modified_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', source_modified_at) IS NOT NULL;
UPDATE revisions SET source_modified_at = strftime('%Y-%m-%dT%H:%M:%fZ', source_modified_at)
  WHERE source_modified_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', source_modified_at) IS NOT NULL;
-- Login metadata stored before User-Agents were checked for credentials.
UPDATE admin_sessions SET user_agent = NULL;
`,
  },
  {
    version: 13,
    name: 'fixed-width-source-times',
    sql: `
-- One fraction width per column, so text order is time order (records.ts toInstant):
-- source_modified_at orders versions and keeps nanoseconds (9 digits); source_created_at is shown
-- and sorted alongside created_at, so it keeps milliseconds (3 digits).
UPDATE records SET source_modified_at = substr(source_modified_at, 1, 20) || substr(substr(source_modified_at, 21, length(source_modified_at) - 21) || '000000000', 1, 9) || 'Z'
  WHERE source_modified_at GLOB '????-??-??T??:??:??.*Z';
UPDATE revisions SET source_modified_at = substr(source_modified_at, 1, 20) || substr(substr(source_modified_at, 21, length(source_modified_at) - 21) || '000000000', 1, 9) || 'Z'
  WHERE source_modified_at GLOB '????-??-??T??:??:??.*Z';
UPDATE records SET source_created_at = substr(source_created_at, 1, 23) || 'Z'
  WHERE source_created_at GLOB '????-??-??T??:??:??.????*Z';
`,
  },
  {
    version: 14,
    name: 'artifact-deletions',
    sql: `
-- Original files to delete (replaced by redacted versions). Recorded in the same transaction that
-- drops their artifact rows, deleted afterwards, and retried until gone; backups skip them.
CREATE TABLE artifact_deletions (
  storage TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 15,
    name: 'bot-onboarding-and-indexes',
    sql: `
-- What the onboarding wizard knows about a bot: where it runs, what it's for, and the owner's brief
-- for its index. While connect_until (unix seconds) is in the future, the approval page offers
-- this bot first.
CREATE TABLE agent_profiles (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('chatgpt-dot', 'grok-bot', 'hermes', 'other')),
  purpose TEXT,
  index_brief TEXT,
  connect_until INTEGER,
  connected_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Each bot's index: a short map of what it can read, written by ChatGPT from only those records.
-- Not a record, so no other connection can search or read it. input_ids are every record the
-- writer was given: the index is served only while the bot can still read all of them.
CREATE TABLE bot_indexes (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  work_item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  input_ids TEXT NOT NULL,
  basis TEXT NOT NULL,
  model_reported TEXT NOT NULL,
  playbook_version INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX bot_indexes_principal ON bot_indexes(principal_id, created_at);
`,
  },
  {
    version: 16,
    name: 'bot-index-dependencies',
    sql: `
-- Indexes written before every record behind their catalog was tracked as a dependency can't be
-- withheld safely: they go (the hourly schedule queues fresh ones), and so do requests queued
-- without that list.
DELETE FROM bot_indexes;
UPDATE work_items SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task = 'bot-index' AND status = 'pending' AND json_extract(params, '$.deps') IS NULL;
`,
  },
  {
    version: 17,
    name: 'lineage-tombstones',
    sql: `
-- Read access follows lineage (agents.ts withLineage): a record built on one an app may not read is
-- unreadable too. Removing a record removes its edges, so that dependency would vanish with it:
-- records built directly on a removed record are marked here first, and stay unreadable to apps
-- and bots (what they hold came from something that no longer exists to be checked). Records built
-- on those follow through their own, surviving edges.
ALTER TABLE records ADD COLUMN lineage_blocked INTEGER NOT NULL DEFAULT 0 CHECK (lineage_blocked IN (0, 1));
DROP TRIGGER records_removed;
CREATE TRIGGER records_removed BEFORE DELETE ON records BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = old.id AND rel IN ('derived_from', 'cites'));
  UPDATE records SET lineage_blocked = 1 WHERE lineage_blocked = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = old.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = old.id);
END;
`,
  },
  {
    version: 18,
    name: 'lineage-repair',
    sql: '',
    // Results written before lineage was tracked this way may have lost their dependencies: a
    // purged input took its edges with it, and older submissions linked only the inputs still
    // readable at the time. Rebuilt from each completed work item's queued inputs: an edge to every
    // input that still exists, and lineage_blocked where one is gone. A stale derived record that no
    // work item accounts for can't be reconstructed, so it is blocked too (fail closed).
    run: (db) => repairLineage(db),
  },
  {
    version: 19,
    name: 'removed-connections',
    sql: `
-- A connection the owner removed (Agents -> Remove): kept as a row because its saved records still
-- name it, but disabled, renamed out of the way, and left out of every list.
ALTER TABLE principals ADD COLUMN removed_at TEXT;
`,
  },
  {
    version: 20,
    name: 'digests-briefs-project-aliases',
    sql: `
-- Project names as they arrive (a folder name, an old name) mapped to the project they mean, by
-- case-folded alias. Applied when records arrive; the owner adds them by renaming or merging a
-- project. canonical NULL means "no project" (a folder such as System32 is not a project).
CREATE TABLE project_aliases (
  alias_folded TEXT PRIMARY KEY,
  alias TEXT NOT NULL,
  canonical TEXT,
  created_at TEXT NOT NULL
);

-- The current digest of a long record (a conversation): what it was written from (the record's
-- body hash then), so a changed record gets a new one. Long records are digested in parts first.
CREATE TABLE digests (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  digest_record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  basis TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE digest_parts (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  part_index INTEGER NOT NULL,
  slice_sha TEXT NOT NULL,
  part_record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (record_id, part_index)
);

-- The current brief of each project: what it was written from, so changes queue a new one.
CREATE TABLE briefs (
  project_folded TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  brief_record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  basis TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
    // Folder names collectors used as project names are not projects, unless a bot's policy denies
    // that project or uses it as its inbox: clearing those would make the records readable to the
    // bot (renameProject refuses the same), so they keep their name until the owner decides.
    run: (db) => {
      const names = ['system32', 'syswow64', 'windows', 'users', 'home', 'tmp', 'temp', 'desktop', 'downloads', 'documents'];
      const kept = policyProjectNames(db);
      const alias = db.prepare("INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES (?, ?, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
      // tb_fold (db.ts, registered before migrating) is how policies match project names.
      const clear = db.prepare("UPDATE records SET project = NULL WHERE kind = 'source' AND tb_fold(project) = ?");
      for (const n of names) {
        if (kept.has(n)) continue;
        alias.run(n, n);
        clear.run(n);
      }
    },
  },
  {
    version: 21,
    name: 'conflict-checks',
    sql: `
-- Records ChatGPT has checked for contradictions with their neighbours (review.ts), by the body
-- they had then: a record is checked again only after it changes.
CREATE TABLE conflict_checks (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  basis TEXT NOT NULL,
  checked_at TEXT NOT NULL
);
`,
  },
  {
    version: 22,
    name: 'search-evals',
    sql: `
-- Search quality reports (search/eval.ts on a fictional corpus), for the admin GUI's search panel.
CREATE TABLE search_evals (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  report TEXT NOT NULL
);
`,
  },
  {
    version: 23,
    name: 'digest-basis-metadata',
    sql: '',
    // A digest's basis now covers what its writer is told about the record (title, project, type,
    // review state), not only its text (work.ts recordFingerprint). Digests current for their text
    // are carried over as current, rather than all being written again, but only while the digest
    // itself is not stale (a stale one may predate a title or project change: it is rebuilt).
    run: (db) => {
      const rows = db
        .prepare(
          `SELECT d.record_id, r.title, r.body_sha256, r.review_state, r.project, r.type FROM digests d
           JOIN records r ON r.id = d.record_id JOIN records dg ON dg.id = d.digest_record_id
           WHERE d.basis = r.body_sha256 AND dg.stale = 0`,
        )
        .all() as { record_id: string; title: string; body_sha256: string; review_state: string; project: string | null; type: string }[];
      const set = db.prepare('UPDATE digests SET basis = ? WHERE record_id = ?');
      for (const r of rows) set.run(sha256hex(JSON.stringify([r.title, r.body_sha256, r.review_state, r.project, r.type])), r.record_id);
    },
  },
  {
    version: 24,
    name: 'google-connector',
    sql: `
-- The Google connection (Gmail and Drive, DEC-11): one Workspace account. The OAuth client and the
-- refresh token are sealed (google/seal.ts) under a key kept outside the database.
CREATE TABLE google_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT,
  client_sealed TEXT,
  account_email TEXT,
  token_sealed TEXT,
  scopes TEXT,
  connected_at TEXT,
  last_sync_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

-- Gmail labels (DEC-10: nothing is collected until a label is turned on; collected mail stays
-- private to the owner unless its label is shared with apps). tag is the record tag the label's
-- threads carry (gmail/<label>, google/gmail.ts labelTag), which the app read rule joins on.
CREATE TABLE gmail_labels (
  label_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tag TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'user',
  collect INTEGER NOT NULL DEFAULT 0 CHECK (collect IN (0, 1)),
  share_apps INTEGER NOT NULL DEFAULT 0 CHECK (share_apps IN (0, 1)),
  backfill_token TEXT,
  backfill_done INTEGER NOT NULL DEFAULT 0,
  threads INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX gmail_labels_tag ON gmail_labels(tag);

-- Each collected thread's Gmail historyId when stored: unchanged threads aren't fetched again.
CREATE TABLE gmail_threads (
  thread_id TEXT PRIMARY KEY,
  history_id TEXT NOT NULL,
  record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
);

-- Drive folders the owner chose (with everything under them), and each file's modified time when stored.
CREATE TABLE drive_folders (
  folder_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  project TEXT,
  collect INTEGER NOT NULL DEFAULT 1 CHECK (collect IN (0, 1)),
  files INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE drive_files (
  file_id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  modified_time TEXT NOT NULL,
  record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  skipped TEXT,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 25,
    name: 'ops-checks',
    sql: `
-- Operations checks (ops.ts): the daily integrity check and the monthly restore drill, with what
-- they found, for the app's alerts and the Operations screen.
CREATE TABLE ops_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('integrity', 'drill')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'ok', 'error')),
  detail TEXT
);
CREATE INDEX ops_checks_kind ON ops_checks(kind, id);
`,
  },
  {
    version: 26,
    name: 'source-project-gmail-membership',
    sql: `
-- The project a source last gave a record (as canonicalised), apart from the record's project:
-- a source's new project is applied only while the owner hasn't moved the record elsewhere.
ALTER TABLE records ADD COLUMN source_project TEXT;
UPDATE records SET source_project = project WHERE kind = 'source';

-- Which Gmail labels each collected thread has, by Gmail's own label ID: what sharing a label with
-- apps grants is decided on these, never on tag names (two labels can normalise to one tag).
CREATE TABLE gmail_thread_labels (
  thread_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  PRIMARY KEY (thread_id, label_id)
);
CREATE INDEX gmail_thread_labels_label ON gmail_thread_labels(label_id);
`,
  },
  {
    version: 27,
    name: 'google-account-identity-source-project-baseline',
    sql: `
-- Google's stable account ID for the signed-in account, and the account the Gmail and Drive
-- settings (labels, threads, folders) belong to: signing in as a different account starts them
-- afresh, with nothing collected or shared. gmail_history_id is the account's Gmail history
-- checkpoint (label and message changes since the last sync).
ALTER TABLE google_connection ADD COLUMN account_sub TEXT;
ALTER TABLE google_connection ADD COLUMN settings_sub TEXT;
ALTER TABLE google_connection ADD COLUMN gmail_history_id TEXT;

-- Whether source_project is what a source actually gave (1), or unknown (0): records that existed
-- before migration 26 had their current project copied there, which may have been the owner's
-- choice. An unknown baseline is learned from the next upload without moving the record.
ALTER TABLE records ADD COLUMN source_project_known INTEGER NOT NULL DEFAULT 1;
UPDATE records SET source_project_known = 0
  WHERE kind = 'source' AND created_at < COALESCE((SELECT applied_at FROM schema_migrations WHERE version = 26), '9999');
`,
  },
  {
    version: 28,
    name: 'owner-project-override',
    sql: `
-- The owner chose this record's project (an edit): sources never move it again. Records whose
-- project already differs from what their source last said count as chosen.
ALTER TABLE records ADD COLUMN project_owner_set INTEGER NOT NULL DEFAULT 0;
UPDATE records SET project_owner_set = 1
  WHERE kind = 'source' AND source_project_known = 1 AND COALESCE(project, '') <> COALESCE(source_project, '');
`,
  },
  {
    version: 29,
    name: 'google-generation-gmail-sweep',
    sql: `
-- Changes on every sign-in, disconnect and client change: a sign-in started, or a sync running,
-- under an older generation is never applied.
ALTER TABLE google_connection ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
-- A label being listed again from its newest page back after Gmail history couldn't say what
-- changed: continues to the end of the label, past the usual collection cap.
ALTER TABLE gmail_labels ADD COLUMN sweep INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 30,
    name: 'memory-citations',
    sql: '',
    // Memories saved by apps and bots cite records inline ([rec_…]); those citations become cites
    // edges, so a memory quoting a record is readable only where that record is (agents.ts
    // withLineage) and is blocked when it is deleted. An id that names no record (mistyped, or made up
    // by a model) is skipped: it can't say what the memory was built on.
    run: (db) => backfillCitations(db),
  },
  {
    version: 31,
    name: 'memory-citations-imports',
    sql: '',
    // Imported memories didn't get their cites edges until imports checked citations too (after
    // migration 30): the same backfill again (it only adds what is missing).
    run: (db) => backfillCitations(db),
  },
  {
    version: 32,
    name: 'citations-propagate',
    // A record citing another (a memory, an imported conversation) is built on it like one derived
    // from it: changing the cited record's text, title, review state, project or type makes it
    // stale, and staleness spreads along cites as along derived_from (stale = 0 stops cycles).
    sql: `
DROP TRIGGER records_body_changed;
CREATE TRIGGER records_body_changed AFTER UPDATE OF body_sha256 ON records WHEN old.body_sha256 IS NOT new.body_sha256 BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_title_changed;
CREATE TRIGGER records_title_changed AFTER UPDATE OF title ON records WHEN old.title IS NOT new.title BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_stale_propagate;
CREATE TRIGGER records_stale_propagate AFTER UPDATE OF stale ON records WHEN new.stale = 1 AND old.stale = 0 BEGIN
  UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_review_changed;
CREATE TRIGGER records_review_changed AFTER UPDATE OF review_state ON records WHEN old.review_state IS NOT new.review_state BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_meta_changed;
CREATE TRIGGER records_meta_changed AFTER UPDATE OF project, type ON records
WHEN old.project IS NOT new.project OR old.type IS NOT new.type BEGIN
  UPDATE records SET stale = 1 WHERE id IN (SELECT src_id FROM edges WHERE dst_id = new.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
`,
    // Items from sources (imported ChatGPT conversations, transcripts) cite records too: their
    // citations become cites edges (records.ts syncCitations does it for new and updated items).
    run: (db) => backfillCitations(db),
  },
  {
    version: 33,
    name: 'citations-pass-through-sources',
    // Staleness marks results (derived records), which are rebuilt; a source record that cites a
    // changed record (a memory, an imported conversation) is never rebuilt, so marking it would leave
    // it, and everything built on it, stale for good. Its cites_changed flag instead passes the
    // change on to what depends on it, then clears. Deletion works the same way (lineage_blocked as
    // before). Source records marked stale by migration 32's triggers are cleared.
    sql: `
ALTER TABLE records ADD COLUMN cites_changed INTEGER NOT NULL DEFAULT 0 CHECK (cites_changed IN (0, 1));
DROP TRIGGER records_body_changed;
CREATE TRIGGER records_body_changed AFTER UPDATE OF body_sha256 ON records WHEN old.body_sha256 IS NOT new.body_sha256 BEGIN
${dependentsChanged('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_title_changed;
CREATE TRIGGER records_title_changed AFTER UPDATE OF title ON records WHEN old.title IS NOT new.title BEGIN
${dependentsChanged('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_review_changed;
CREATE TRIGGER records_review_changed AFTER UPDATE OF review_state ON records WHEN old.review_state IS NOT new.review_state BEGIN
${dependentsChanged('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_meta_changed;
CREATE TRIGGER records_meta_changed AFTER UPDATE OF project, type ON records
WHEN old.project IS NOT new.project OR old.type IS NOT new.type BEGIN
${dependentsChanged('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_stale_propagate;
CREATE TRIGGER records_stale_propagate AFTER UPDATE OF stale ON records WHEN new.stale = 1 AND old.stale = 0 BEGIN
${dependentsChanged('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
CREATE TRIGGER records_cites_changed AFTER UPDATE OF cites_changed ON records WHEN new.cites_changed = 1 AND old.cites_changed = 0 BEGIN
${dependentsChanged('new.id')}
  -- Cleared once passed on (a cycle of citing records stops at the one still set).
  UPDATE records SET cites_changed = 0 WHERE id = new.id;
END;
DROP TRIGGER records_removed;
CREATE TRIGGER records_removed BEFORE DELETE ON records BEGIN
${dependentsChanged('old.id')}
  UPDATE records SET lineage_blocked = 1 WHERE lineage_blocked = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = old.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = old.id);
END;
DROP TRIGGER records_deleted;
CREATE TRIGGER records_deleted AFTER UPDATE OF lifecycle_state ON records
WHEN new.lifecycle_state IN ('deleted', 'deletion_pending') AND old.lifecycle_state NOT IN ('deleted', 'deletion_pending') BEGIN
${dependentsChanged('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
UPDATE records SET stale = 0 WHERE kind = 'source' AND stale = 1;
`,
    // Uploads made after migration 32 get their cites edges. (Marking what depends on records already
    // stale waits for migration 34: these triggers revisit converging paths.)
    run: (db) => backfillCitations(db),
  },
  {
    version: 34,
    name: 'citations-one-pass',
    // Migration 33 passed a change through citing source records one trigger call at a time,
    // clearing each flag on return: a record reached by several paths was visited again for each,
    // exponentially many times in a converging citation graph (and a long chain could reach the
    // trigger depth limit). Now one recursive query per change finds every source record reached
    // through citations (UNION: each once) and marks the derived records depending on them.
    sql: `
DROP TRIGGER records_cites_changed;
DROP TRIGGER records_body_changed;
CREATE TRIGGER records_body_changed AFTER UPDATE OF body_sha256 ON records WHEN old.body_sha256 IS NOT new.body_sha256 BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_title_changed;
CREATE TRIGGER records_title_changed AFTER UPDATE OF title ON records WHEN old.title IS NOT new.title BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_review_changed;
CREATE TRIGGER records_review_changed AFTER UPDATE OF review_state ON records WHEN old.review_state IS NOT new.review_state BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_meta_changed;
CREATE TRIGGER records_meta_changed AFTER UPDATE OF project, type ON records
WHEN old.project IS NOT new.project OR old.type IS NOT new.type BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_stale_propagate;
CREATE TRIGGER records_stale_propagate AFTER UPDATE OF stale ON records WHEN new.stale = 1 AND old.stale = 0 BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
DROP TRIGGER records_removed;
CREATE TRIGGER records_removed BEFORE DELETE ON records BEGIN
${dependentsReached('old.id')}
  UPDATE records SET lineage_blocked = 1 WHERE lineage_blocked = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = old.id AND rel IN ('derived_from', 'cites'));
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = old.id);
END;
DROP TRIGGER records_deleted;
CREATE TRIGGER records_deleted AFTER UPDATE OF lifecycle_state ON records
WHEN new.lifecycle_state IN ('deleted', 'deletion_pending') AND old.lifecycle_state NOT IN ('deleted', 'deletion_pending') BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
UPDATE records SET cites_changed = 0 WHERE cites_changed = 1;
`,
    // With these triggers in place: every result depending on a record already stale (through cites
    // too; before migration 32 staleness stopped at cites) is marked.
    run: (db) => void propagateStaleness(db),
  },
  {
    version: 35,
    name: 'gmail-content-current',
    sql: `
-- Whether a Gmail thread's stored record shows the version last seen (gmail.ts): 0 after an update
-- held behind an owner edit or seen while the thread wasn't collected. New label memberships (what
-- sharing follows) are granted only while it is 1.
ALTER TABLE gmail_threads ADD COLUMN content_current INTEGER NOT NULL DEFAULT 1 CHECK (content_current IN (0, 1));
`,
  },
  {
    version: 36,
    name: 'gmail-content-unverified',
    sql: `
-- Threads stored before migration 35 may hold an older version than the one last seen (an update
-- seen while not collected): unverified until fetched again. Their memberships are withdrawn and
-- each is queued for a re-check, which restores them with current content.
UPDATE gmail_threads SET content_current = 0, history_id = '' WHERE history_id <> 'deleted'
  AND thread_id IN (SELECT source_ref FROM records WHERE source = 'gmail' AND kind = 'source');
DELETE FROM gmail_thread_labels WHERE thread_id IN (SELECT thread_id FROM gmail_threads WHERE content_current = 0);
`,
  },
  {
    version: 37,
    name: 'citations-every-record',
    sql: '',
    // The owner's notes and edited records cite records too (records.ts syncCitations now runs for
    // them): what they cite bounds who may read them, like any other record's citations.
    run: (db) => backfillCitations(db),
  },
  {
    version: 38,
    name: 'commitments',
    sql: `
-- Commitments and decisions read from records (commitments.ts): each with a quote from its record,
-- linked to that record and to the result record it came in (read limits follow the result).
CREATE TABLE commitments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('commitment', 'decision')),
  text TEXT NOT NULL,
  who TEXT,
  due_date TEXT,
  why TEXT,
  quote TEXT NOT NULL,
  source_record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  result_record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  project TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
  owner_set INTEGER NOT NULL DEFAULT 0 CHECK (owner_set IN (0, 1)),
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX commitments_open ON commitments (status, due_date);
CREATE INDEX commitments_source ON commitments (source_record_id);
CREATE INDEX commitments_result ON commitments (result_record_id);
-- What each record was last read from (itself or its digest, by fingerprint) and the result.
CREATE TABLE commitment_runs (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  basis TEXT NOT NULL,
  result_record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 39,
    name: 'people',
    sql: `
-- People and organizations named in records (people.ts), their names and aliases (matched by a
-- loose key), and where each is mentioned (with a quote from the record, and the result it was
-- read in, so read limits follow the record and the result).
CREATE TABLE entities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'organization')),
  name TEXT NOT NULL,
  note TEXT,
  owner_set INTEGER NOT NULL DEFAULT 0 CHECK (owner_set IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE entity_aliases (
  kind TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  alias TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  PRIMARY KEY (kind, alias_key)
);
CREATE INDEX entity_aliases_entity ON entity_aliases (entity_id);
CREATE TABLE entity_mentions (
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  result_record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  role TEXT,
  organization TEXT,
  quote TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (entity_id, record_id)
);
CREATE INDEX entity_mentions_record ON entity_mentions (record_id);
`,
  },
  {
    version: 40,
    name: 'owner-citations',
    sql: `
-- Records an owner-edited commitment or a person's note cites bound who may read it (add only).
ALTER TABLE commitments ADD COLUMN cites TEXT NOT NULL DEFAULT '[]';
ALTER TABLE entities ADD COLUMN note_cites TEXT NOT NULL DEFAULT '[]';
`,
    // Before owner edits stored their citations (migration 37), a citation the owner added and later
    // removed (keeping the quote) left no edge: the owner's past revisions still show it.
    run: (db) => backfillRevisionCitations(db),
  },
  {
    version: 41,
    name: 'connection-read-limits',
    sql: `
-- Deny rules the owner sets on one of their own apps (ChatGPT, Codex): a server-enforced ceiling on
-- what that connection, and any ChatGPT dot naming itself through it, may read (agents.ts readFilter).
ALTER TABLE principals ADD COLUMN read_limits TEXT;
`,
  },
  {
    version: 42,
    name: 'watches',
    sql: `
-- Watched questions (watches.ts) and the records found for them since they were saved.
CREATE TABLE watches (
  id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  project TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  checked_at TEXT,
  seen_at TEXT
);
CREATE TABLE watch_hits (
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  found_at TEXT NOT NULL,
  PRIMARY KEY (watch_id, record_id)
);
CREATE INDEX watch_hits_found ON watch_hits (watch_id, found_at);
`,
  },
  {
    version: 43,
    name: 'duplicate-dismissals',
    sql: `
-- Pairs the owner said are not duplicates (duplicates.ts), so they aren't suggested again.
CREATE TABLE duplicate_dismissals (
  a_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  b_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (a_id, b_id)
);
`,
  },
  {
    version: 44,
    name: 'watch-versions-owner-cites',
    sql: `
-- The text version a watch hit was found at (watches.ts): a changed record counts as new again.
ALTER TABLE watch_hits ADD COLUMN version TEXT;
`,
    // Commitments and people notes edited before their citations were stored (migration 40): what
    // their text cites now becomes their dependencies (only adds; removed citations can't be known).
    run: (db) => {
      const cite = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const cited = (text: string, prev: string | null) =>
        JSON.stringify([...new Set([...(JSON.parse(prev || '[]') as string[]), ...[...text.matchAll(cite)].map((m) => m[1]!).filter((id) => exists.get(id))])]);
      for (const c of db.prepare("SELECT id, text, cites FROM commitments WHERE instr(text, '[rec_') > 0").all() as { id: string; text: string; cites: string }[]) {
        db.prepare('UPDATE commitments SET cites = ? WHERE id = ?').run(cited(c.text, c.cites), c.id);
      }
      for (const e of db.prepare("SELECT id, note, note_cites FROM entities WHERE instr(note, '[rec_') > 0").all() as { id: string; note: string; note_cites: string }[]) {
        db.prepare('UPDATE entities SET note_cites = ? WHERE id = ?').run(cited(e.note, e.note_cites), e.id);
      }
    },
  },
  {
    version: 45,
    name: 'audit-access-indexes',
    sql: `
-- The access report (access.ts): each connection's calls by time, and who read a record.
CREATE INDEX audit_actor_at ON audit_log (actor, at);
CREATE INDEX audit_reads ON audit_log (target) WHERE action = 'memory.fetch';
`,
  },
  {
    version: 46,
    name: 'retention',
    sql: `
-- Retention rules (retention.ts), what they did, and records the owner restored (exempt from rules).
CREATE TABLE retention_rules (
  id TEXT PRIMARY KEY,
  field TEXT NOT NULL CHECK (field IN ('tag', 'source', 'type', 'project')),
  value TEXT NOT NULL,
  days INTEGER NOT NULL CHECK (days BETWEEN 1 AND 3650),
  action TEXT NOT NULL CHECK (action IN ('archive', 'retire')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE TABLE retention_actions (
  rule_id TEXT NOT NULL REFERENCES retention_rules(id),
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  at TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX retention_actions_record ON retention_actions (record_id);
CREATE TABLE retention_exempt (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 47,
    name: 'owner-only',
    sql: `
-- Briefings and watch answers repeat the owner's watched questions: owner-only (records.ts markOwnerOnly).
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT id, 'owner-only', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records WHERE kind = 'derived' AND type IN ('briefing', 'weekly-review');
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT w.result_record_id, 'owner-only', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM work_items w JOIN records r ON r.id = w.result_record_id
  WHERE w.task = 'answer' AND json_extract(w.params, '$.watch_id') IS NOT NULL;
-- The duplicate finder groups active records by their text (duplicates.ts).
CREATE INDEX records_active_sha ON records (body_sha256, kind) WHERE lifecycle_state = 'active';
`,
  },
  {
    version: 48,
    name: 'google-calendar',
    sql: `
-- Google Calendar (google/calendar.ts): the calendars the owner collects, and each event's record.
CREATE TABLE calendars (
  calendar_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  project TEXT,
  collect INTEGER NOT NULL DEFAULT 1 CHECK (collect IN (0, 1)),
  bots INTEGER NOT NULL DEFAULT 0 CHECK (bots IN (0, 1)),
  events INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT,
  full_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE calendar_events (
  event_key TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL,
  record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  start_at TEXT,
  end_at TEXT,
  all_day INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX calendar_events_start ON calendar_events (start_at);
CREATE INDEX calendar_events_calendar ON calendar_events (calendar_id);
`,
  },
  {
    version: 49,
    name: 'briefing-deps-calendar-cursor',
    sql: `
-- Briefing work queued before briefings carried their commitments' records (params.deps) is withdrawn;
-- the schedule queues it afresh. Briefings already written cite the records their commitments came
-- from (params.commitments[].record_id), so their lineage holds like newer ones'.
UPDATE work_items SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task = 'briefing' AND status = 'pending' AND json_extract(params, '$.deps') IS NULL;
INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at)
  SELECT 'edg_' || lower(hex(randomblob(13))), w.result_record_id, json_extract(c.value, '$.record_id'), 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.commitments') c
  WHERE w.task = 'briefing' AND w.status = 'done' AND w.result_record_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id)
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = json_extract(c.value, '$.record_id'));
-- Where an interrupted calendar look resumes (google/calendar.ts).
ALTER TABLE calendars ADD COLUMN cursor TEXT;
`,
  },
  {
    version: 50,
    name: 'mention-names-calendar-reconcile',
    sql: `
-- The name each mention used (people.ts visibleNames: apps and bots see only names from mentions they may read).
ALTER TABLE entity_mentions ADD COLUMN name TEXT;
-- Calendar: when a full look last saw each event (events it didn't see are fetched by ID), and the
-- calendar's time zone (all-day events end at its midnight).
ALTER TABLE calendar_events ADD COLUMN seen TEXT;
ALTER TABLE calendars ADD COLUMN time_zone TEXT;
-- Briefings written before they carried every dependency: they also cite each listed commitment's
-- reading and the records the commitment cites (cites are add-only, so today's list holds the past ones).
INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at)
  SELECT 'edg_' || lower(hex(randomblob(13))), w.result_record_id, m.result_record_id, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.commitments') c JOIN commitments m ON m.source_record_id = json_extract(c.value, '$.record_id')
  WHERE w.task = 'briefing' AND w.status = 'done' AND m.result_record_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id) AND EXISTS (SELECT 1 FROM records r WHERE r.id = m.result_record_id);
INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at)
  SELECT 'edg_' || lower(hex(randomblob(13))), w.result_record_id, x.value, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.commitments') c JOIN commitments m ON m.source_record_id = json_extract(c.value, '$.record_id') JOIN json_each(m.cites) x
  WHERE w.task = 'briefing' AND w.status = 'done'
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id) AND EXISTS (SELECT 1 FROM records r WHERE r.id = x.value);
-- A legacy briefing whose commitment no longer exists can't have its dependencies rebuilt: retired
-- (out of reach of every app and bot; the owner still sees it).
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT w.result_record_id, 'retired', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.commitments') c
  WHERE w.task = 'briefing' AND w.status = 'done' AND json_extract(w.params, '$.deps') IS NULL
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id)
    AND NOT EXISTS (SELECT 1 FROM commitments m WHERE m.source_record_id = json_extract(c.value, '$.record_id') AND m.text = json_extract(c.value, '$.text'));
`,
  },
  {
    version: 51,
    name: 'briefing-watch-deps',
    sql: `
-- Briefings now depend on the watch hits they count (briefings.ts). Queued ones are withdrawn (the
-- schedule queues them afresh); written ones cite every hit of the watches they mention.
UPDATE work_items SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE task = 'briefing' AND status = 'pending';
INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at)
  SELECT 'edg_' || lower(hex(randomblob(13))), w.result_record_id, h.record_id, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.watches') x JOIN watches wt ON wt.question = json_extract(x.value, '$.question') JOIN watch_hits h ON h.watch_id = wt.id
  WHERE w.task = 'briefing' AND w.status = 'done' AND json_extract(x.value, '$.found') > 0
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id) AND EXISTS (SELECT 1 FROM records r WHERE r.id = h.record_id);
`,
  },
  {
    version: 52,
    name: 'note-names-gmail-current',
    sql: `
-- Names a person's note may refer to them by (people.ts keepNoteNames: add-only), from today's.
ALTER TABLE entities ADD COLUMN note_names TEXT NOT NULL DEFAULT '[]';
UPDATE entities SET note_names = (SELECT json_group_array(alias) FROM entity_aliases a WHERE a.entity_id = entities.id) WHERE note IS NOT NULL;
-- A Gmail thread seen while not collected has no record and so nothing current: fetched once collected.
UPDATE gmail_threads SET content_current = 0
  WHERE history_id <> 'deleted' AND NOT EXISTS (SELECT 1 FROM records r WHERE r.source = 'gmail' AND r.source_ref = gmail_threads.thread_id AND r.kind = 'source');
-- Briefings written before they depended on their watch hits, counting hits of a watch since removed:
-- those hits can't be known, so the briefing is retired (out of reach of every app and bot).
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT w.result_record_id, 'retired', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.watches') x
  WHERE w.task = 'briefing' AND w.status = 'done' AND json_extract(x.value, '$.found') > 0
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id)
    AND NOT EXISTS (SELECT 1 FROM watches wt WHERE wt.question = json_extract(x.value, '$.question'));
`,
  },
  {
    version: 53,
    name: 'briefing-snapshots-title-citations',
    sql: `
-- Briefings now keep which watches and hits their counts came from (params.watch_snapshot). One written
-- without it that counted any hits can't prove where they came from (a watch removed and asked again
-- has other hits), so it is retired: out of reach of every app and bot; the owner still sees it.
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT w.result_record_id, 'retired', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM work_items w JOIN json_each(w.params, '$.watches') x
  WHERE w.task = 'briefing' AND w.status = 'done' AND json_extract(x.value, '$.found') > 0
    AND json_extract(w.params, '$.watch_snapshot') IS NULL
    AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id);
-- Queued ones without it are withdrawn (queued afresh with it).
UPDATE work_items SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task = 'briefing' AND status = 'pending' AND json_extract(params, '$.watch_snapshot') IS NULL;
`,
    // Results whose title cited a record (accepted before titles were checked) depend on it too.
    run: (db) => backfillCitations(db),
  },
  {
    version: 54,
    name: 'structured-citations',
    sql: '',
    // Commitments and people mentions accepted before their fields' citations were checked: a
    // commitment keeps whatever it cites as a dependency (commitments.cites, add-only); a mention's
    // role, organization or name citing another record than the one it came from is dropped.
    run: (db) => {
      const cite = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const rows = db.prepare("SELECT id, text, who, why, quote, cites FROM commitments WHERE instr(text || ' ' || COALESCE(who, '') || ' ' || COALESCE(why, '') || ' ' || quote, '[rec_') > 0").all() as { id: string; text: string; who: string | null; why: string | null; quote: string; cites: string }[];
      for (const r of rows) {
        const ids = [...`${r.text}\n${r.who ?? ''}\n${r.why ?? ''}\n${r.quote}`.matchAll(cite)].map((m) => m[1]!).filter((id) => exists.get(id));
        const next = [...new Set([...(JSON.parse(r.cites || '[]') as string[]), ...ids])];
        db.prepare('UPDATE commitments SET cites = ? WHERE id = ?').run(JSON.stringify(next), r.id);
      }
      const mentions = db.prepare("SELECT rowid AS k, record_id, role, organization, name FROM entity_mentions WHERE instr(COALESCE(role, '') || ' ' || COALESCE(organization, '') || ' ' || COALESCE(name, ''), '[rec_') > 0").all() as { k: number; record_id: string; role: string | null; organization: string | null; name: string | null }[];
      const outside = (v: string | null, own: string) => !!v && [...v.matchAll(cite)].some((m) => m[1] !== own);
      for (const m of mentions) {
        db.prepare('UPDATE entity_mentions SET role = ?, organization = ?, name = ? WHERE rowid = ?').run(
          outside(m.role, m.record_id) ? null : m.role,
          outside(m.organization, m.record_id) ? null : m.organization,
          outside(m.name, m.record_id) ? null : m.name,
          m.k,
        );
      }
    },
  },
  {
    version: 55,
    name: 'source-revision-citations',
    sql: '',
    // Before citations were add-only, rewriting a source without one removed its edge while what was
    // written from the earlier text (a summary) still held it. Every revision's citations come back as
    // edges; where an earlier revision cited a record that no longer exists and the current text
    // doesn't, what was derived from that source is blocked (its basis can't be checked any more).
    run: (db) => {
      backfillRevisionCitations(db, { allOrigins: true });
      // Owner edits of a commitment's "who" made after migration 54: its citations bound the item too.
      for (const r of db.prepare("SELECT id, text, who, why, quote, cites FROM commitments WHERE instr(COALESCE(who, ''), '[rec_') > 0").all() as { id: string; text: string; who: string; why: string | null; quote: string; cites: string }[]) {
        const ids = [...`${r.text}\n${r.who}\n${r.why ?? ''}\n${r.quote}`.matchAll(new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g'))].map((m) => m[1]!).filter((id) => db.prepare('SELECT 1 FROM records WHERE id = ?').get(id));
        db.prepare('UPDATE commitments SET cites = ? WHERE id = ?').run(JSON.stringify([...new Set([...(JSON.parse(r.cites || '[]') as string[]), ...ids])]), r.id);
      }
      const cite = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const current = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
      const block = db.prepare(
        "UPDATE records SET lineage_blocked = 1 WHERE kind = 'derived' AND lineage_blocked = 0 AND id IN (SELECT src_id FROM edges WHERE dst_id = ? AND rel IN ('derived_from', 'cites'))",
      );
      const page = db.prepare("SELECT id, record_id, title, body_md FROM revisions WHERE id > ? AND (instr(body_md, '[rec_') > 0 OR instr(title, '[rec_') > 0) ORDER BY id LIMIT 20");
      for (let after = ''; ; ) {
        const rows = page.all(after) as { id: string; record_id: string; title: string; body_md: string }[];
        if (!rows.length) break;
        for (const r of rows) {
          const now = current.get(r.record_id) as { title: string; body_md: string } | undefined;
          if (!now) continue;
          const text = `${now.title}\n${now.body_md}`;
          const dropped = [...`${r.title}\n${r.body_md}`.matchAll(cite)].map((m) => m[1]!).filter((id) => id !== r.record_id && !exists.get(id) && !text.includes(`[${id}]`));
          if (dropped.length) block.run(r.record_id);
        }
        after = rows.at(-1)!.id;
      }
    },
  },
  {
    version: 56,
    name: 'lost-citation-lineage',
    sql: '',
    // Migration 55 blocked only derived records built directly on a source that lost a citation of a
    // record since removed. Everything built on such a source, through any chain of records (a source
    // citing it, a summary of that), is blocked.
    run: (db) => {
      const cite = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const current = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
      const block = db.prepare(
        `UPDATE records SET lineage_blocked = 1 WHERE lineage_blocked = 0 AND id IN (
           WITH RECURSIVE dep(id) AS (
             SELECT src_id FROM edges WHERE dst_id = ? AND rel IN ('derived_from', 'cites')
             UNION SELECT e.src_id FROM edges e JOIN dep d ON e.dst_id = d.id WHERE e.rel IN ('derived_from', 'cites')
           ) SELECT id FROM dep)`,
      );
      const page = db.prepare("SELECT id, record_id, title, body_md FROM revisions WHERE id > ? AND (instr(body_md, '[rec_') > 0 OR instr(title, '[rec_') > 0) ORDER BY id LIMIT 20");
      const done = new Set<string>();
      for (let after = ''; ; ) {
        const rows = page.all(after) as { id: string; record_id: string; title: string; body_md: string }[];
        if (!rows.length) break;
        for (const r of rows) {
          if (done.has(r.record_id)) continue;
          const now = current.get(r.record_id) as { title: string; body_md: string } | undefined;
          if (!now) continue;
          const text = `${now.title}\n${now.body_md}`;
          const dropped = [...`${r.title}\n${r.body_md}`.matchAll(cite)].some((m) => m[1] !== r.record_id && !exists.get(m[1]!) && !text.includes(`[${m[1]}]`));
          if (!dropped) continue;
          done.add(r.record_id);
          block.run(r.record_id);
        }
        after = rows.at(-1)!.id;
      }
    },
  },
  {
    version: 57,
    name: 'mention-names',
    sql: `
-- Every name a record uses for an entity, with its quote (people.ts): a record naming one person two
-- ways, or two entities merged that a record both names, keeps all of them.
CREATE TABLE entity_mention_names (
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  quote TEXT NOT NULL,
  PRIMARY KEY (entity_id, record_id, name)
);
CREATE INDEX entity_mention_names_record ON entity_mention_names (record_id);
INSERT OR IGNORE INTO entity_mention_names (entity_id, record_id, name, quote) SELECT entity_id, record_id, name, quote FROM entity_mentions WHERE name IS NOT NULL;
`,
  },
  {
    version: 58,
    name: 'legacy-mention-names',
    sql: '',
    // Mentions without a stored name (before migration 50): the names their quote shows, recorded.
    run: (db) => {
      const aliasesOf = db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?');
      const add = db.prepare('INSERT OR IGNORE INTO entity_mention_names (entity_id, record_id, name, quote) VALUES (?, ?, ?, ?)');
      for (const m of db.prepare('SELECT entity_id, record_id, quote FROM entity_mentions WHERE name IS NULL').all() as { entity_id: string; record_id: string; quote: string }[]) {
        // As the quote spells it (QC220-1; migration 137 repairs those recorded before).
        for (const { alias } of aliasesOf.all(m.entity_id) as { alias: string }[]) {
          const s = spelledIn(m.quote, nameKey(alias));
          if (s) add.run(m.entity_id, m.record_id, s, m.quote);
        }
      }
    },
  },
  {
    version: 59,
    name: 'bare-record-ids',
    sql: '',
    // Records that name another by its bare id (a TensorBank fetch result in a collected transcript:
    // "id": "rec_…") depend on it, as on a [rec_…] citation; and their earlier versions too (add-only).
    run: (db) => {
      const any = new RegExp(`\\b(rec_${ID_PATTERN})\\b`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const edge = db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
      for (const [table, idCol] of [['records', 'id'], ['revisions', 'record_id']] as const) {
        const page = db.prepare(`SELECT rowid AS k, ${idCol} AS rid, title, body_md FROM ${table} WHERE rowid > ? AND (instr(body_md, 'rec_') > 0 OR instr(title, 'rec_') > 0) ORDER BY rowid LIMIT 20`);
        for (let after = 0; ; ) {
          const rows = page.all(after) as { k: number; rid: string; title: string; body_md: string }[];
          if (!rows.length) break;
          for (const r of rows) {
            for (const id of new Set([...`${r.title}\n${r.body_md}`.matchAll(any)].map((m) => m[1]!))) if (id !== r.rid && exists.get(id)) edge.run(newId('edg'), r.rid, id);
          }
          after = rows.at(-1)!.k;
        }
      }
    },
  },
  {
    version: 60,
    name: 'original-citation-scans',
    sql: `
-- Which stored originals have been read for the records they name (maintenance.ts citeFromOriginals).
CREATE TABLE original_citation_scans (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  PRIMARY KEY (record_id, sha256)
);
`,
    // Saves and imports made since migration 59 that name a record by its bare id depend on it too.
    run: (db) => MIGRATIONS.find((m) => m.version === 59)!.run!(db),
  },
  {
    version: 61,
    name: 'source-rules',
    sql: `
-- Rules per source of records (sources.ts; the Sources screen).
CREATE TABLE source_rules (
  source TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'collect' CHECK (mode IN ('collect', 'paused', 'off')),
  interval_minutes INTEGER,
  include TEXT NOT NULL DEFAULT '[]',
  exclude TEXT NOT NULL DEFAULT '[]',
  default_project TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  privacy TEXT NOT NULL DEFAULT 'normal' CHECK (privacy IN ('normal', 'sensitive', 'owner-only')),
  review TEXT NOT NULL DEFAULT 'unreviewed' CHECK (review IN ('unreviewed', 'confirmed')),
  min_chars INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  updated_at TEXT
);
`,
  },
  {
    version: 62,
    name: 'drive-subfolders',
    sql: `
-- Which subfolders of a chosen Drive folder are collected (google/drive.ts): all, only those chosen, or all but those.
ALTER TABLE drive_folders ADD COLUMN subfolder_mode TEXT NOT NULL DEFAULT 'all' CHECK (subfolder_mode IN ('all', 'only', 'except'));
ALTER TABLE drive_folders ADD COLUMN subfolders TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    version: 63,
    name: 'bare-ids-in-notes-and-commitments',
    sql: '',
    // People's notes and commitments that name a record by its bare id depend on it (add-only), as their
    // [rec_…] citations do.
    run: (db) => {
      const any = new RegExp(`\\b(rec_${ID_PATTERN})\\b`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const ids = (text: string) => [...new Set([...text.matchAll(any)].map((m) => m[1]!))].filter((id) => exists.get(id));
      const merge = (cur: string | null, add: string[]) => JSON.stringify([...new Set([...(JSON.parse(cur || '[]') as string[]), ...add])]);
      for (const e of db.prepare("SELECT id, note, note_cites FROM entities WHERE instr(COALESCE(note, ''), 'rec_') > 0").all() as { id: string; note: string; note_cites: string }[]) {
        db.prepare('UPDATE entities SET note_cites = ? WHERE id = ?').run(merge(e.note_cites, ids(e.note)), e.id);
      }
      for (const m of db
        .prepare("SELECT id, text, who, why, quote, cites FROM commitments WHERE instr(text || ' ' || COALESCE(who, '') || ' ' || COALESCE(why, '') || ' ' || quote, 'rec_') > 0")
        .all() as { id: string; text: string; who: string | null; why: string | null; quote: string; cites: string }[]) {
        db.prepare('UPDATE commitments SET cites = ? WHERE id = ?').run(merge(m.cites, ids(`${m.text}\n${m.who ?? ''}\n${m.why ?? ''}\n${m.quote}`)), m.id);
      }
    },
  },
  {
    version: 64,
    name: 'work-routing',
    sql: `
-- Which worker does each kind of AI work, in what order, with what fallback delay (routing.ts).
CREATE TABLE work_routing (
  task TEXT PRIMARY KEY,
  workers TEXT NOT NULL DEFAULT '[]',
  fallback_minutes INTEGER NOT NULL DEFAULT 60,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 65,
    name: 'openrouter',
    sql: `
-- The OpenRouter worker (openrouter.ts): TensorBank doing AI work itself through OpenRouter, as its own
-- connection. The API key is sealed (google/seal.ts); spend is capped per calendar month (UTC).
CREATE TABLE openrouter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_sealed TEXT,
  principal_id TEXT REFERENCES principals(id),
  enabled INTEGER NOT NULL DEFAULT 0,
  monthly_cap_usd REAL NOT NULL DEFAULT 5,
  default_model TEXT NOT NULL DEFAULT '',
  task_models TEXT NOT NULL DEFAULT '{}',
  no_data_retention INTEGER NOT NULL DEFAULT 1,
  every_minutes INTEGER NOT NULL DEFAULT 15,
  last_run_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
-- Every call: reserved at its worst-case cost before it is made, settled at the cost OpenRouter reports.
CREATE TABLE openrouter_calls (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  month TEXT NOT NULL,
  task TEXT NOT NULL,
  work_id TEXT,
  model TEXT NOT NULL,
  reserved_usd REAL NOT NULL,
  cost_usd REAL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  outcome TEXT NOT NULL DEFAULT 'reserved' CHECK (outcome IN ('reserved', 'accepted', 'rejected', 'error')),
  error TEXT
);
CREATE INDEX openrouter_calls_month ON openrouter_calls(month);
`,
  },
  {
    version: 66,
    name: 'work-triggers',
    sql: `
-- Webhooks that wake a worker when work waits for it (triggers.ts): a T3 Code scheduled task, or any
-- service that starts an agent on a request. The URL and the signing secret are sealed (google/seal.ts).
CREATE TABLE work_triggers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url_sealed TEXT NOT NULL,
  url_host TEXT NOT NULL,
  secret_sealed TEXT,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  cooldown_minutes INTEGER NOT NULL DEFAULT 30,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_fired_at TEXT,
  last_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 67,
    name: 'github',
    sql: `
-- The GitHub source (github.ts): issues and pull requests, with their comments, from repositories the
-- owner chooses. The token is sealed (google/seal.ts).
CREATE TABLE github_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_sealed TEXT,
  login TEXT,
  last_sync_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE github_repos (
  repo TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  issues INTEGER NOT NULL DEFAULT 1,
  pulls INTEGER NOT NULL DEFAULT 1,
  project TEXT,
  cursor TEXT,
  items INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT,
  last_error TEXT,
  added_at TEXT NOT NULL
);
`,
  },
  {
    version: 68,
    name: 'lineage-incomplete',
    sql: '',
    // A collected session or imported conversation whose reference list overflowed was sent owner-only,
    // which kept it from bots but not from the owner's apps. It is lineage-incomplete instead (no app or
    // bot reads it, agents.ts); migration 69 records why, and only a later observation with its own original lifts it.
    run: (db) => {
      const now = new Date().toISOString();
      const ids = (
        db
          .prepare("SELECT t.record_id AS id FROM record_tags t JOIN records r ON r.id = t.record_id WHERE t.tag = 'owner-only' AND t.origin = 'source' AND r.source IN ('claude-code', 'codex', 'chatgpt-export')")
          .all() as { id: string }[]
      ).map((r) => r.id);
      for (const id of ids) {
        db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'owner-only' AND origin = 'source'").run(id);
        db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)").run(id, now);
      }
    },
  },
  {
    version: 69,
    name: 'lineage-pending',
    sql: `
-- Why a record is lineage-incomplete (records.ts markLineageIncomplete): an observation whose reference list
-- overflowed (cleared only by a later current observation with its own original), or an original that
-- couldn't be read (cleared once it is read). The restriction lifts when no reason stands.
CREATE TABLE lineage_pending (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('overflow', 'unread')),
  sha256 TEXT NOT NULL DEFAULT '',
  since TEXT NOT NULL,
  PRIMARY KEY (record_id, reason, sha256)
);
-- Records already restricted keep their restriction, as overflow (the strictest reason).
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT record_id, 'overflow', '', created_at FROM record_tags WHERE tag = 'lineage-incomplete';
UPDATE record_tags SET origin = 'rule' WHERE tag = 'lineage-incomplete';
`,
  },
  {
    version: 70,
    name: 'github-generation',
    sql: `
-- Bumped whenever a repository is to be read from the start again (github.ts resetRepos): a run begun under
-- the old settings stops instead of writing its older checkpoint over the reset.
ALTER TABLE github_repos ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 71,
    name: 'lineage-repair',
    sql: `
-- A third reason a record is lineage-incomplete (records.ts): 'legacy', a record whose current text came without
-- an original from before references were read after JSON escapes and from whole tool inputs. Cleared by the next
-- complete observation (the collector re-renders every session once).
CREATE TABLE lineage_pending_v2 (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('overflow', 'unread', 'legacy')),
  sha256 TEXT NOT NULL DEFAULT '',
  since TEXT NOT NULL,
  PRIMARY KEY (record_id, reason, sha256)
);
INSERT INTO lineage_pending_v2 SELECT * FROM lineage_pending;
DROP TABLE lineage_pending;
ALTER TABLE lineage_pending_v2 RENAME TO lineage_pending;
-- Rules skipped GitHub items by version (github.ts), so a long run of them can't hold the checkpoint back.
CREATE TABLE github_skipped (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);
`,
    run: (db) => {
      const now = new Date().toISOString();
      // Every original is read again with the corrected matcher (ids after JSON escapes); the scan at startup does it.
      db.prepare('DELETE FROM original_citation_scans').run();
      // Collected and imported conversations whose current text came without an original: restricted until a
      // complete observation arrives (their dependencies can't be established from what is stored).
      for (const r of db
        .prepare(
          "SELECT r.id FROM records r LEFT JOIN revisions v ON v.id = r.current_revision_id WHERE r.kind = 'source' AND r.source IN ('claude-code', 'codex', 'chatgpt-export', 'claude-export') AND v.original_sha256 IS NULL",
        )
        .all() as { id: string }[]) {
        db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'legacy', '', ?)").run(r.id, now);
        db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)").run(r.id, now);
      }
      // Bodies naming a record right after a JSON escape depend on it (add-only).
      const any = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrtbf])|(?<=\\\\u[0-9a-fA-F]{4}))(rec_${ID_PATTERN})(?![A-Za-z0-9_])`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const has = db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'");
      const edge = db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', ?)");
      const body = db.prepare('SELECT body_md FROM records WHERE id = ?');
      for (const { id: rid } of db.prepare("SELECT id FROM records WHERE instr(body_md, 'rec_') > 0 AND instr(body_md, char(92)) > 0").all() as { id: string }[]) {
        const r = { id: rid, body_md: (body.get(rid) as { body_md: string }).body_md };
        for (const m of r.body_md.matchAll(any)) {
          const id = m[1]!;
          if (id !== r.id && exists.get(id) && !has.get(r.id, id)) edge.run(newId('edg'), r.id, id, now);
        }
      }
    },
  },
  {
    version: 72,
    name: 'lineage-repair-source-revisions',
    sql: `
-- Skipped-version rows of repositories no longer collected (github.ts removeRepo now deletes them).
DELETE FROM github_skipped WHERE repo NOT IN (SELECT repo FROM github_repos);
`,
    // Migration 71 trusted the current revision's original, which an owner edit copies from an earlier version.
    // Coverage is judged by the latest source revision instead: one that came without its own original leaves the
    // record restricted ('legacy') until a complete observation arrives.
    run: (db) => {
      const now = new Date().toISOString();
      for (const r of db
        .prepare(
          `SELECT r.id FROM records r
            WHERE r.kind = 'source' AND r.source IN ('claude-code', 'codex', 'chatgpt-export', 'claude-export')
              AND (SELECT v.original_sha256 FROM revisions v WHERE v.record_id = r.id AND v.origin_kind = 'source' ORDER BY v.seq DESC LIMIT 1) IS NULL`,
        )
        .all() as { id: string }[]) {
        db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'legacy', '', ?)").run(r.id, now);
        db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)").run(r.id, now);
      }
    },
  },
  {
    version: 73,
    name: 'github-incarnation',
    sql: `
-- Which insertion of a repository a GitHub run is reading (github.ts): stopped and collected again, it is another.
ALTER TABLE github_repos ADD COLUMN incarnation TEXT NOT NULL DEFAULT '';
UPDATE github_repos SET incarnation = 'ghr_' || lower(hex(randomblob(13)));
`,
    // Collector render 6 lists references the kept text shows only run into a word; conversations whose latest
    // source revision came without an original are restricted again until it re-sends them.
    run: (db) => {
      const now = new Date().toISOString();
      for (const r of db
        .prepare(
          `SELECT r.id FROM records r
            WHERE r.kind = 'source' AND r.source IN ('claude-code', 'codex')
              AND (SELECT v.original_sha256 FROM revisions v WHERE v.record_id = r.id AND v.origin_kind = 'source' ORDER BY v.seq DESC LIMIT 1) IS NULL`,
        )
        .all() as { id: string }[]) {
        db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'legacy', '', ?)").run(r.id, now);
        db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)").run(r.id, now);
      }
    },
  },
  {
    version: 74,
    name: 'github-scan-and-trigger-hosts',
    sql: `
-- A GitHub scan in progress (github.ts: newest change first; the checkpoint moves when a scan completes).
ALTER TABLE github_repos ADD COLUMN scan_page INTEGER NOT NULL DEFAULT 0;
ALTER TABLE github_repos ADD COLUMN scan_since TEXT;
ALTER TABLE github_repos ADD COLUMN scan_top TEXT;
-- A webhook's host can be its credential: no longer kept apart from the sealed URL, nor in the audit log.
UPDATE work_triggers SET url_host = '';
UPDATE audit_log SET detail = json_remove(detail, '$.host') WHERE action = 'trigger.create' AND json_valid(detail);
`,
  },
  {
    version: 75,
    name: 'github-confirmed-scans',
    sql: `
-- A completed GitHub scan is confirmed by reading its window again until a pass finds nothing new (github.ts), so an
-- issue that shifted between pages (deleted or transferred ones ahead of it) is still read before the checkpoint moves.
ALTER TABLE github_repos ADD COLUMN scan_confirm INTEGER NOT NULL DEFAULT 0;
ALTER TABLE github_repos ADD COLUMN scan_new INTEGER NOT NULL DEFAULT 0;
-- When a rule-skipped version was seen: a version is settled only if seen a while after it changed.
ALTER TABLE github_skipped ADD COLUMN seen_at TEXT NOT NULL DEFAULT '';
-- Checkpoints written by the earlier scanners may already have passed an issue: every repository is read again
-- (stored issues come back unchanged).
UPDATE github_repos SET cursor = NULL, scan_page = 0, scan_since = NULL, scan_top = NULL, generation = generation + 1;
DELETE FROM github_skipped;
`,
  },
  {
    version: 76,
    name: 'credential-generations',
    sql: `
-- Bumped on every token or key saved or removed: a save checked against an older value is dropped (github.ts saveToken,
-- openrouter.ts saveKey), so a slow check can't bring back a removed credential.
ALTER TABLE github_connection ADD COLUMN token_gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE openrouter ADD COLUMN key_gen INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 77,
    name: 'unresolved-references',
    sql: `
-- A fourth reason a record is lineage-incomplete (records.ts citeIds): 'unresolved', it names a record id that doesn't
-- exist (sha256 holds the id). Rebuilt to widen the reason check.
CREATE TABLE lineage_pending_v3 (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('overflow', 'unread', 'legacy', 'unresolved')),
  sha256 TEXT NOT NULL DEFAULT '',
  since TEXT NOT NULL,
  PRIMARY KEY (record_id, reason, sha256)
);
INSERT INTO lineage_pending_v3 SELECT * FROM lineage_pending;
DROP TABLE lineage_pending;
ALTER TABLE lineage_pending_v3 RENAME TO lineage_pending;
-- GitHub versions stored before their observation time was the listing's (QC95-1) may be falsely settled: each is read
-- again once (observed_at no later than its own time), and every repository is scanned afresh.
UPDATE records SET observed_at = COALESCE(source_modified_at, observed_at) WHERE source = 'github' AND kind = 'source';
UPDATE github_repos SET cursor = NULL, scan_page = 0, scan_since = NULL, scan_top = NULL, scan_confirm = 0, scan_new = 0, generation = generation + 1;
DELETE FROM github_skipped;
`,
    run: (db) => {
      const now = new Date().toISOString();
      // Source records already stored that name a record id that doesn't exist; originals are read again at startup
      // (citeFromOriginals), which marks those too.
      db.prepare('DELETE FROM original_citation_scans').run();
      const any = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrtbf])|(?<=\\\\u[0-9a-fA-F]{4}))(rec_${ID_PATTERN})(?![A-Za-z0-9_])`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const text = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
      for (const { id } of db.prepare("SELECT id FROM records WHERE kind = 'source' AND source <> 'manual' AND (instr(body_md, 'rec_') > 0 OR instr(title, 'rec_') > 0)").all() as { id: string }[]) {
        const r = text.get(id) as { title: string; body_md: string };
        const missing = new Set([...`${r.title}\n${r.body_md}`.matchAll(any)].map((m) => m[1]!).filter((x) => x !== id && !exists.get(x)));
        for (const ref of missing) db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, ?)").run(id, ref, now);
        if (missing.size) db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)").run(id, now);
      }
    },
  },
  {
    version: 78,
    name: 'references-in-revisions',
    sql: `
-- A memory import is ChatGPT's to do (work.ts mayDoTask): routes naming other connections for it are cleared.
UPDATE work_routing SET workers = '[]' WHERE task = 'memory-import'
  AND EXISTS (SELECT 1 FROM json_each(work_routing.workers) w JOIN principals p ON p.id = w.value WHERE p.kind <> 'chatgpt');
`,
    // Every version a source record has had (current text and every revision) is read for the records it names:
    // existing ones become dependencies (add-only), missing ones an 'unresolved' reason (records.ts citeIds), as
    // arriving text is treated now. Migration 77 read current text only.
    run: (db) => {
      const now = new Date().toISOString();
      const any = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrtbf])|(?<=\\\\u[0-9a-fA-F]{4}))(rec_${ID_PATTERN})(?![A-Za-z0-9_])`, 'g');
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const has = db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'");
      const edge = db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', ?)");
      const pending = db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, ?)");
      const tag = db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)");
      // Revisions a few at a time (a long history of large bodies is never held at once); only the ids are kept.
      const current = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
      const revisionPage = db.prepare(
        "SELECT seq, title, body_md FROM revisions WHERE record_id = ? AND seq > ? AND (instr(body_md, 'rec_') > 0 OR instr(title, 'rec_') > 0) ORDER BY seq LIMIT 20",
      );
      const ids = db
        .prepare(
          `SELECT DISTINCT r.id FROM records r WHERE r.kind = 'source' AND r.source <> 'manual'
             AND (instr(r.body_md, 'rec_') > 0 OR instr(r.title, 'rec_') > 0
               OR EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND (instr(v.body_md, 'rec_') > 0 OR instr(v.title, 'rec_') > 0)))`,
        )
        .all() as { id: string }[];
      for (const { id } of ids) {
        const named = new Set<string>();
        const cur = current.get(id) as { title: string; body_md: string };
        for (const m of `${cur.title}\n${cur.body_md}`.matchAll(any)) named.add(m[1]!);
        for (let after = -1; ; ) {
          const page = revisionPage.all(id, after) as { seq: number; title: string; body_md: string }[];
          if (!page.length) break;
          for (const v of page) for (const m of `${v.title}\n${v.body_md}`.matchAll(any)) named.add(m[1]!);
          after = page[page.length - 1]!.seq;
        }
        named.delete(id);
        let missing = false;
        for (const ref of named) {
          if (exists.get(ref)) {
            if (!has.get(id, ref)) edge.run(newId('edg'), id, ref, now);
          } else {
            pending.run(id, ref, now);
            missing = true;
          }
        }
        if (missing) tag.run(id, now);
      }
    },
  },
  {
    version: 79,
    name: 'settings-and-freshness',
    sql: `
-- Owner settings (settings.ts): pause switches, freshness half-lives and the like, by key.
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Freshness (freshness.ts): a record's decay class when the owner sets one (else its source's, else a default),
-- and an optional date after which it is no longer current.
ALTER TABLE records ADD COLUMN decay_class TEXT CHECK (decay_class IN ('transient', 'ordinary', 'durable'));
ALTER TABLE records ADD COLUMN valid_until TEXT;
ALTER TABLE source_rules ADD COLUMN decay_class TEXT CHECK (decay_class IN ('transient', 'ordinary', 'durable'));
`,
  },
  {
    version: 80,
    name: 'deletions',
    sql: `
-- Owner deletions (deletion.ts): requested (the record leaves every reader at once), then purged (its text,
-- revisions, tags, index entries, vectors and originals removed; a tombstone keeps it from being collected
-- again), retried until done. Kept as the record of what was deleted and when.
CREATE TABLE deletions (
  record_id TEXT PRIMARY KEY,
  requested_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  completed_at TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX deletions_status ON deletions(status);
`,
  },
  {
    version: 81,
    name: 'saved-filters',
    sql: `
-- Library searches the owner saved by name (admin/library.ts): the query and filters, as JSON.
CREATE TABLE saved_filters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  params TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 82,
    name: 'metadata-proposals',
    sql: `
-- Metadata an app or bot proposed for a record (tensorbank_propose_metadata): never applied until the owner accepts it
-- in Review (context.ts).
CREATE TABLE metadata_proposals (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX metadata_proposals_status ON metadata_proposals(status, created_at);
`,
  },
  {
    version: 83,
    name: 'devices',
    sql: `
-- Devices (devices.ts): collectors paired over the private network (Tailscale), each with its own credential (stored
-- hashed), which sources it may send, and pause/revoke. A pairing code is single-use and short-lived (hashed too).
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  os TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  token_hash TEXT UNIQUE,
  sources TEXT NOT NULL DEFAULT '["claude-code","codex"]',
  collector_version TEXT,
  last_seen_at TEXT,
  last_address TEXT,
  records_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE device_pairings (
  code_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  os TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  device_id TEXT,
  created_at TEXT NOT NULL
);
-- The device a collected record last came from (shown on the record, filterable in the Library).
ALTER TABLE records ADD COLUMN device_id TEXT REFERENCES devices(id);
`,
  },
  {
    version: 84,
    name: 'device-runs',
    sql: `
-- When each device last ran each source ({source: instant}): devices sending one source each keep their own schedule
-- (the source's rule sets the interval), instead of competing for the source's single last run.
ALTER TABLE devices ADD COLUMN last_runs TEXT NOT NULL DEFAULT '{}';
-- A pairing's own id (not its code): the Add device wizard follows the device its code paired, not just any new one.
ALTER TABLE device_pairings ADD COLUMN id TEXT;
CREATE UNIQUE INDEX device_pairings_id ON device_pairings(id) WHERE id IS NOT NULL;
`,
  },
  {
    version: 85,
    name: 'deletion-retries',
    sql: `
-- When a deletion's purge was last tried: after its first few failures it is tried again daily, never given up.
ALTER TABLE deletions ADD COLUMN attempted_at TEXT;
`,
  },
  {
    version: 86,
    name: 'source-seen-time',
    sql: `
-- The newest modification time a source has reported for a record's item, whatever was shown (records.ts): what
-- refuses an older upload, kept apart from the shown text's time and from each revision's own time.
ALTER TABLE records ADD COLUMN source_seen_modified_at TEXT;
`,
  },
  {
    version: 87,
    name: 'fts-secure-delete',
    sql: `
-- (Turned off again by migration 159.) A deleted (or redacted) record's words leave the keyword index at once: FTS5 secure-delete removes them from the
-- index's own segments (PRAGMA secure_delete only zeroes freed pages), and the existing segments are merged once,
-- which drops the words of records deleted before this.
INSERT INTO search_fts (search_fts, rank) VALUES ('secure-delete', 1);
INSERT INTO search_fts (search_fts) VALUES ('optimize');
`,
  },
  {
    version: 88,
    name: 'original-lookups',
    sql: `
-- Finding who uses an original, and an original by its file (the purge, the sweep of unused originals): indexed.
CREATE INDEX IF NOT EXISTS artifacts_storage ON artifacts(storage);
CREATE INDEX IF NOT EXISTS records_original ON records(original_sha256) WHERE original_sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS revisions_original ON revisions(original_sha256) WHERE original_sha256 IS NOT NULL;
-- Records a device has delivered at all (new, changed, or already here), apart from records_sent (new or changed):
-- the Add device wizard's first sample is a delivery, even of sessions the bank already had.
ALTER TABLE devices ADD COLUMN records_received INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 89,
    name: 'graph-depth',
    sql: `
-- The 3D graph's depth of a node the owner placed (dragged, pinned); NULL for positions saved before it (depth then
-- comes from the layout, as before).
ALTER TABLE graph_positions ADD COLUMN z REAL;
`,
  },
  {
    version: 90,
    name: 'reimport-allowed',
    sql: `
-- Deleted records the owner allowed back in (Allow re-import), until their source sends the item again: a PC
-- collector is told of them with its due answer and sends those sessions even though they haven't changed.
CREATE TABLE reimport_allowed (
  record_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  allowed_at TEXT NOT NULL
);
CREATE INDEX reimport_allowed_item ON reimport_allowed (source, source_ref);
`,
  },
  {
    version: 91,
    name: 'review-history-and-earlier-releases',
    sql: `
-- Each review decision with its time (records.ts setReviewState): as-of freshness counts the state of that date.
CREATE TABLE review_events (
  id INTEGER PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX review_events_record ON review_events (record_id, at);
-- What is known of earlier decisions: a confirmation with its time.
INSERT INTO review_events (record_id, state, at) SELECT id, 'confirmed', verified_at FROM records WHERE review_state = 'confirmed' AND verified_at IS NOT NULL;
-- PC sessions allowed back in before migration 90 (their tombstones let go of the reference then): listed for the
-- collectors too, by tombstone id (the reference is gone; the entry ages out after 30 days).
INSERT OR IGNORE INTO reimport_allowed (record_id, source, source_ref, allowed_at)
  SELECT id, source, '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records
  WHERE kind = 'source' AND lifecycle_state = 'deleted' AND source_ref IS NULL AND source IN ('claude-code', 'codex');
`,
  },
  {
    version: 92,
    name: 'watch-hit-versions-without-titles',
    sql: `
-- Watch hit versions held a record's title in plain text for a while (round 151): back to the body hash alone
-- (watches.ts now stores a hash of body and title), and hits on records already deleted go (deletion.ts purgeOne
-- removes them from now on).
UPDATE watch_hits SET version = substr(version, 1, 64) WHERE length(version) > 64;
DELETE FROM watch_hits WHERE record_id IN (SELECT id FROM records WHERE lifecycle_state = 'deleted');
`,
  },
  {
    version: 93,
    name: 'scrub-work-copies-of-deleted-records',
    sql: `
-- Work given a record (or naming it) that was deleted before deletion.ts scrubWork existed: the copies of what it said
-- (a digest's title and project, a briefing's commitments) go; identifiers and hashes stay.
UPDATE work_items SET params = json_set(params, '$.title', 'Deleted record')
 WHERE params IS NOT NULL AND json_type(params, '$.title') IS NOT NULL
   AND json_extract(params, '$.record_id') IN (SELECT id FROM records WHERE lifecycle_state = 'deleted');
UPDATE work_items SET params = json_set(params, '$.project', NULL)
 WHERE params IS NOT NULL AND json_type(params, '$.project') IS NOT NULL
   AND json_extract(params, '$.record_id') IN (SELECT id FROM records WHERE lifecycle_state = 'deleted');
UPDATE work_items SET params = json_set(params, '$.commitments', json('[]'))
 WHERE params IS NOT NULL AND json_type(params, '$.commitments') = 'array' AND EXISTS (
   SELECT 1 FROM records r WHERE r.lifecycle_state = 'deleted'
     AND (instr(work_items.params, r.id) > 0 OR EXISTS (SELECT 1 FROM json_each(work_items.input_record_ids) j WHERE j.value = r.id)));
`,
  },
  {
    version: 94,
    name: 'scrub-index-catalogs-of-deleted-records',
    sql: `
-- Bot index requests that showed a record deleted since keep no catalog (titles, project and tag names), as
-- deletion.ts scrubWork does from now on (migration 93 missed it).
UPDATE work_items SET params = json_set(params, '$.catalog', NULL)
 WHERE params IS NOT NULL AND json_type(params, '$.catalog') NOT IN ('null') AND EXISTS (
   SELECT 1 FROM records r WHERE r.lifecycle_state = 'deleted'
     AND (instr(work_items.params, r.id) > 0 OR EXISTS (SELECT 1 FROM json_each(work_items.input_record_ids) j WHERE j.value = r.id)));
`,
  },
  {
    version: 95,
    name: 'scrub-legacy-index-catalogs-and-related-proposals',
    sql: `
-- Index requests from before migration 16 list no records behind their catalog, so a deleted contributor can't be
-- found in them: their catalogs go. Proposals relating a record to, or naming, a deleted one (a note may quote it)
-- go whole, as deletion.ts purgeOne does from now on.
UPDATE work_items SET params = json_set(params, '$.catalog', NULL)
 WHERE task = 'bot-index' AND params IS NOT NULL AND json_type(params, '$.deps') IS NOT 'array' AND json_type(params, '$.catalog') NOT IN ('null');
DELETE FROM metadata_proposals WHERE EXISTS (SELECT 1 FROM records r WHERE r.lifecycle_state = 'deleted' AND instr(metadata_proposals.payload, r.id) > 0);
`,
  },
  {
    version: 96,
    name: 'drop-proposals-about-deleted-records',
    sql: `
-- Proposals about a record deleted before purging removed them (their payload need not name it): they go whole too.
DELETE FROM metadata_proposals WHERE record_id IN (SELECT id FROM records WHERE lifecycle_state = 'deleted');
`,
  },
  {
    version: 97,
    name: 'commitments-extracted-identity',
    sql: `
-- Who and when a commitment was read with, kept apart from the owner's edits (commitments.ts afterCommitments: a row the
-- owner marked or edited is matched only as it was read). Rows the owner hasn't touched are as read; touched ones
-- stored before are left unknown (their current values stand in).
ALTER TABLE commitments ADD COLUMN extracted_who TEXT;
ALTER TABLE commitments ADD COLUMN extracted_due TEXT;
UPDATE commitments SET extracted_who = who, extracted_due = due_date WHERE owner_set = 0;
`,
  },
  {
    version: 98,
    name: 'commitments-extracted-known',
    sql: `
-- Whether extracted_who and extracted_due are known (a null among them then means the reading gave no who or date), or
-- unknown (owner-touched rows stored before migration 97: their current values stand in).
ALTER TABLE commitments ADD COLUMN extracted_known INTEGER NOT NULL DEFAULT 0;
UPDATE commitments SET extracted_known = 1 WHERE owner_set = 0;
`,
  },
  {
    version: 99,
    name: 'commitments-extracted-known-backfill',
    sql: `
-- Rows the owner touched after migration 97 kept their read who and due date then: known too (migration 98 marked only
-- untouched rows). A row with a read value kept, or stored once migration 97 had run, is one of them.
UPDATE commitments SET extracted_known = 1
 WHERE extracted_known = 0
   AND (extracted_who IS NOT NULL OR extracted_due IS NOT NULL
        OR created_at >= COALESCE((SELECT applied_at FROM schema_migrations WHERE version = 97), '9999'));
`,
  },
  {
    version: 100,
    name: 'kept-commitments-earlier-readings',
    sql: `
-- An owner-kept commitment carried to a newer reading before carrying kept the earlier ones (commitments.ts relink):
-- every earlier commitments reading of its record is added to its cites (add only), so their limits and rejection apply
-- again. Some of them may never have held the item: that only ever narrows who may read it.
UPDATE commitments SET cites = (
  SELECT json_group_array(value) FROM (
    SELECT value FROM json_each(commitments.cites)
    UNION
    -- Each finished commitments reading names the record it read (directly or through its digest).
    SELECT w.result_record_id FROM work_items w
     WHERE w.task = 'commitments' AND w.status = 'done' AND w.result_record_id IS NOT NULL
       AND json_extract(w.params, '$.record_id') = commitments.source_record_id
       AND w.result_record_id IS NOT commitments.result_record_id
       AND w.completed_at < (SELECT x.created_at FROM records x WHERE x.id = commitments.result_record_id)
  )
)
WHERE owner_set = 1 AND result_record_id IS NOT NULL;
`,
  },
  {
    version: 101,
    name: 'drop-commitments-carried-from-deleted-readings',
    sql: `
-- Items carried over from a commitments reading that has since been deleted (deletion.ts now removes them with it).
DELETE FROM commitments WHERE EXISTS (
  SELECT 1 FROM json_each(commitments.cites) j JOIN records r ON r.id = j.value AND r.lifecycle_state = 'deleted'
  JOIN enrichments en ON en.record_id = r.id AND en.task = 'commitments');
`,
  },
  {
    version: 102,
    name: 'owner-only-sessions-with-uncited-tool-results',
    sql: `
-- Sessions and imports already stored that called a TensorBank tool whose answer isn't made of cited records (records.ts
-- ingestSourceItem marks new ones): owner-only.
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT id, 'owner-only', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records
  WHERE kind = 'source' AND lifecycle_state <> 'deleted'
    AND (instr(title || char(10) || body_md, 'tensorbank_watches') > 0 OR instr(title || char(10) || body_md, 'tensorbank_people') > 0
      OR instr(title || char(10) || body_md, 'tensorbank_list_projects') > 0 OR instr(title || char(10) || body_md, 'tensorbank_connection_status') > 0);
`,
  },
  {
    version: 103,
    name: 'owner-only-from-versions-and-originals',
    sql: `
-- Sessions whose current text, or any earlier version's, names a TensorBank tool whose answer isn't made of cited
-- records (now also the bot index and work): owner-only.
INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT r.id, 'owner-only', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records r
  WHERE r.kind = 'source' AND r.lifecycle_state <> 'deleted' AND (
    EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND (
      instr(v.title || char(10) || v.body_md, 'tensorbank_watches') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_people') > 0
      OR instr(v.title || char(10) || v.body_md, 'tensorbank_list_projects') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_connection_status') > 0
      OR instr(v.title || char(10) || v.body_md, 'tensorbank_index') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_next_work') > 0))
    OR instr(r.title || char(10) || r.body_md, 'tensorbank_index') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_next_work') > 0);
-- Originals are read again (maintenance citeFromOriginals, at start and hourly), now also for those tool names, in
-- the session as it was before any cut.
DELETE FROM original_citation_scans;
`,
  },
  {
    version: 104,
    name: 'collector-owner-only-as-rule',
    sql: `
-- The PC collector's owner-only tag (a call to such a tool found in the raw session) is a rule from now on, so a later
-- version of the session can't drop it; those already stored become rules too.
UPDATE record_tags SET origin = 'rule'
 WHERE tag = 'owner-only' AND origin = 'source'
   AND record_id IN (SELECT id FROM records WHERE source IN ('claude-code', 'codex'));
`,
  },
  {
    version: 105,
    name: 'owner-only-rule-for-uncited-tool-records',
    sql: `
-- Any record (a calendar event, an import) whose text or an earlier version's names a TensorBank tool whose answer isn't
-- made of cited records keeps owner-only as a rule: a source-set tag there (a private calendar's, say) would go when the
-- source changes its mind (sharing a calendar with bots), taking the protection with it.
UPDATE record_tags SET origin = 'rule'
 WHERE tag = 'owner-only' AND origin = 'source' AND record_id IN (
   SELECT r.id FROM records r WHERE
     instr(r.title || char(10) || r.body_md, 'tensorbank_watches') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_people') > 0
     OR instr(r.title || char(10) || r.body_md, 'tensorbank_list_projects') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_connection_status') > 0
     OR instr(r.title || char(10) || r.body_md, 'tensorbank_index') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_next_work') > 0
     OR EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND (
       instr(v.title || char(10) || v.body_md, 'tensorbank_watches') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_people') > 0
       OR instr(v.title || char(10) || v.body_md, 'tensorbank_list_projects') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_connection_status') > 0
       OR instr(v.title || char(10) || v.body_md, 'tensorbank_index') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_next_work') > 0)));
`,
  },
  {
    version: 106,
    name: 'owner-only-any-record-naming-uncited-tools',
    sql: `
-- Every record, of any kind and however it came (uploads, memories saved or imported, notes, results), whose text or an
-- earlier version's names such a tool: owner-only, a rule (migrations 102-103 covered collected and imported sources).
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT r.id, 'owner-only', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records r
  WHERE r.lifecycle_state <> 'deleted' AND (
    instr(r.title || char(10) || r.body_md, 'tensorbank_watches') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_people') > 0
    OR instr(r.title || char(10) || r.body_md, 'tensorbank_list_projects') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_connection_status') > 0
    OR instr(r.title || char(10) || r.body_md, 'tensorbank_index') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_next_work') > 0
    OR EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND (
      instr(v.title || char(10) || v.body_md, 'tensorbank_watches') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_people') > 0
      OR instr(v.title || char(10) || v.body_md, 'tensorbank_list_projects') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_connection_status') > 0
      OR instr(v.title || char(10) || v.body_md, 'tensorbank_index') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_next_work') > 0)))
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source';
`,
  },
  {
    version: 107,
    name: 'watch-hit-order-and-meaning-waits',
    sql: `
-- Hits ordered as found (seq), and the highest the owner had when they last marked a watch seen: a hit found after that
-- look sorts after it, even within the same millisecond (watches.ts).
ALTER TABLE watch_hits ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
UPDATE watch_hits SET seq = rowid;
ALTER TABLE watches ADD COLUMN seen_seq INTEGER;
UPDATE watches SET seen_seq = (SELECT COALESCE(MAX(h.seq), 0) FROM watch_hits h WHERE h.watch_id = watches.id AND h.found_at <= COALESCE(watches.seen_at, ''));
-- Records a watch looked at that may still match by meaning once their current text is in the meaning index.
CREATE TABLE watch_pending (
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  PRIMARY KEY (watch_id, record_id)
);
`,
  },
  {
    version: 108,
    name: 'watch-seq-counter',
    sql: `
-- Hit order from a counter that never goes back (AUTOINCREMENT keeps its highest value even when rows go), so a hit found
-- after hits were purged never reuses a number the owner has already seen. Started above every number in use.
CREATE TABLE watch_seq (n INTEGER PRIMARY KEY AUTOINCREMENT);
INSERT INTO watch_seq (n) SELECT MAX(m) FROM (
  SELECT COALESCE(MAX(seq), 0) AS m FROM watch_hits UNION ALL SELECT COALESCE(MAX(seen_seq), 0) FROM watches
) WHERE (SELECT MAX(m) FROM (SELECT COALESCE(MAX(seq), 0) AS m FROM watch_hits UNION ALL SELECT COALESCE(MAX(seen_seq), 0) FROM watches)) > 0;
DELETE FROM watch_seq;
-- Watches not marked seen since migration 107 gave them a seen_seq from insertion order go back to comparing times until
-- they are next marked seen (a hit changed after the last look must not count as seen).
UPDATE watches SET seen_seq = NULL
 WHERE seen_seq IS NOT NULL AND COALESCE(seen_at, '') < COALESCE((SELECT applied_at FROM schema_migrations WHERE version = 107), '');
`,
  },
  {
    version: 109,
    name: 'watch-seq-empty',
    sql: `
-- The counter's rows are dropped as soon as they are taken (sqlite_sequence keeps the highest number): any left by the
-- first version go.
DELETE FROM watch_seq;
`,
  },
  {
    version: 110,
    name: 'random-entity-ids',
    // Entity ids were a hash of the kind, name and creation time (shown with the entity), so a reader could test guesses
    // at a name hidden from them. Each entity gets a random id, carried to everything that names it.
    foreignKeysOff: true,
    sql: '',
    run: (db) => {
      const ids = (db.prepare('SELECT id FROM entities').all() as { id: string }[]).map((e) => e.id);
      const moves = ['UPDATE entities SET id = ? WHERE id = ?', 'UPDATE entity_aliases SET entity_id = ? WHERE entity_id = ?', 'UPDATE entity_mentions SET entity_id = ? WHERE entity_id = ?', 'UPDATE entity_mention_names SET entity_id = ? WHERE entity_id = ?'].map(
        (sql) => db.prepare(sql),
      );
      for (const old of ids) {
        const next = newId('ent');
        for (const m of moves) m.run(next, old);
      }
    },
  },
  {
    version: 111,
    name: 'cancel-answers-of-stopped-watches',
    sql: `
-- Answers still queued for watches already stopped (removeWatch now cancels them with the watch).
UPDATE work_items SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE task = 'answer' AND status = 'pending' AND json_extract(params, '$.watch_id') IS NOT NULL
   AND json_extract(params, '$.watch_id') NOT IN (SELECT id FROM watches);
`,
  },
  {
    version: 112,
    name: 'watch-hit-acknowledged',
    sql: `
-- Each hit the owner was shown when they marked a watch seen (watches.ts markWatchSeen): only those, not every hit up to
-- the newest listed. Cleared when the hit is found again changed.
ALTER TABLE watch_hits ADD COLUMN acked INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 113,
    name: 'private-context-tag',
    sql: `
-- Private context bounded by no citation (records.ts markPrivateContext) is also kept from the owner's limited apps:
-- records whose text or an earlier version's names such a tool, and sessions the PC collector marked from the raw session.
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT r.id, 'uncited-private', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records r
  WHERE r.lifecycle_state <> 'deleted' AND (
    instr(r.title || char(10) || r.body_md, 'tensorbank_watches') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_people') > 0
    OR instr(r.title || char(10) || r.body_md, 'tensorbank_list_projects') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_connection_status') > 0
    OR instr(r.title || char(10) || r.body_md, 'tensorbank_index') > 0 OR instr(r.title || char(10) || r.body_md, 'tensorbank_next_work') > 0
    OR EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND (
      instr(v.title || char(10) || v.body_md, 'tensorbank_watches') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_people') > 0
      OR instr(v.title || char(10) || v.body_md, 'tensorbank_list_projects') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_connection_status') > 0
      OR instr(v.title || char(10) || v.body_md, 'tensorbank_index') > 0 OR instr(v.title || char(10) || v.body_md, 'tensorbank_next_work') > 0))
    OR (r.source IN ('claude-code', 'codex') AND EXISTS (SELECT 1 FROM record_tags t WHERE t.record_id = r.id AND t.tag = 'owner-only' AND t.origin = 'rule')))
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source';
-- Originals are read again (they now also mark private context).
DELETE FROM original_citation_scans;
`,
  },
  {
    version: 114,
    name: 'rescan-originals-for-private-context',
    sql: `
-- The originals scan marked only owner-only until now (records.ts citeFromOriginalText): every original is read again
-- so a tool call found only there (hidden in an imported conversation's metadata, say) marks private context too.
DELETE FROM original_citation_scans;
`,
  },
  {
    version: 115,
    name: 'watched-questions-private-context',
    sql: `
-- Answers to watched questions and briefings repeat the owner's watched questions, whose text can't be checked against
-- an app's limits: private context (work.ts, briefings.ts afterBriefing), as well as owner-only, for those already written.
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT r.id, t.tag, 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records r JOIN (SELECT 'owner-only' AS tag UNION ALL SELECT 'uncited-private') t
  WHERE r.lifecycle_state <> 'deleted' AND r.id IN (
    SELECT result_record_id FROM work_items WHERE result_record_id IS NOT NULL
      AND (task = 'briefing' OR (task = 'answer' AND json_extract(params, '$.watch_id') IS NOT NULL)))
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source';
`,
  },
  {
    version: 116,
    name: 'owner-questions-and-whole-source-provenance',
    sql: `
-- Every answer repeats the owner's question (asked or watched): private context as well as owner-only (work.ts).
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT r.id, t.tag, 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records r JOIN (SELECT 'owner-only' AS tag UNION ALL SELECT 'uncited-private') t
  WHERE r.lifecycle_state <> 'deleted' AND r.id IN (SELECT result_record_id FROM work_items WHERE result_record_id IS NOT NULL AND task = 'answer')
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source';
-- Originals are read again, now with JSON escapes decoded (records.ts eachSpelling); what they already added stays.
DELETE FROM original_citation_scans;
-- Calendar events and mail threads are fetched again, so what their whole source names is read (calendar.ts, gmail.ts):
-- the next calendar sync is a full look; every stored thread is re-checked.
UPDATE calendars SET cursor = NULL, full_at = NULL;
UPDATE gmail_threads SET history_id = '' WHERE record_id IS NOT NULL AND history_id <> 'deleted';
`,
  },
  {
    version: 117,
    name: 'escaped-references-and-unverified-google-items',
    sql: `
-- Calendar events and mail threads stored before their whole source was read (calendar.ts, gmail.ts) may name records
-- their bodies dropped: held from every app and bot (a 'legacy' reason, agents.ts) until fetched again, when the
-- complete observation answers it in the same transaction as the whole-source citations (records.ts ingestSourceItem).
-- An item that can't be fetched again (deleted in Google, its calendar or label no longer collected) stays held.
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT id, 'legacy', '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records
  WHERE kind = 'source' AND source IN ('gcal', 'gmail') AND lifecycle_state NOT IN ('deleted', 'deletion_pending');
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p JOIN records r ON r.id = p.record_id
  WHERE p.reason = 'legacy' AND r.source IN ('gcal', 'gmail')
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
`,
    // Every stored text (current and every revision) read again with JSON escapes decoded (textrefs.ts), as new text is.
    run: (db) => backfillEscapedReferences(db),
  },
  {
    version: 118,
    name: 'topic-summaries-private-and-escaped-note-references',
    sql: `
-- A topic summary is written from the owner's topic title (work.ts repeatsOwnerWords): private context, owner-only too.
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT r.id, t.tag, 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records r JOIN (SELECT 'owner-only' AS tag UNION ALL SELECT 'uncited-private') t
  WHERE r.lifecycle_state <> 'deleted' AND r.id IN (SELECT result_record_id FROM work_items WHERE result_record_id IS NOT NULL
    AND task = 'summarize' AND json_type(params, '$.title') = 'text')
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source';
`,
    // People notes and commitments are bounded by the records their text names (note_cites, cites): read again in every
    // spelling (textrefs.ts), as their edits are now.
    run: (db) => backfillEscapedNoteCites(db),
  },
  {
    version: 119,
    name: 'private-notes-and-commitments',
    sql: `
-- A person's note or a commitment the owner typed what an uncited TensorBank tool returned into: shown only to the
-- owner's unlimited apps (agents.ts readsPrivateContext), add-only (people.ts, commitments.ts).
ALTER TABLE entities ADD COLUMN note_private INTEGER NOT NULL DEFAULT 0;
ALTER TABLE commitments ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
`,
    run: (db) => {
      for (const e of db.prepare('SELECT id, name, note FROM entities WHERE note IS NOT NULL').all() as { id: string; name: string; note: string }[]) {
        if (callsUncitedTool(`${e.name}\n${e.note}`)) db.prepare('UPDATE entities SET note_private = 1 WHERE id = ?').run(e.id);
      }
      for (const c of db.prepare('SELECT id, text, who FROM commitments WHERE owner_set = 1').all() as { id: string; text: string; who: string | null }[]) {
        if (callsUncitedTool(`${c.text}\n${c.who ?? ''}`)) db.prepare('UPDATE commitments SET private = 1 WHERE id = ?').run(c.id);
      }
    },
  },
  {
    version: 120,
    name: 'fingerprints-with-occurrence-date',
    sql: '',
    // Work fingerprints now include the date a record happened (work.ts FP_VERSION 4). What was stored under version 3
    // and still matches its record is moved to version 4 in place (nothing changed but the scheme), so nothing is queued
    // again for it; what no longer matches stays as it was and is found changed, as before.
    run: (db) => upgradeFingerprints(db),
  },
  {
    version: 121,
    name: 'dated-digest-parts-and-commitments-tool',
    sql: `
-- tensorbank_commitments is an uncited tool now (textrefs.ts: an item the owner made private): originals are read again.
DELETE FROM original_citation_scans;
`,
    run: (db) => {
      datePartBases(db);
      // Stored text that called tensorbank_commitments (or any uncited tool, in any spelling) is private context.
      const rule = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source'");
      const live = db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
      const mark = (id: string, text: string) => {
        if (live.get(id) && callsUncitedTool(text)) {
          let changed = false;
          for (const tag of ['owner-only', 'uncited-private']) changed = rule.run(id, tag).changes > 0 || changed;
          // A protective tag added: the version moves, so an editor opened before the upgrade can't save over it.
          if (changed) db.prepare("UPDATE records SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(id);
        }
      };
      // Ids first, then each text on its own: nothing is written while a query is still being read (SQLite refuses it).
      const hint = "(instr(body_md, 'commitments') > 0 OR instr(body_md, char(92)) > 0 OR instr(title, 'commitments') > 0)";
      const recText = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
      for (const { id } of db.prepare(`SELECT id FROM records WHERE ${hint}`).all() as { id: string }[]) {
        const r = recText.get(id) as { title: string; body_md: string };
        mark(id, `${r.title}\n${r.body_md}`);
      }
      const revText = db.prepare('SELECT record_id, title, body_md FROM revisions WHERE id = ?');
      for (const { id } of db.prepare(`SELECT id FROM revisions WHERE ${hint}`).all() as { id: string }[]) {
        const v = revText.get(id) as { record_id: string; title: string; body_md: string };
        mark(v.record_id, `${v.title}\n${v.body_md}`);
      }
    },
  },
  {
    version: 122,
    name: 'occurrence-date-staleness-and-private-rescan',
    sql: `
-- A record's date (source_created_at, given to writers as occurred_at) changing makes what was written from it stale,
-- as a project or type change does. Only Calendar changes it after a record is created (an event rescheduled).
DROP TRIGGER records_meta_changed;
CREATE TRIGGER records_meta_changed AFTER UPDATE OF project, type, source_created_at ON records
WHEN old.project IS NOT new.project OR old.type IS NOT new.type OR old.source_created_at IS NOT new.source_created_at BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
-- Migration 121 dated stored and pending digest parts with their record's current date. A record's date is set when it
-- is created and changed afterwards only by Calendar (calendar.ts), so for every other source that is provably the date
-- the part was written with. For a Calendar event it may not be: its parts are written again, its pending parts withdrawn
-- (the hourly schedule plans them afresh).
UPDATE digest_parts SET slice_sha = '' WHERE record_id IN (SELECT id FROM records WHERE source = 'gcal');
UPDATE work_items SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task = 'digest' AND status = 'pending' AND json_extract(params, '$.record_id') IN (SELECT id FROM records WHERE source = 'gcal');
`,
    // Notes, owner-edited commitments, and titles holding an escape, read again for every uncited tool (migration 121
    // read only record and revision text, and took titles only when they named the tool plainly).
    run: (db) => rescanPrivateContext(db),
  },
  {
    version: 123,
    name: 'note-and-commitment-cites-keep-missing-ids',
    sql: '',
    // A person's note and a commitment are bounded by every record id their text names, existing or not (people.ts,
    // commitments.ts): one missing (a bank restored from before it) withholds them until it is there and readable.
    run: (db) => {
      const merge = (cur: string | null, text: string): string | null => {
        const have = new Set(JSON.parse(cur || '[]') as string[]);
        const before = have.size;
        for (const id of recordIdsIn(text)) have.add(id);
        return have.size > before ? JSON.stringify([...have]) : null;
      };
      const ent = db.prepare('SELECT name, note, note_cites FROM entities WHERE id = ?');
      for (const { id } of db.prepare('SELECT id FROM entities WHERE note IS NOT NULL').all() as { id: string }[]) {
        const e = ent.get(id) as { name: string; note: string; note_cites: string | null };
        const next = merge(e.note_cites, `${e.name}\n${e.note}`);
        if (next) db.prepare('UPDATE entities SET note_cites = ? WHERE id = ?').run(next, id);
      }
      const cmt = db.prepare('SELECT cites, text, who, why, quote FROM commitments WHERE id = ?');
      for (const { id } of db.prepare('SELECT id FROM commitments').all() as { id: string }[]) {
        const c = cmt.get(id) as { cites: string | null; text: string; who: string | null; why: string | null; quote: string | null };
        const next = merge(c.cites, [c.text, c.who ?? '', c.why ?? '', c.quote ?? ''].join('\n'));
        if (next) db.prepare('UPDATE commitments SET cites = ? WHERE id = ?').run(next, id);
      }
    },
  },
  {
    version: 124,
    name: 'briefings-depend-on-their-commitments-citations',
    sql: '',
    // A briefing written before migration 123 showed commitments whose citations it didn't depend on (a missing record's
    // id was dropped then). Each written briefing now depends on every record its commitments cite: an existing one as a
    // cites edge, a missing one as an unresolved reason (no app reads it until that record is there, records.ts citeIds).
    // Pending briefings are replaced through their commitment fingerprints, which now cover citations (work.ts).
    run: (db) => {
      const now = new Date().toISOString();
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const has = db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'");
      const cites = db.prepare('SELECT cites FROM commitments WHERE id = ?');
      const rows = db
        .prepare("SELECT w.result_record_id AS id, w.params FROM work_items w JOIN records r ON r.id = w.result_record_id WHERE w.task = 'briefing' AND w.status = 'done' AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending')")
        .all() as { id: string; params: string }[];
      for (const b of rows) {
        const fp = (JSON.parse(b.params) as { commitments_fp?: Record<string, string> }).commitments_fp ?? {};
        for (const cid of Object.keys(fp)) {
          const c = cites.get(cid) as { cites: string | null } | undefined;
          for (const ref of JSON.parse(c?.cites || '[]') as string[]) {
            if (ref === b.id) continue;
            if (exists.get(ref)) {
              if (!has.get(b.id, ref)) db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', ?)").run(newId('edg'), b.id, ref, now);
            } else {
              db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, ?)").run(b.id, ref, now);
              db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'").run(b.id, now);
            }
          }
        }
      }
    },
  },
  {
    version: 125,
    name: 'unresolved-citations-for-every-record',
    sql: '',
    // A record id that names no record was tracked (records.ts citeIds 'unresolved') only for collected sources; now for
    // every record, an owner's note and an edited result included. Stored text of the others (current and every
    // revision) is read for such ids, ids first then each row on its own.
    run: (db) => {
      const now = new Date().toISOString();
      const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
      const live = db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
      const pending = db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, ?)");
      const tag = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'");
      const read = (id: string, text: string) => {
        if (!live.get(id)) return;
        let missing = false;
        for (const ref of recordIdsIn(text)) if (ref !== id && !exists.get(ref)) ((missing = true), pending.run(id, ref, now));
        if (missing) tag.run(id, now);
      };
      const others = "(kind <> 'source' OR source = 'manual')";
      const hint = "(instr(title, 'rec') > 0 OR instr(body_md, 'rec') > 0 OR instr(title, char(92)) > 0 OR instr(body_md, char(92)) > 0)";
      const recText = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
      for (const { id } of db.prepare(`SELECT id FROM records WHERE ${others} AND ${hint}`).all() as { id: string }[]) {
        const r = recText.get(id) as { title: string; body_md: string };
        read(id, `${r.title}\n${r.body_md}`);
      }
      const revText = db.prepare('SELECT record_id, title, body_md FROM revisions WHERE id = ?');
      for (const { id } of db.prepare(`SELECT v.id FROM revisions v JOIN records r ON r.id = v.record_id WHERE (r.kind <> 'source' OR r.source = 'manual') AND (instr(v.title, 'rec') > 0 OR instr(v.body_md, 'rec') > 0 OR instr(v.title, char(92)) > 0 OR instr(v.body_md, char(92)) > 0)`).all() as { id: string }[]) {
        const v = revText.get(id) as { record_id: string; title: string; body_md: string };
        read(v.record_id, `${v.title}\n${v.body_md}`);
      }
    },
  },
  {
    version: 126,
    name: 'calendar-fingerprints-unverified',
    sql: `
-- Migration 120 moved stored fingerprints to the dated form with each record's current date. For a Calendar event that
-- date may not be the one they were taken with (an event can be rescheduled), so for those what was certified is undone:
-- digest and commitment-reading bases are cleared and their results marked stale (written again by their schedules).
UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT d.digest_record_id FROM digests d JOIN records s ON s.id = d.record_id WHERE s.source = 'gcal');
UPDATE digests SET basis = '' WHERE record_id IN (SELECT id FROM records WHERE source = 'gcal');
UPDATE records SET stale = 1 WHERE stale = 0 AND id IN (SELECT c.result_record_id FROM commitment_runs c JOIN records s ON s.id = c.record_id WHERE s.source = 'gcal');
UPDATE commitment_runs SET basis = '' WHERE record_id IN (SELECT id FROM records WHERE source = 'gcal');
`,
    // Pending work given a Calendar event: its fingerprint for that event is made one no record matches, so the item is
    // found changed and replaced as any changed item is (work.ts replaceChanged: scheduled work queued afresh, an owner's
    // request by an item with the same question).
    run: (db) => {
      const gcal = new Set((db.prepare("SELECT id FROM records WHERE source = 'gcal'").all() as { id: string }[]).map((r) => r.id));
      if (!gcal.size) return;
      for (const w of db.prepare("SELECT id, params FROM work_items WHERE status = 'pending' AND params IS NOT NULL").all() as { id: string; params: string }[]) {
        const p = JSON.parse(w.params) as Record<string, unknown>;
        let changed = false;
        for (const key of ['input_fp', 'deps_fp'] as const) {
          const fp = p[key] as Record<string, string> | undefined;
          if (!fp || typeof fp !== 'object') continue;
          for (const id of Object.keys(fp)) if (gcal.has(id)) ((fp[id] = 'unverified'), (changed = true));
        }
        if (typeof p.basis === 'string' && typeof p.record_id === 'string' && gcal.has(p.record_id)) ((p.basis = 'unverified'), (changed = true));
        if (changed) db.prepare('UPDATE work_items SET params = ? WHERE id = ?').run(JSON.stringify(p), w.id);
      }
    },
  },
  {
    version: 127,
    name: 'restore-holds-overflow-releases-may-have-lifted',
    sql: '',
    // Before QC202 a complete manifest could lift an overflow hold from a collected record showing the owner's edit of an
    // earlier, incomplete version, and a release never held what had been built on the record. No trace of which records
    // had an overflow is kept, so, conservatively: every collected record the owner overrode is held (a legacy reason no
    // observation answers while the edit is shown), with everything built on it; and on every collected record, what was
    // built from an earlier version of it (stale) is held, its provenance unknown. What was written from the version the
    // record shows now was covered by that version's complete references.
    run: (db) => {
      const now = new Date().toISOString();
      const hold = db.prepare('INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, ?, ?, ?)');
      const tag = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'");
      const overridden = (db.prepare("SELECT id FROM records WHERE kind = 'source' AND source <> 'manual' AND owner_override = 1 AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").all() as { id: string }[]).map((r) => r.id);
      for (const id of overridden) (hold.run(id, 'legacy', '', now), tag.run(id, now));
      // What is built on a set of records, however far (derived_from and cites): one breadth-first walk over all of them at
      // once, each record visited once (linear in records and edges; no ancestor-descendant pairs are kept).
      const children = db.prepare("SELECT src_id FROM edges WHERE dst_id = ? AND rel IN ('derived_from', 'cites')");
      const reach = (roots: string[]): Set<string> => {
        const seen = new Set<string>(roots);
        let frontier = roots;
        while (frontier.length) {
          const next: string[] = [];
          for (const id of frontier) for (const { src_id } of children.all(id) as { src_id: string }[]) if (!seen.has(src_id)) (seen.add(src_id), next.push(src_id));
          frontier = next;
        }
        for (const r of roots) seen.delete(r);
        return seen;
      };
      const state = db.prepare("SELECT stale FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
      // The reason names no single record (several may lead to it): 'pre-qc202', answered by no observation.
      for (const id of reach(overridden)) if (state.get(id)) (hold.run(id, 'legacy', 'pre-qc202', now), tag.run(id, now));
      const collected = (db.prepare("SELECT id FROM records WHERE kind = 'source' AND source <> 'manual'").all() as { id: string }[]).map((r) => r.id);
      for (const id of reach(collected)) if ((state.get(id) as { stale: number } | undefined)?.stale === 1) (hold.run(id, 'legacy', 'pre-qc202', now), tag.run(id, now));
    },
  },
  {
    version: 128,
    name: 'release-digest-parts-still-matching-their-slice',
    sql: '',
    // Migration 127 also held digest parts marked stale (every part goes stale when its record changes anywhere). A part
    // whose slice of the record is, character for character, still what the record holds there was written from text the
    // record's current, completely referenced version contains: its hold (naming that record) is released, so it is reused
    // rather than written again. A record the owner overrode keeps everything held.
    run: (db) => {
      const parts = db
        .prepare(
          `SELECT p.record_id AS part, p.sha256 AS hold, w.params FROM lineage_pending p JOIN records x ON x.id = p.record_id
           JOIN work_items w ON w.result_record_id = p.record_id AND w.task = 'digest'
           WHERE p.reason = 'legacy' AND x.type = 'digest-part' AND p.sha256 <> ''`,
        )
        .all() as { part: string; hold: string; params: string }[];
      const body = db.prepare('SELECT body_md, owner_override FROM records WHERE id = ?');
      for (const r of parts) {
        const q = JSON.parse(r.params) as { record_id?: unknown; start?: unknown; end?: unknown; slice_sha?: unknown };
        // Migration 127's hold names its record, or 'pre-qc202' (one walk for all records): the part's own record decides.
        if (typeof q.record_id !== 'string' || (r.hold !== q.record_id && r.hold !== 'pre-qc202') || typeof q.start !== 'number' || typeof q.end !== 'number' || typeof q.slice_sha !== 'string') continue;
        const s = body.get(q.record_id) as { body_md: string; owner_override: number } | undefined;
        if (!s || s.owner_override === 1 || q.end > s.body_md.length || sha256hex(s.body_md.slice(q.start, q.end)) !== q.slice_sha) continue;
        db.prepare("DELETE FROM lineage_pending WHERE record_id = ? AND reason = 'legacy' AND sha256 = ?").run(r.part, r.hold);
        if (!db.prepare('SELECT 1 FROM lineage_pending WHERE record_id = ?').get(r.part)) db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'lineage-incomplete'").run(r.part);
      }
    },
  },
  {
    version: 129,
    name: 'hold-source-records-copied-from-older-versions',
    sql: `
-- Migration 127 held, of what was built on collected records, only derived results written from an earlier version
-- (stale): source records (an owner's note, a bot's save, a session) never go stale, so one quoting a collected record
-- it cites was left readable even where its text predates that record's current version, whose references needn't cover
-- what was quoted then. Such a source record is held (a legacy reason naming the record it cites, answered by no
-- observation): its current text is older than the newest applied version of a collected record it depends on directly.
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT DISTINCT b.id, 'legacy', a.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
  WHERE b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.kind = 'source' AND a.source <> 'manual'
    AND (SELECT created_at FROM revisions WHERE id = b.current_revision_id) < (SELECT MAX(created_at) FROM revisions WHERE record_id = a.id AND applied = 1);
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p
  JOIN records b ON b.id = p.record_id WHERE p.reason = 'legacy' AND b.kind = 'source' AND p.sha256 <> '' AND p.sha256 <> 'pre-qc202'
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
`,
  },
  {
    version: 130,
    name: 'hold-source-records-by-when-they-cited',
    sql: `
-- Migration 129 dated a source record's quotation by its current revision, which a title-only edit renews while the old
-- text stays. A citation's own time (when the edge was made, the first time the record named it) dates it instead: a
-- source record that has cited a collected record since before that record's newest applied version is held (a legacy
-- reason naming it, answered by no observation), since its text may quote a version whose references aren't established.
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT DISTINCT b.id, 'legacy', a.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
  WHERE b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.kind = 'source' AND a.source <> 'manual'
    AND e.created_at < (SELECT MAX(created_at) FROM revisions WHERE record_id = a.id AND applied = 1);
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p
  JOIN records b ON b.id = p.record_id WHERE p.reason = 'legacy' AND b.kind = 'source' AND p.sha256 <> '' AND p.sha256 <> 'pre-qc202'
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
`,
  },
  {
    version: 131,
    name: 'citations-dated-by-their-earliest-text',
    sql: `
-- Privacy tags migrations added (121, 122 and earlier backfills) didn't move the record's version: every record with a
-- protective rule tag moves now, so an editor opened before the upgrade can't save a tag list without it over it.
UPDATE records SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id IN (SELECT record_id FROM record_tags WHERE tag IN ('owner-only', 'uncited-private') AND origin = 'rule');
`,
    // Migration 130 dated a citation by its edge, which a backfill may have made long after the text was written. A
    // citation is dated instead by the earliest version of the citing record (its revisions, in any spelling) whose text
    // names the cited record; a source record citing a collected record is held (a legacy reason naming it) when that is
    // before the cited record's newest applied version, or when no version's text names it (its time can't be shown).
    run: (db) => {
      const now = new Date().toISOString();
      const pairs = db
        .prepare(
          `SELECT DISTINCT b.id AS b, a.id AS a, (SELECT MAX(created_at) FROM revisions WHERE record_id = a.id AND applied = 1) AS newest
           FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
           WHERE b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.kind = 'source' AND a.source <> 'manual'`,
        )
        .all() as { b: string; a: string; newest: string | null }[];
      const revs = db.prepare('SELECT id, created_at FROM revisions WHERE record_id = ? ORDER BY created_at, seq');
      const text = db.prepare('SELECT title, body_md FROM revisions WHERE id = ?');
      const hold = db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'legacy', ?, ?)");
      const tag = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'");
      // By citing record: its revisions are read once, oldest first, noting when each cited record is first named; the
      // reading stops once every one it cites has been seen (however many it cites, each text is read at most once).
      const byCiting = new Map<string, Map<string, string>>(); // citing → cited → newest applied version of the cited
      for (const p of pairs) if (p.newest) (byCiting.get(p.b) ?? byCiting.set(p.b, new Map()).get(p.b)!).set(p.a, p.newest);
      for (const [b, cited] of byCiting) {
        const first = new Map<string, string>();
        for (const r of revs.all(b) as { id: string; created_at: string }[]) {
          if (first.size === cited.size) break;
          const t = text.get(r.id) as { title: string; body_md: string };
          for (const id of recordIdsIn(`${t.title}\n${t.body_md}`)) if (cited.has(id) && !first.has(id)) first.set(id, r.created_at);
        }
        let held = false;
        for (const [a, newest] of cited) {
          const earliest = first.get(a);
          if (earliest === undefined || earliest < newest) ((held = true), hold.run(b, a, now));
        }
        if (held) tag.run(b, now);
      }
    },
  },
  {
    version: 132,
    name: 'rescan-originals-dating-every-citation',
    sql: `
-- An original's citations are now each dated by that original's version whether or not an edge already had them
-- (records.ts holdOlderCitations): originals scanned before are read again, in whatever order.
DELETE FROM original_citation_scans;
`,
  },
  {
    version: 133,
    name: 'lineage-releases-and-source-time-citations',
    sql: `
-- When a record was released from a hold (records.ts holdDescendants): a citation of it turning up later is held if what
-- cites it may have been written before that (holdOlderCitations). Releases before this was kept aren't known, so every
-- collected record counts as released at its newest applied version.
CREATE TABLE lineage_releases (
  record_id TEXT NOT NULL,
  released_at TEXT NOT NULL
);
CREATE INDEX lineage_releases_record ON lineage_releases (record_id, released_at);
INSERT INTO lineage_releases (record_id, released_at)
  SELECT r.id, (SELECT MAX(created_at) FROM revisions WHERE record_id = r.id AND applied = 1) FROM records r
  WHERE r.kind = 'source' AND r.source <> 'manual' AND EXISTS (SELECT 1 FROM revisions WHERE record_id = r.id AND applied = 1);
-- Citations already made, dated by when the citing record began at its source (a session uploaded late may quote text
-- from its start; an ingestion time is later than that): one beginning before the cited record's newest version is held.
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT DISTINCT b.id, 'legacy', a.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
  WHERE b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.kind = 'source' AND a.source <> 'manual'
    AND MIN(COALESCE(b.source_created_at, b.created_at), b.created_at) < (SELECT MAX(created_at) FROM revisions WHERE record_id = a.id AND applied = 1);
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p
  JOIN records b ON b.id = p.record_id WHERE p.reason = 'legacy' AND b.kind = 'source' AND p.sha256 <> '' AND p.sha256 <> 'pre-qc202'
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
`,
  },
  {
    version: 134,
    name: 'stored-citations-against-releases',
    sql: `
-- Citations already stored (from text, a reference list or an original), checked against every release recorded
-- (records.ts holdOlderCitations): a source record that began (at its source, or when stored if earlier) before a record
-- it cites was released is held, a legacy reason naming that record.
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT DISTINCT b.id, 'legacy', a.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
  WHERE b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.id <> b.id
    AND EXISTS (SELECT 1 FROM lineage_releases l WHERE l.record_id = a.id AND l.released_at > MIN(COALESCE(b.source_created_at, b.created_at), b.created_at));
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p
  JOIN records b ON b.id = p.record_id WHERE p.reason = 'legacy' AND b.kind = 'source' AND p.sha256 <> '' AND p.sha256 <> 'pre-qc202'
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
`,
  },
  {
    version: 135,
    name: 'source-began-at',
    sql: `
-- When a record was written at its source, where that differs from source_created_at (a Calendar event's date is when it
-- happens; when it was written is Google's created): citation dating uses it (records.ts holdOlderCitations). Calendar
-- events stored before it was kept count as written at the earliest time, so every release of what they cite holds them;
-- the next sync records the true time (holds made meanwhile stay).
ALTER TABLE records ADD COLUMN source_began_at TEXT;
UPDATE records SET source_began_at = '0000-01-01T00:00:00.000Z' WHERE source = 'gcal';
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT DISTINCT b.id, 'legacy', a.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
  WHERE b.source = 'gcal' AND b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.id <> b.id
    AND EXISTS (SELECT 1 FROM lineage_releases l WHERE l.record_id = a.id);
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p
  JOIN records b ON b.id = p.record_id WHERE p.reason = 'legacy' AND b.source = 'gcal' AND p.sha256 <> ''
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
`,
  },
  {
    version: 136,
    name: 'held-notes-and-commitments',
    sql: `
-- A person's note or an edited commitment citing a record released from a lineage hold may quote its unverified text:
-- held (records.ts holdDescendants sets it at each release; people.ts and commitments.ts show it to the owner only).
-- Those already citing a record with a release (every collected record counts, migration 133) are held now.
ALTER TABLE entities ADD COLUMN note_held INTEGER NOT NULL DEFAULT 0;
ALTER TABLE commitments ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
UPDATE entities SET note_held = 1 WHERE EXISTS (SELECT 1 FROM json_each(entities.note_cites) j JOIN lineage_releases l ON l.record_id = j.value);
UPDATE commitments SET held = 1 WHERE EXISTS (SELECT 1 FROM json_each(commitments.cites) j JOIN lineage_releases l ON l.record_id = j.value);
`,
  },
  {
    version: 137,
    name: 'quoted-legacy-names-and-cancellations',
    sql: `
-- An event cancelled before a cancellation was written into its record (calendar.ts markCancelled): marked = 0 until
-- markEarlierCancellations writes it (hourly, before work is scheduled).
ALTER TABLE calendar_events ADD COLUMN marked INTEGER NOT NULL DEFAULT 1;
UPDATE calendar_events SET marked = 0 WHERE status = 'cancelled' AND record_id IS NOT NULL;
`,
    // Names recorded for mentions stored without one (migration 58, merges) were the entity's aliases, which may be a
    // spelling only a denied record used: each is now as its own quote spells it, or goes if the quote doesn't (QC220-1).
    // Rowids are read first, then each row on its own.
    run: (db) => {
      const rows = db
        .prepare('SELECT n.rowid AS k, n.name, n.quote FROM entity_mention_names n JOIN entity_mentions m ON m.entity_id = n.entity_id AND m.record_id = n.record_id WHERE m.name IS NULL')
        .all() as { k: number; name: string; quote: string }[];
      const rename = db.prepare('UPDATE OR IGNORE entity_mention_names SET name = ? WHERE rowid = ?');
      const drop = db.prepare('DELETE FROM entity_mention_names WHERE rowid = ?');
      for (const r of rows) {
        const s = spelledIn(r.quote, nameKey(r.name));
        if (s === r.name) continue;
        if (!s || !rename.run(s, r.k).changes) drop.run(r.k);
      }
    },
  },
  {
    version: 138,
    name: 'markup-escaped-references',
    sql: '',
    // Record ids and uncited tool names are also read as Markdown shows them (rec\_…, tensorbank&#95;people:
    // textrefs.ts markupDecoded, QC248-2): stored text holding a backslash or & is read again for both, add-only.
    run: (db) => {
      backfillEscapedReferences(db);
      backfillEscapedNoteCites(db);
      rescanPrivateContext(db);
    },
  },
  {
    version: 139,
    name: 'markup-rescan-originals-and-release-holds',
    sql: `
-- Originals scanned before every HTML named reference was decoded (textrefs.ts markupDecoded, QC249) are read again at
-- the next start, before the public listener opens (maintenance.ts citeFromOriginals; it dates what it finds against
-- releases, records.ts holdOlderCitations).
DELETE FROM original_citation_scans;
-- Citations stored since migration 134 checked every stored one against releases (migration 138's recovered ones among
-- them, added without that check), checked the same way: a source record that began before a record it cites was
-- released is held, a legacy reason naming that record. Dated as holdOlderCitations dates it (the earliest of when it
-- began at its source, its date, its first version and when it was stored).
INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since)
  SELECT DISTINCT b.id, 'legacy', a.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records b JOIN edges e ON e.src_id = b.id AND e.rel IN ('derived_from', 'cites') JOIN records a ON a.id = e.dst_id
  WHERE b.kind = 'source' AND b.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND a.id <> b.id
    AND e.created_at > COALESCE((SELECT applied_at FROM schema_migrations WHERE version = 134), '')
    AND EXISTS (SELECT 1 FROM lineage_releases l WHERE l.record_id = a.id AND l.released_at > MIN(
      COALESCE(b.source_began_at, b.created_at), COALESCE(b.source_created_at, b.created_at), b.created_at,
      COALESCE((SELECT MIN(v.created_at) FROM revisions v WHERE v.record_id = b.id), b.created_at)));
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT p.record_id, 'lineage-incomplete', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM lineage_pending p
  JOIN records b ON b.id = p.record_id WHERE p.reason = 'legacy' AND b.kind = 'source' AND p.sha256 <> '' AND p.sha256 <> 'pre-qc202'
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
-- A note or an edited commitment citing a released record is held (as migration 136 held those then): migration 138's
-- recovered note and commitment citations included.
UPDATE entities SET note_held = 1 WHERE note_held = 0 AND EXISTS (SELECT 1 FROM json_each(entities.note_cites) j JOIN lineage_releases l ON l.record_id = j.value);
UPDATE commitments SET held = 1 WHERE held = 0 AND EXISTS (SELECT 1 FROM json_each(commitments.cites) j JOIN lineage_releases l ON l.record_id = j.value);
`,
  },
  {
    version: 140,
    name: 'full-decoder-stored-text-rescan',
    sql: '',
    // Banks that ran migration 138 with the short entity list (QC250): stored text, people notes and commitments are read
    // again with the full decoder (every named reference), then migration 139 is applied again: originals reread at the
    // next start, and citations stored since migration 134 (these recovered ones among them) checked against releases.
    run: (db) => {
      backfillEscapedReferences(db);
      backfillEscapedNoteCites(db);
      rescanPrivateContext(db);
      db.exec(MIGRATIONS.find((m) => m.version === 139)!.sql);
    },
  },
  {
    version: 141,
    name: 'voice-profiles',
    // Voice profiles (voice.ts): a person's writing voice, learned from what bots drafted and what was posted. Items are
    // the drafts, the posted versions matched to them (pairs), posts written without a draft (originals) and drafts
    // turned down (rejections); guides are the versioned style guides distilled from them for the owner to confirm.
    // Which connections may record items (writers) or read the voice (readers) is per profile.
    sql: `
      CREATE TABLE voice_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT,
        channels TEXT NOT NULL DEFAULT '[]',
        paused INTEGER NOT NULL DEFAULT 0,
        settings TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE voice_access (
        profile_id TEXT NOT NULL REFERENCES voice_profiles(id) ON DELETE CASCADE,
        principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('writer', 'reader')),
        PRIMARY KEY (profile_id, principal_id)
      );
      CREATE TABLE voice_items (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES voice_profiles(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('draft', 'pair', 'original', 'rejection')),
        status TEXT NOT NULL CHECK (status IN ('open', 'used', 'expired', 'active', 'ambiguous')),
        channel TEXT NOT NULL,
        pillar TEXT,
        draft_key TEXT,
        batch_key TEXT,
        draft_text TEXT,
        final_text TEXT,
        reply_target TEXT,
        external_id TEXT,
        posted_url TEXT,
        posted_at TEXT,
        draft_item_id TEXT REFERENCES voice_items(id) ON DELETE SET NULL,
        match_method TEXT,
        match_confidence REAL,
        nearest_item_id TEXT REFERENCES voice_items(id) ON DELETE SET NULL,
        nearest_similarity REAL,
        edit_class TEXT,
        char_edit_ratio REAL,
        token_edit_ratio REAL,
        length_delta INTEGER,
        note TEXT,
        learn INTEGER NOT NULL DEFAULT 1,
        claims_flag INTEGER NOT NULL DEFAULT 0,
        exemplar INTEGER NOT NULL DEFAULT 0,
        exemplar_reason TEXT,
        guide_version_used INTEGER,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX voice_items_external ON voice_items(profile_id, external_id) WHERE external_id IS NOT NULL;
      CREATE UNIQUE INDEX voice_items_draft_key ON voice_items(profile_id, draft_key) WHERE kind = 'draft' AND draft_key IS NOT NULL;
      CREATE INDEX voice_items_profile ON voice_items(profile_id, kind, status, created_at);
      CREATE TABLE voice_guides (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES voice_profiles(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'confirmed', 'rejected', 'superseded')),
        guide_md TEXT NOT NULL,
        rules TEXT NOT NULL DEFAULT '[]',
        exemplars TEXT NOT NULL DEFAULT '[]',
        changelog_md TEXT,
        items_considered TEXT NOT NULL DEFAULT '[]',
        work_id TEXT,
        model TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        UNIQUE (profile_id, version)
      );
    `,
  },
  {
    version: 142,
    name: 'voice-distilled-in',
    // The confirmed guide version each voice item was learned into (NULL: not yet): the next distillation takes the items
    // no confirmed guide has, whenever they arrived. Items the current confirmed guide considered are marked so (a superseded
    // guide may have been a proposal never confirmed: its items are taken again).
    sql: `
      ALTER TABLE voice_items ADD COLUMN distilled_in INTEGER;
      UPDATE voice_items SET distilled_in = (
        SELECT MIN(g.version) FROM voice_guides g, json_each(g.items_considered) j
        WHERE g.profile_id = voice_items.profile_id AND g.status = 'confirmed' AND j.value = voice_items.id
      );
      CREATE INDEX voice_items_undistilled ON voice_items(profile_id, created_at) WHERE distilled_in IS NULL;
    `,
  },
  {
    version: 143,
    name: 'playbook-evals',
    // Per-playbook evaluation sets (evals.ts): cases (a past work item's inputs and parameters, kept), candidate playbook
    // versions the owner drafts, runs that send every case to the AI worker under both the current playbook and a
    // candidate (task playbook-eval), their outputs and the owner's verdicts, and the playbook versions promoted from
    // candidates (used in place of the repository's file while newer than it).
    sql: `
      CREATE TABLE eval_cases (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        name TEXT NOT NULL,
        input_record_ids TEXT NOT NULL DEFAULT '[]',
        params TEXT,
        expectation TEXT,
        source_work_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX eval_cases_task ON eval_cases(task, created_at);
      CREATE TABLE playbook_candidates (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        version INTEGER NOT NULL,
        text TEXT NOT NULL,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'promoted', 'discarded')),
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX playbook_candidates_task ON playbook_candidates(task, created_at);
      CREATE TABLE eval_runs (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        candidate_id TEXT NOT NULL REFERENCES playbook_candidates(id) ON DELETE CASCADE,
        current_version INTEGER NOT NULL,
        current_sha256 TEXT NOT NULL,
        candidate_version INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'cancelled')),
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX eval_runs_task ON eval_runs(task, created_at);
      CREATE TABLE eval_outputs (
        run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
        case_id TEXT NOT NULL,
        variant TEXT NOT NULL CHECK (variant IN ('current', 'candidate')),
        work_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'withdrawn')),
        output TEXT,
        model TEXT,
        submitted_by TEXT,
        submitted_at TEXT,
        PRIMARY KEY (run_id, case_id, variant)
      );
      CREATE UNIQUE INDEX eval_outputs_work ON eval_outputs(work_id);
      CREATE TABLE eval_verdicts (
        run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
        case_id TEXT NOT NULL,
        pick TEXT NOT NULL CHECK (pick IN ('current', 'candidate', 'same')),
        note TEXT,
        decided_at TEXT NOT NULL,
        PRIMARY KEY (run_id, case_id)
      );
      CREATE TABLE playbook_overrides (
        task TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        text TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        candidate_id TEXT,
        promoted_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 144,
    name: 'work-delivered-playbook',
    // The playbook texts (sha256) a pending item was handed out under (the last few): a result is accepted only under one
    // of them, so a playbook replaced by another text of the same version (a promotion, a revert, a repository update)
    // can't take a result written to the other.
    // Also: evaluations of tasks that can no longer be evaluated (evals.ts EVALUABLE; a voice distillation's copied
    // material, say) are withdrawn and their copies cleared: cases deleted, outputs emptied, work cancelled and scrubbed.
    sql: `
      ALTER TABLE work_items ADD COLUMN delivered_sha TEXT;
      DELETE FROM eval_verdicts WHERE run_id IN (SELECT id FROM eval_runs WHERE task NOT IN ('answer', 'brief', 'commitments', 'conflicts', 'digest', 'summarize'));
      UPDATE eval_outputs SET output = NULL, status = 'withdrawn' WHERE run_id IN (SELECT id FROM eval_runs WHERE task NOT IN ('answer', 'brief', 'commitments', 'conflicts', 'digest', 'summarize'));
      UPDATE eval_runs SET status = 'cancelled', finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE status = 'running' AND task NOT IN ('answer', 'brief', 'commitments', 'conflicts', 'digest', 'summarize');
      UPDATE work_items SET status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END, params = json_object('withdrawn', 'task not evaluable')
        WHERE task = 'playbook-eval' AND COALESCE(json_extract(params, '$.eval.playbook.task'), '') NOT IN ('answer', 'brief', 'commitments', 'conflicts', 'digest', 'summarize');
      DELETE FROM eval_cases WHERE task NOT IN ('answer', 'brief', 'commitments', 'conflicts', 'digest', 'summarize');
    `,
  },
  {
    version: 145,
    name: 'eval-case-fingerprints',
    // What an evaluation case's records were when it was saved (work.ts inputFingerprints): a run refuses a case whose
    // records changed since, so a case is always compared on the inputs it was kept with.
    sql: `ALTER TABLE eval_cases ADD COLUMN input_fp TEXT;`,
  },
  {
    version: 146,
    name: 'voice-external-by-platform',
    // A post's id is unique on its platform, not across platforms: voice items are one per profile, platform and
    // external id. A channel's platform is its name up to the first - (x-reply, x-post: x; reddit-comment: reddit).
    sql: `DROP INDEX IF EXISTS voice_items_external;
      CREATE UNIQUE INDEX voice_items_external ON voice_items(profile_id, substr(channel, 1, instr(channel || '-', '-') - 1), external_id) WHERE external_id IS NOT NULL;`,
  },
  {
    version: 147,
    name: 'edge-provenance',
    // Who asserted each link (relations.ts EdgeBy): the owner, the record's own text, AI work, a bot or app, or
    // TensorBank itself; the app or bot that stated or proposed it; how sure it said it was; why (owner-only); and when
    // the owner settled a contradiction as both standing. Links from before are given their likeliest origin: a result's
    // inputs and TensorBank's own replacements are its own; a proposal the owner accepted is the owner's; a saved
    // memory's links are its bot's or app's; citations are the text's (a result's, its writer's).
    // The registry's basic rules hold in the database too: only known relations, never a record linked to itself.
    // Dismissed graph health findings are remembered (health.ts).
    sql: `
      ALTER TABLE edges ADD COLUMN origin TEXT NOT NULL DEFAULT 'system' CHECK (origin IN ('owner', 'source', 'ai', 'agent', 'system'));
      ALTER TABLE edges ADD COLUMN principal_id TEXT;
      ALTER TABLE edges ADD COLUMN confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1));
      ALTER TABLE edges ADD COLUMN evidence TEXT;
      ALTER TABLE edges ADD COLUMN resolved_at TEXT;
      CREATE TEMP TABLE accepted_links AS
        SELECT p.record_id AS src, json_extract(j.value, '$.record_id') AS dst, json_extract(j.value, '$.relation') AS rel, MIN(p.principal_id) AS principal_id, MAX(json_extract(p.payload, '$.note')) AS note
          FROM metadata_proposals p, json_each(CASE WHEN json_valid(p.payload) THEN p.payload ELSE '{}' END, '$.related') j WHERE p.status = 'accepted' GROUP BY 1, 2, 3;
      UPDATE edges SET origin = CASE
          WHEN rel = 'derived_from' THEN 'system'
          WHEN EXISTS (SELECT 1 FROM accepted_links a WHERE a.src = edges.src_id AND a.dst = edges.dst_id AND a.rel = edges.rel) THEN 'owner'
          WHEN rel = 'supersedes' THEN CASE WHEN (SELECT kind FROM records WHERE id = edges.src_id) = 'derived' THEN 'system' ELSE 'owner' END
          WHEN rel = 'contradicts' THEN 'owner'
          WHEN rel = 'relates_to' THEN COALESCE((SELECT CASE WHEN origin_kind IN ('ai', 'agent') THEN origin_kind END FROM records WHERE id = edges.src_id AND origin_principal_id IS NOT NULL), 'owner')
          WHEN rel = 'cites' THEN COALESCE((SELECT CASE WHEN kind = 'derived' AND origin_kind IN ('ai', 'agent') THEN origin_kind END FROM records WHERE id = edges.src_id), 'source')
          ELSE 'system' END;
      UPDATE edges SET principal_id = (SELECT a.principal_id FROM accepted_links a WHERE a.src = edges.src_id AND a.dst = edges.dst_id AND a.rel = edges.rel),
          evidence = (SELECT substr(a.note, 1, 500) FROM accepted_links a WHERE a.src = edges.src_id AND a.dst = edges.dst_id AND a.rel = edges.rel)
        WHERE origin = 'owner' AND EXISTS (SELECT 1 FROM accepted_links a WHERE a.src = edges.src_id AND a.dst = edges.dst_id AND a.rel = edges.rel);
      UPDATE edges SET principal_id = (SELECT origin_principal_id FROM records WHERE id = edges.src_id) WHERE origin IN ('ai', 'agent');
      DROP TABLE accepted_links;
      CREATE TRIGGER edges_registry BEFORE INSERT ON edges
        WHEN new.rel NOT IN ('derived_from', 'cites', 'relates_to', 'supersedes', 'contradicts') OR new.src_id = new.dst_id
      BEGIN
        SELECT RAISE(ABORT, 'not a link the relation registry allows');
      END;
      CREATE TABLE graph_health_dismissals (
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (kind, key)
      );
    `,
  },
  {
    version: 148,
    name: 'topic-stale-since',
    // When a topic went stale (graph health ages it from then: its updated_at moves with every change to its records).
    // Set on the change to stale (or a topic stored stale), cleared when it is current again.
    // Also: citations in a memory a bot or app saved (or revised) are its own assertion, as the links it gives when
    // saving are: migration 147 had them as stated by the text.
    sql: `
      ALTER TABLE nodes ADD COLUMN stale_since TEXT;
      UPDATE nodes SET stale_since = updated_at WHERE stale = 1;
      CREATE TRIGGER nodes_stale_since AFTER UPDATE OF stale ON nodes WHEN old.stale IS NOT new.stale BEGIN
        UPDATE nodes SET stale_since = CASE WHEN new.stale = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END WHERE id = new.id;
      END;
      CREATE TRIGGER nodes_stale_since_insert AFTER INSERT ON nodes WHEN new.stale = 1 BEGIN
        UPDATE nodes SET stale_since = new.updated_at WHERE id = new.id;
      END;
      UPDATE edges SET origin = (SELECT r.origin_kind FROM records r WHERE r.id = edges.src_id), principal_id = (SELECT r.origin_principal_id FROM records r WHERE r.id = edges.src_id)
        WHERE rel = 'cites' AND origin = 'source'
          AND EXISTS (SELECT 1 FROM records r WHERE r.id = edges.src_id AND r.kind = 'source' AND r.origin_kind IN ('ai', 'agent') AND r.origin_principal_id IS NOT NULL);
    `,
  },
  {
    version: 149,
    name: 'owner-note-citations',
    // What the owner's own notes cite is the owner's to say (records.ts syncCitations with the owner's provenance, as an
    // edit of theirs does); citations stored before as stated by the text become the owner's.
    sql: `
      UPDATE edges SET origin = 'owner'
        WHERE rel = 'cites' AND origin = 'source' AND EXISTS (SELECT 1 FROM records r WHERE r.id = edges.src_id AND r.origin_kind = 'owner');
    `,
  },
  {
    version: 150,
    name: 'resolved-citation-provenance',
    // Citations that resolved after migrations 148 and 149 ran (a cited record arriving later) were stored as stated by
    // the text: they take their author's provenance as those migrations gave the rest (records.ts citedBy).
    sql: `
      UPDATE edges SET origin = 'owner'
        WHERE rel = 'cites' AND origin = 'source' AND EXISTS (SELECT 1 FROM records r WHERE r.id = edges.src_id AND r.origin_kind = 'owner');
      UPDATE edges SET origin = (SELECT r.origin_kind FROM records r WHERE r.id = edges.src_id), principal_id = (SELECT r.origin_principal_id FROM records r WHERE r.id = edges.src_id)
        WHERE rel = 'cites' AND origin = 'source'
          AND EXISTS (SELECT 1 FROM records r WHERE r.id = edges.src_id AND r.origin_kind IN ('ai', 'agent') AND r.origin_principal_id IS NOT NULL);
    `,
  },
  {
    version: 151,
    name: 'principal-source-label',
    // The source a connection's saves are filed under, fixed now from its name (as principals.ts sourceLabel read it), so
    // renaming a connection (Access) keeps its saves, and the Sources and retention rules naming that source, together.
    sql: `ALTER TABLE principals ADD COLUMN source_label TEXT;`,
    run: (db) => {
      const set = db.prepare('UPDATE principals SET source_label = ? WHERE id = ?');
      for (const p of db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]) {
        const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
        if (slug) set.run(slug, p.id);
      }
    },
  },
  {
    version: 152,
    name: 'sub-bots',
    // A sub-bot works under a primary bot (principals.ts createSubBot): no sign-in of its own; it acts through its
    // primary's connection by name and is always bound by its primary's policy too.
    sql: `
      ALTER TABLE principals ADD COLUMN parent_id TEXT REFERENCES principals(id);
      CREATE INDEX principals_parent ON principals(parent_id) WHERE parent_id IS NOT NULL;
    `,
  },
  {
    version: 153,
    name: 'work-holds',
    // A worker can set aside an item it can't do well (work.ts holdWork): out of the queue until held_until (the third time,
    // until the owner returns it), with its reason for the owner.
    sql: `
      ALTER TABLE work_items ADD COLUMN held_until TEXT;
      ALTER TABLE work_items ADD COLUMN hold_reason TEXT;
      ALTER TABLE work_items ADD COLUMN hold_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE work_items ADD COLUMN held_by TEXT;
    `,
  },
  {
    version: 154,
    name: 'hold-reasons-leave-with-the-queue',
    // A worker's reason for setting an item aside may quote what the item was given, and is shown only while the item waits.
    // Once it leaves the queue however (done, withdrawn, replaced, cancelled: every path, an evaluation case's included,
    // whose params may no longer name the records deletion looks for), the reason goes; the hold's count and who set it
    // aside stay for the record.
    sql: `
      UPDATE work_items SET hold_reason = NULL WHERE status <> 'pending' AND hold_reason IS NOT NULL;
      CREATE TRIGGER work_items_hold_reason_clear AFTER UPDATE OF status ON work_items
        WHEN NEW.status <> 'pending' AND NEW.hold_reason IS NOT NULL
      BEGIN
        UPDATE work_items SET hold_reason = NULL WHERE id = NEW.id;
      END;
    `,
  },
  {
    version: 155,
    name: 'voice-items-via',
    // The connection a voice item came in on (voice.ts writable): a dot or sub-bot named through it shares its hourly allowance.
    sql: `
      ALTER TABLE voice_items ADD COLUMN via TEXT;
      CREATE INDEX voice_items_via ON voice_items(via, created_at) WHERE via IS NOT NULL;
    `,
  },
  {
    version: 156,
    name: 'text-without-nul',
    // Records and versions holding a NUL character (records.ts withoutNul): SQLite's text functions stop at it, so what
    // followed was missing from work inputs, length checks and previews. Stored without it now, hashes to match (pending
    // work given the old text sees its inputs changed and is queued afresh). Ids read first, then each row on its own.
    sql: '',
    run: (db) => {
      const strip = (s: string) => s.replace(/\u0000/g, '');
      const nul = "instr(CAST(title AS BLOB), x'00') > 0 OR instr(CAST(body_md AS BLOB), x'00') > 0";
      const revs = (db.prepare(`SELECT id FROM revisions WHERE ${nul}`).all() as { id: string }[]).map((r) => r.id);
      for (const id of revs) {
        const r = db.prepare('SELECT title, body_md FROM revisions WHERE id = ?').get(id) as { title: string; body_md: string };
        const body = strip(r.body_md);
        db.prepare('UPDATE revisions SET title = ?, body_md = ?, body_sha256 = ? WHERE id = ?').run(strip(r.title), body, sha256hex(body), id);
      }
      const recs = (db.prepare(`SELECT id FROM records WHERE ${nul}`).all() as { id: string }[]).map((r) => r.id);
      for (const id of recs) {
        const r = db.prepare('SELECT title, body_md FROM records WHERE id = ?').get(id) as { title: string; body_md: string };
        const body = strip(r.body_md);
        db.prepare('UPDATE records SET title = ?, body_md = ?, body_sha256 = ? WHERE id = ?').run(strip(r.title), body, sha256hex(body), id);
        indexRecord(db, id);
      }
    },
  },
  {
    version: 157,
    name: 'references-after-nul-repair',
    // Text migration 156 repaired may name what a NUL had split (a record id, a TensorBank tool): every record's text and
    // every version is read again as the write paths read it (records.ts syncCitations, privateToolRule), add-only: cited
    // records become dependencies, missing ones an unresolved reason, a tool call private context. New citations take
    // their author's provenance (as migrations 149 and 150). A credential it joined is shown with the others in
    // Operations (redact:stored), the owner's to redact as always.
    sql: '',
    run: (db) => {
      backfillEscapedReferences(db, { everything: true });
      db.exec(CITATION_AUTHORS);
    },
  },
  {
    version: 158,
    name: 'nul-escape-references',
    // A reference split by a NUL written as an escape (rec_\u0000…, tensorbank_\u0000people in a tool's JSON) is read now
    // (textrefs.ts eachSpelling: every decoded spelling without NULs too). Stored text, people notes and commitments are
    // read again (add-only), new citations take their author's provenance, and migration 139 is applied again: originals
    // reread at the next start, and citations stored since migration 134 checked against releases (as migration 140 did).
    sql: '',
    run: (db) => {
      backfillEscapedReferences(db, { everything: true });
      db.exec(CITATION_AUTHORS);
      backfillEscapedNoteCites(db);
      rescanPrivateContext(db);
      db.exec(MIGRATIONS.find((m) => m.version === 139)!.sql);
    },
  },
  {
    version: 159,
    name: 'fts-plain-delete',
    sql: `
-- FTS5 secure-delete (migration 87) left words behind in the keyword index when a row was replaced twice in one
-- transaction (a long conversation re-indexed as it grew), and the daily integrity check then failed. Deletes
-- are plain again (deleting callers merge the index instead: indexer.ts dropDeletedWords), and the index is rebuilt
-- from its own stored text and merged, which drops what was left behind.
INSERT INTO search_fts (search_fts, rank) VALUES ('secure-delete', 0);
INSERT INTO search_fts (search_fts) VALUES ('rebuild');
INSERT INTO search_fts (search_fts) VALUES ('optimize');
`,
  },
  {
    version: 160,
    name: 'confirmation-is-not-a-change',
    // Confirming a record (or suggesting it) says nothing new about its text: what was written from it stays current. A
    // review change marks dependents stale only when it moves between standing, disputed and rejected (work.ts
    // reviewTrust), work fingerprints take the review state that way (FP_VERSION 5), and digest parts stand on their
    // slice and date alone (digests.ts partBasis). What was stored the old way and differs only by such a confirmation
    // moves on in place, and results made stale only by one are current again (trustFingerprints).
    sql: `
DROP TRIGGER records_review_changed;
CREATE TRIGGER records_review_changed AFTER UPDATE OF review_state ON records
WHEN (CASE WHEN old.review_state IN ('disputed', 'rejected') THEN old.review_state ELSE 'standing' END)
  IS NOT (CASE WHEN new.review_state IN ('disputed', 'rejected') THEN new.review_state ELSE 'standing' END) BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
`,
    run: (db) => trustFingerprints(db),
  },
  {
    version: 161,
    name: 'queue-under-new-rules',
    // Contradiction checks remember which records they compared (conflict_pairs: review.ts), and withdrawn work why
    // (cancel_reason). The queue is then looked at again under the rules since migration 159: checks given a record too
    // long to read whole, and work an earlier result already covers, are withdrawn with their reason; work set aside
    // under the old rules is returned to the queue (requeueUnderNewRules).
    sql: `
CREATE TABLE conflict_pairs (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  a_fp TEXT NOT NULL,
  b_fp TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (a, b)
);
CREATE INDEX conflict_pairs_b ON conflict_pairs(b);
ALTER TABLE work_items ADD COLUMN cancel_reason TEXT;
`,
    run: (db) => requeueUnderNewRules(db),
  },
  {
    version: 162,
    name: 'qc316-repairs',
    // QC316. (1) A record whose contradiction check was withdrawn is due again whatever its age (conflict_due:
    // review.ts conflictCheckDue): every record whose check was ever withdrawn is looked at once more, those of
    // migration 161 included (a check it withdrew as covered may have been covered by one withdrawn since). (2) Migration
    // 160's pass could clear a combined digest whose record changed, or a result citing a record stale through a source:
    // combined digests not written for their record as it is are stale again, and staleness is carried to everything
    // depending on a stale record (propagateStaleness, as the triggers would have). (3) A NUL splitting an entity or an
    // escape is read through (textrefs.ts eachSpelling): references read again as migration 158 did.
    sql: `
CREATE TABLE conflict_due (
  record_id TEXT PRIMARY KEY,
  since TEXT NOT NULL
);
INSERT OR IGNORE INTO conflict_due (record_id, since)
  SELECT json_extract(params, '$.record_id'), MAX(updated_at) FROM work_items
   WHERE task = 'conflicts' AND status = 'cancelled' AND json_valid(params) AND json_type(params, '$.record_id') = 'text'
   GROUP BY json_extract(params, '$.record_id');
`,
    run: (db) => {
      restaleCombinedDigests(db);
      propagateStaleness(db);
      MIGRATIONS.find((m) => m.version === 158)!.run!(db);
    },
  },
  {
    version: 163,
    name: 'stale-through-new-dependencies',
    // QC317. A dependency found after the fact (a citation a backfill or an original's rescan reads only now) on a record
    // already stale carries that staleness as a change would have when it happened: a derived record citing it goes stale,
    // a source passes it on to what depends on the source (edges_inherit_stale). Unresolved references are backfilled for
    // every live record and people notes and commitments keep missing ids, as the write paths do (QC317-1); then
    // staleness is carried over every dependency the backfills added, here and in banks that ran migration 162 before.
    sql: `
CREATE TRIGGER edges_inherit_stale AFTER INSERT ON edges
WHEN new.rel IN ('derived_from', 'cites') AND EXISTS (SELECT 1 FROM records WHERE id = new.dst_id AND stale = 1) BEGIN
  UPDATE records SET stale = 1 WHERE id = new.src_id AND stale = 0 AND (kind = 'derived' OR new.rel = 'derived_from');
${dependentsReached('new.src_id')}
END;
`,
    run: (db) => {
      MIGRATIONS.find((m) => m.version === 158)!.run!(db);
      propagateStaleness(db);
    },
  },
  {
    version: 164,
    name: 'confirmation-withdrawn-is-a-change',
    // QC319. Confirming a record changes nothing written from it, but withdrawing a confirmation does: a brief or answer
    // states a confirmed record's claims without "(unconfirmed)". The review trigger also fires when a record stops being
    // confirmed, and pending work remembers which inputs were confirmed (work.ts confirmationWithdrawn): those queued
    // before are taken as confirmed where their input is confirmed now.
    sql: `
DROP TRIGGER records_review_changed;
CREATE TRIGGER records_review_changed AFTER UPDATE OF review_state ON records
WHEN (CASE WHEN old.review_state IN ('disputed', 'rejected') THEN old.review_state ELSE 'standing' END)
  IS NOT (CASE WHEN new.review_state IN ('disputed', 'rejected') THEN new.review_state ELSE 'standing' END)
  OR (old.review_state = 'confirmed' AND new.review_state <> 'confirmed') BEGIN
${dependentsReached('new.id')}
  UPDATE nodes SET stale = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT node_id FROM node_members WHERE record_id = new.id);
END;
UPDATE work_items SET params = json_set(params, '$.confirmed_inputs', json((
    SELECT json_group_array(r.id) FROM json_each(work_items.input_record_ids) j JOIN records r ON r.id = j.value WHERE r.review_state = 'confirmed')))
  WHERE status = 'pending' AND json_valid(params)
    AND EXISTS (SELECT 1 FROM json_each(work_items.input_record_ids) j JOIN records r ON r.id = j.value WHERE r.review_state = 'confirmed');
`,
  },
  {
    version: 165,
    name: 'confirmations-withdrawn-before',
    // QC320. Confirmations withdrawn while migrations 160-163 took that as no change: what was written from the record
    // while it was confirmed is stale now, and work queued before the withdrawal is told it was confirmed (so it is
    // replaced, not accepted). (repairWithdrawnConfirmations)
    sql: '',
    run: (db) => repairWithdrawnConfirmations(db),
  },
  {
    version: 166,
    name: 'work-yield',
    // Build 2: data to learn from (yield.ts). Why work was set aside, as one of a few codes (work_items.hold_code, and
    // every hold in work_holds); whether a result found nothing (result_empty: a contradiction check none, a reading no
    // commitments); the owner's spot checks of AI results; what the cheap screens let through or skipped (screen_log);
    // and a worker's own note on a run (worker_notes). Holds and empty results so far are backfilled.
    sql: `
ALTER TABLE work_items ADD COLUMN hold_code TEXT;
ALTER TABLE work_items ADD COLUMN result_empty INTEGER;
CREATE TABLE work_holds (
  id INTEGER PRIMARY KEY,
  work_item_id TEXT NOT NULL,
  task TEXT NOT NULL,
  principal_id TEXT,
  code TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX work_holds_at ON work_holds(at);
CREATE TABLE spot_checks (
  id INTEGER PRIMARY KEY,
  record_id TEXT NOT NULL,
  task TEXT,
  principal_id TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('right', 'wrong', 'skip')),
  at TEXT NOT NULL
);
CREATE INDEX spot_checks_record ON spot_checks(record_id);
CREATE INDEX spot_checks_at ON spot_checks(at);
CREATE TABLE screen_log (
  id INTEGER PRIMARY KEY,
  task TEXT NOT NULL,
  record_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('skipped', 'audit')),
  at TEXT NOT NULL
);
CREATE INDEX screen_log_at ON screen_log(at);
CREATE TABLE worker_notes (
  id INTEGER PRIMARY KEY,
  principal_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX worker_notes_at ON worker_notes(at);
CREATE INDEX work_items_task_status ON work_items(task, status);
UPDATE work_items SET result_empty = (SELECT CASE WHEN r.title LIKE 'No contradictions%' THEN 1 ELSE 0 END FROM records r WHERE r.id = work_items.result_record_id)
  WHERE task = 'conflicts' AND status = 'done' AND result_record_id IS NOT NULL;
UPDATE work_items SET result_empty = CASE WHEN EXISTS (SELECT 1 FROM commitments c WHERE c.result_record_id = work_items.result_record_id) THEN 0
    WHEN EXISTS (SELECT 1 FROM records r WHERE r.id = work_items.result_record_id AND r.title LIKE 'No commitments%') THEN 1 ELSE NULL END
  WHERE task = 'commitments' AND status = 'done' AND result_record_id IS NOT NULL;
INSERT INTO work_holds (work_item_id, task, principal_id, code, at)
  SELECT a.target, COALESCE(CASE WHEN json_valid(a.detail) THEN json_extract(a.detail, '$.task') END, w.task, 'unknown'), a.actor, 'other', a.at
    FROM audit_log a LEFT JOIN work_items w ON w.id = a.target WHERE a.action = 'work.hold' AND a.outcome = 'ok' AND a.target IS NOT NULL;
`,
    run: (db) => {
      // Holds so far: coded from the reason given, where it is still kept.
      for (const w of db.prepare('SELECT id, hold_reason FROM work_items WHERE hold_reason IS NOT NULL').all() as { id: string; hold_reason: string }[]) {
        const code = holdCodeOf(w.hold_reason);
        db.prepare('UPDATE work_items SET hold_code = ? WHERE id = ?').run(code, w.id);
        db.prepare('UPDATE work_holds SET code = ? WHERE work_item_id = ?').run(code, w.id);
      }
    },
  },
  {
    version: 167,
    name: 'qc321-repairs',
    // QC321. Migration 165's repair again, now also for results submitted after a withdrawal from work queued before it.
    // Commitment readings that found people but no commitments were counted as finding nothing (result_empty): those
    // with people mentions from them are counted again.
    sql: `
UPDATE work_items SET result_empty = 0
  WHERE task = 'commitments' AND result_empty = 1 AND result_record_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM entity_mentions m WHERE m.record_id = json_extract(work_items.params, '$.record_id') AND m.result_record_id = work_items.result_record_id);
`,
    run: (db) => void repairWithdrawnConfirmations(db),
  },
  {
    version: 168,
    name: 'qc322-repairs',
    // QC322, for what was written before QC321's rules. (1) Bot index updates: each stored update's dependencies become
    // its own plus those of the index it updated (repairIndexUpdates); pending update requests are asked for again.
    // (2) Worker notes written while a record since purged existed are removed, as purges now do. (3) Records the
    // commitments screen skipped before it looked for people are looked at again (their basis marked as screened by the
    // old screen). (4) A commitments reading counted as finding nothing before readings recorded it themselves (migration
    // 166's backfill) can't be told from one that found only people: its count is unknown (NULL), not empty.
    sql: `
UPDATE work_items SET status = 'cancelled', cancel_reason = 'replaced', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task = 'bot-index' AND status = 'pending' AND json_valid(params) AND json_extract(params, '$.mode') = 'update';
UPDATE worker_notes SET summary = 'Removed with a deleted record.'
  WHERE summary <> 'Removed with a deleted record.'
    AND EXISTS (SELECT 1 FROM deletions d JOIN records r ON r.id = d.record_id WHERE d.status = 'done' AND worker_notes.at >= r.created_at);
UPDATE commitment_runs SET basis = 'screened:1:' || basis
  WHERE result_record_id IS NULL AND basis NOT LIKE 'screened:%'
    AND record_id IN (SELECT record_id FROM screen_log WHERE task = 'commitments' AND outcome = 'skipped');
UPDATE work_items SET result_empty = NULL
  WHERE task = 'commitments' AND result_empty = 1
    AND completed_at < (SELECT applied_at FROM schema_migrations WHERE version = 166);
`,
    run: (db) => void repairIndexUpdates(db),
  },
  {
    version: 169,
    name: 'note-deps-and-cancel-time',
    // QC323. A worker's note on a run keeps the records the run worked from (deps), so one quoting a record purged since
    // is cleared with it (deletion.ts) and one sent after it went is refused (yield.ts reportRun). Withdrawn work keeps
    // when it was withdrawn (cancelled_at, set by a trigger wherever it happens), so the yield report counts it in its
    // period however often the item is touched later; work withdrawn before keeps its last change as that time.
    sql: `
ALTER TABLE worker_notes ADD COLUMN deps TEXT;
ALTER TABLE work_items ADD COLUMN cancelled_at TEXT;
UPDATE work_items SET cancelled_at = updated_at WHERE status = 'cancelled';
CREATE TRIGGER work_items_cancelled_at AFTER UPDATE OF status ON work_items
WHEN new.status = 'cancelled' AND old.status IS NOT 'cancelled' BEGIN
  UPDATE work_items SET cancelled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.id;
END;
CREATE INDEX work_items_cancelled_at ON work_items(cancelled_at) WHERE cancelled_at IS NOT NULL;
`,
  },
  {
    version: 170,
    name: 'pending-work-by-record',
    // Build 3: the schedules ask, for every candidate record each hour, whether work for it is already pending (by task
    // and params.record_id): answered from an index of pending work instead of a scan of the whole queue.
    sql: `
CREATE INDEX work_items_pending_record ON work_items(task, json_extract(params, '$.record_id')) WHERE status = 'pending';
`,
  },
  {
    version: 171,
    name: 'build4-decisions',
    // Build 4. When each connection last read the tool list (toolsrev.ts). The owner's decision on each project name a
    // source brought (projects.ts newProjectNames: a new project, or another name for one): every name already in use
    // counts as decided (kept), so only names arriving from now on are asked about. Pairs of people or organizations the
    // owner said are not the same (people.ts duplicateCandidates).
    sql: `
CREATE TABLE connection_tools (
  principal_id TEXT PRIMARY KEY,
  listed_at TEXT NOT NULL
);
CREATE TABLE project_reviews (
  name_folded TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('kept', 'merged')),
  into_project TEXT,
  decided_at TEXT NOT NULL
);
INSERT OR IGNORE INTO project_reviews (name_folded, name, decision, decided_at)
  SELECT tb_fold(project), MAX(project), 'kept', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records WHERE project IS NOT NULL GROUP BY tb_fold(project);
INSERT OR IGNORE INTO project_reviews (name_folded, name, decision, decided_at)
  SELECT alias_folded, alias, 'kept', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM project_aliases;
CREATE TABLE entity_not_duplicates (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (a, b)
);
`,
  },
  {
    version: 172,
    name: 'claude-code-is-an-assistant',
    // Once claude.ai joined the metadata hosts (Claude Code's sign-in), a connection made by any metadata client but
    // Codex was taken for a ChatGPT one (principals.ts principalKindForClient). One made only by a client other than
    // ChatGPT itself is an assistant connection, as Codex's is; one ChatGPT ever signed in as stays ChatGPT.
    sql: `
UPDATE principals SET kind = 'assistant', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE kind = 'chatgpt'
   AND id IN (SELECT principal_id FROM oauth_tokens)
   AND id NOT IN (SELECT principal_id FROM oauth_tokens WHERE client_id LIKE 'https://chatgpt.com/%' AND client_id NOT LIKE 'https://chatgpt.com/oauth/codex/%');
`,
  },
  {
    version: 173,
    name: 'model-lab',
    // Model Lab (lab.ts). When each connection was last handed each pending item and how much it was given
    // (work_handouts), so an accepted result records how long it took (work_metrics: per accepted result, the model and
    // effort the worker reported, seconds from hand-out to submission, characters in and out, rejections before). Token
    // use a PC worker reports for a whole run of Claude Code or Codex (worker_usage), shared among the results it
    // submitted then. Trials (lab_trials, lab_outputs): recent finished work done again by another model (through
    // OpenRouter, or by one chosen connection), compared blind with what was produced in use. And the OpenRouter ledger
    // by work item (CQ364-1), which the metrics read per item.
    sql: `
CREATE TABLE work_handouts (
  work_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  at TEXT NOT NULL,
  chars INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (work_id, principal_id)
);
CREATE TABLE work_metrics (
  work_id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  eval INTEGER NOT NULL DEFAULT 0,
  principal_id TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT,
  handed_at TEXT,
  submitted_at TEXT NOT NULL,
  seconds REAL,
  input_chars INTEGER,
  output_chars INTEGER NOT NULL DEFAULT 0,
  rejections INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX work_metrics_at ON work_metrics(submitted_at);
CREATE INDEX work_metrics_principal ON work_metrics(principal_id, submitted_at);
CREATE TABLE worker_usage (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex')),
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX worker_usage_principal ON worker_usage(principal_id, ended_at);
CREATE TABLE lab_trials (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('openrouter', 'worker')),
  model TEXT,
  effort TEXT,
  worker_id TEXT NOT NULL,
  label TEXT,
  playbook_version INTEGER NOT NULL,
  playbook_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'cancelled')),
  last_error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX lab_trials_created ON lab_trials(created_at);
CREATE TABLE lab_outputs (
  trial_id TEXT NOT NULL REFERENCES lab_trials(id) ON DELETE CASCADE,
  source_work_id TEXT NOT NULL,
  baseline_record_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  a_side TEXT NOT NULL CHECK (a_side IN ('baseline', 'challenger')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'withdrawn')),
  output TEXT,
  model TEXT,
  seconds REAL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cost_usd REAL,
  submitted_at TEXT,
  pick TEXT CHECK (pick IN ('baseline', 'challenger', 'same')),
  note TEXT,
  decided_at TEXT,
  PRIMARY KEY (trial_id, source_work_id)
);
CREATE UNIQUE INDEX lab_outputs_work ON lab_outputs(work_id);
CREATE INDEX lab_outputs_baseline ON lab_outputs(baseline_record_id);
CREATE INDEX openrouter_calls_work ON openrouter_calls(work_id) WHERE work_id IS NOT NULL;
`,
  },
  {
    version: 174,
    name: 'model-lab-qc368',
    // QC368. A trial keeps the version of the result in use it compares with (its revision when the trial began), so
    // an edit since never changes a comparison (or a verdict on it); trials made before compare with the record as it is.
    // Each OpenRouter call keeps how long it took, so a trial item's time and cost are those of every call made for it.
    // Results' metrics measure what they wrote as their title and text (as shown), like a trial's sides.
    sql: `
ALTER TABLE lab_outputs ADD COLUMN baseline_revision_id TEXT;
ALTER TABLE openrouter_calls ADD COLUMN seconds REAL;
`,
  },
  {
    version: 175,
    name: 'model-lab-qc369',
    // QC369-5. Trials made before migration 174 compare with the version of their result in use that was current when
    // the trial began (its latest revision made by then); one with no such version is withdrawn, keeping nothing (its
    // pending work cancelled), since what it would compare with can no longer be told apart from later edits.
    sql: `
UPDATE lab_outputs SET baseline_revision_id = (
  SELECT v.id FROM revisions v JOIN lab_trials t ON t.id = lab_outputs.trial_id
  WHERE v.record_id = lab_outputs.baseline_record_id AND v.applied = 1 AND v.created_at <= t.created_at
  ORDER BY v.seq DESC LIMIT 1
) WHERE baseline_revision_id IS NULL;
UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE status = 'pending' AND id IN (SELECT work_id FROM lab_outputs WHERE baseline_revision_id IS NULL);
UPDATE lab_outputs SET status = 'withdrawn', output = NULL, pick = NULL, note = NULL, decided_at = NULL WHERE baseline_revision_id IS NULL;
`,
  },
  {
    version: 176,
    name: 'model-lab-qc371',
    // QC371-6. A worker run stopped at its time limit still reports what its agent had finished, marked partial: what
    // its results used is at least that.
    sql: `ALTER TABLE worker_usage ADD COLUMN partial INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 177,
    name: 'doc-press',
    // Doc Press (docpress.ts): documents kept up to date with a GitHub repository. A press: the document (its version in
    // use, a record), the repository, branch and commit that version is up to date with, when it presses (each release,
    // each tag, or when asked) and which changed files it reads. A run: one release pressed, from the version it changes
    // (from_record_id) to a proposed version, with the release record, its commits and named numbers (what an edit may
    // rest on), the work item, the change brief, and the owner's decision.
    sql: `
CREATE TABLE doc_presses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT NOT NULL,
  doc_path TEXT,
  branch TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('release', 'tag', 'manual')),
  include TEXT NOT NULL DEFAULT '[]',
  exclude TEXT NOT NULL DEFAULT '[]',
  project TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  current_record_id TEXT,
  current_version INTEGER NOT NULL DEFAULT 1,
  base_ref TEXT NOT NULL,
  base_label TEXT NOT NULL,
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE doc_press_runs (
  id TEXT PRIMARY KEY,
  press_id TEXT NOT NULL REFERENCES doc_presses(id) ON DELETE CASCADE,
  from_record_id TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  base_label TEXT NOT NULL,
  head_ref TEXT NOT NULL,
  head_label TEXT NOT NULL,
  commits TEXT NOT NULL DEFAULT '[]',
  numbers TEXT NOT NULL DEFAULT '[]',
  release_record_id TEXT,
  work_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'proposed', 'accepted', 'rejected', 'nochange', 'withdrawn')),
  version INTEGER,
  version_record_id TEXT,
  brief_record_id TEXT,
  changes TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX doc_press_runs_press ON doc_press_runs(press_id, created_at);
CREATE INDEX doc_press_runs_work ON doc_press_runs(work_id) WHERE work_id IS NOT NULL;
`,
  },
  {
    version: 178,
    name: 'doc-press-qc373',
    // QC373-7. A run keeps the revision of the version in use its proposal was written from: accepting it while that
    // version has been edited since would lose the edit, so it is refused. Runs made before keep none (checked by record
    // only, as before).
    sql: `ALTER TABLE doc_press_runs ADD COLUMN from_revision_id TEXT;`,
  },
  {
    version: 179,
    name: 'doc-press-qc374',
    // QC374-2. A proposal made before migration 178 kept no revision of the version it was written from, so whether
    // that version was edited since can't be told: it is withdrawn (its proposed version archived), and pressing again
    // writes a new one. Pending runs need nothing: their revision is taken when their proposal is written.
    sql: `
UPDATE records SET lifecycle_state = 'archived', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE lifecycle_state = 'active' AND id IN (SELECT version_record_id FROM doc_press_runs WHERE status = 'proposed' AND from_revision_id IS NULL);
UPDATE doc_press_runs SET status = 'withdrawn', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'proposed' AND from_revision_id IS NULL;
`,
  },
  {
    version: 180,
    name: 'doc-press-qc378',
    // QC378-2. A proposal rejected before QC377-3 was only archived: it and its change brief are marked rejected as the
    // owner judged them (kept as history at the time of the decision), so neither is found in search nor written into
    // briefs, and a proposal still active is archived.
    sql: `
CREATE TEMP TABLE qc378_rejected AS
  SELECT x.id AS record_id, MIN(COALESCE(d.decided_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) AS at
  FROM doc_press_runs d JOIN records x ON x.id IN (d.version_record_id, d.brief_record_id)
  WHERE d.status = 'rejected' AND x.review_state != 'rejected' AND x.lifecycle_state NOT IN ('deleted', 'deletion_pending')
  GROUP BY x.id;
INSERT INTO review_events (record_id, state, at) SELECT record_id, 'rejected', at FROM qc378_rejected;
UPDATE records SET review_state = 'rejected', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT record_id FROM qc378_rejected);
UPDATE records SET lifecycle_state = 'archived', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE lifecycle_state = 'active' AND id IN (SELECT version_record_id FROM doc_press_runs WHERE status = 'rejected');
DROP TABLE qc378_rejected;
`,
  },
  {
    version: 181,
    name: 'doc-press-qc382',
    // QC382-1, for what was stored before QC381-1. Doc Press work queued with a press name naming a record is withdrawn
    // (its run then withdrawn too), and every Doc Press record cites what its text, or any of its revisions, names.
    sql: '',
    run: (db) => repairDocPressNames(db),
  },
  {
    version: 182,
    name: 'scheduler',
    // One scheduler for everything time-based (scheduler.ts): the schedules (the built-in ones are made as the service
    // starts), each run and what became of it, and every wake sent to an agent with each attempt (wake.ts).
    sql: `
CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  system INTEGER NOT NULL DEFAULT 0,
  rule TEXT NOT NULL,
  time_zone TEXT,
  missed TEXT NOT NULL DEFAULT 'catchup' CHECK (missed IN ('catchup', 'skip')),
  jitter_sec INTEGER NOT NULL DEFAULT 0,
  quiet INTEGER NOT NULL DEFAULT 0,
  runs_per_day INTEGER,
  items_per_run INTEGER,
  principal_id TEXT REFERENCES principals(id) ON DELETE CASCADE,
  route TEXT,
  only_if_pending INTEGER NOT NULL DEFAULT 1,
  no_show_minutes INTEGER NOT NULL DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_due_at TEXT,
  next_run_at TEXT,
  last_run_at TEXT,
  last_state TEXT,
  lease_until TEXT,
  lease_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX schedules_next ON schedules (enabled, next_run_at);
CREATE TABLE schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  due_at TEXT NOT NULL,
  at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'sent', 'delivered', 'waiting', 'started', 'finished', 'failed', 'no_show', 'skipped', 'stopped')),
  detail TEXT,
  caught_up INTEGER NOT NULL DEFAULT 0,
  principal_id TEXT,
  wake_id TEXT,
  items_cap INTEGER,
  items_handed INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  last_activity_at TEXT,
  finished_at TEXT,
  blocks_until TEXT
);
CREATE INDEX schedule_runs_schedule ON schedule_runs (schedule_id, at);
CREATE INDEX schedule_runs_open ON schedule_runs (principal_id, state);
CREATE TABLE wake_deliveries (
  id TEXT PRIMARY KEY,
  wake_id TEXT NOT NULL,
  route TEXT NOT NULL,
  route_ref TEXT,
  principal_id TEXT,
  run_id TEXT,
  reason TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  at TEXT NOT NULL,
  status TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('delivered', 'failed', 'retrying', 'gave_up', 'not_sent')),
  error TEXT,
  next_attempt_at TEXT,
  payload TEXT
);
CREATE INDEX wake_deliveries_wake ON wake_deliveries (wake_id, attempt);
CREATE INDEX wake_deliveries_retry ON wake_deliveries (outcome, next_attempt_at);
CREATE INDEX wake_deliveries_at ON wake_deliveries (at);
`,
  },
  {
    version: 183,
    name: 'scheduler-qc383',
    // QC383. A run knows the work it handed out (results are counted against that, not everything the connection did:
    // QC383-12) and when its wake was delivered (QC383-13); a schedule its latest run (QC383-14). An attempt is recorded
    // before it is sent, with a claim that runs out, so one the service stopped in the middle of is tried again, and a
    // wake no longer wanted is cancelled (QC383-2, QC383-5).
    sql: `
CREATE TABLE schedule_run_items (
  run_id TEXT NOT NULL REFERENCES schedule_runs(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, work_id)
);
CREATE INDEX schedule_run_items_work ON schedule_run_items (work_id);
ALTER TABLE schedule_runs ADD COLUMN delivered_at TEXT;
ALTER TABLE schedules ADD COLUMN last_run_id TEXT;
CREATE TABLE wake_deliveries_v2 (
  id TEXT PRIMARY KEY,
  wake_id TEXT NOT NULL,
  route TEXT NOT NULL,
  route_ref TEXT,
  principal_id TEXT,
  run_id TEXT,
  reason TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  at TEXT NOT NULL,
  status TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('sending', 'delivered', 'failed', 'retrying', 'gave_up', 'not_sent', 'cancelled')),
  error TEXT,
  next_attempt_at TEXT,
  lease_until TEXT,
  payload TEXT
);
INSERT INTO wake_deliveries_v2 (id, wake_id, route, route_ref, principal_id, run_id, reason, attempt, at, status, outcome, error, next_attempt_at, payload)
  SELECT id, wake_id, route, route_ref, principal_id, run_id, reason, attempt, at, status, outcome, error, next_attempt_at, payload FROM wake_deliveries;
DROP TABLE wake_deliveries;
ALTER TABLE wake_deliveries_v2 RENAME TO wake_deliveries;
CREATE INDEX wake_deliveries_wake ON wake_deliveries (wake_id, attempt);
CREATE INDEX wake_deliveries_retry ON wake_deliveries (outcome, next_attempt_at);
CREATE INDEX wake_deliveries_at ON wake_deliveries (at);
UPDATE schedules SET last_run_id = (SELECT r.id FROM schedule_runs r WHERE r.schedule_id = schedules.id ORDER BY r.at DESC, r.rowid DESC LIMIT 1);
UPDATE schedule_runs SET delivered_at = at WHERE state IN ('delivered', 'started', 'finished') AND delivered_at IS NULL AND wake_id IS NOT NULL;
`,
  },
  {
    version: 184,
    name: 'mcp-events',
    // MCP Events (events.ts): subscriptions an app or bot makes through the MCP endpoint (its callback address and
    // signing secret sealed), and the callback addresses that answered the challenge (by hash).
    sql: `
CREATE TABLE event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  via_principal_id TEXT REFERENCES principals(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  url_sealed TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  secret_sealed TEXT NOT NULL,
  prev_secret_sealed TEXT,
  prev_until TEXT,
  ttl_ms INTEGER NOT NULL,
  refresh_before TEXT NOT NULL,
  verified_at TEXT,
  state TEXT NOT NULL DEFAULT '{}',
  lease_until TEXT,
  last_sent_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX event_subscriptions_principal ON event_subscriptions (principal_id, name);
CREATE TABLE event_verifications (
  url_hash TEXT PRIMARY KEY,
  verified_at TEXT NOT NULL
);
`,
  },
  {
    version: 185,
    name: 'mcp-events-qc384',
    // QC384-2: a subscription lives only while the sign-in it was made with does (its OAuth token family). One made
    // before knows no sign-in, so it goes (the app subscribes again); and a verification now binds the secret too
    // (QC384-9), so earlier ones go. Their deliveries still to come are called off.
    sql: `
ALTER TABLE event_subscriptions ADD COLUMN family_id TEXT;
UPDATE wake_deliveries SET outcome = 'cancelled', error = 'The subscription was made before sign-ins were kept with it; subscribe again.', next_attempt_at = NULL, lease_until = NULL
  WHERE route = 'mcp-events' AND outcome IN ('retrying', 'sending');
DELETE FROM event_subscriptions;
DELETE FROM event_verifications;
`,
  },
  {
    version: 186,
    name: 'wake-routes',
    // Build A3: a work trigger is one of several kinds of wake target (a webhook, signed GitHub-style, the Standard
    // Webhooks way, Hermes's way or not at all; a ChatGPT workspace agent's API trigger; a Claude Code routine), with
    // its non-secret settings, and when it was last seen answering (live-verified).
    sql: `
ALTER TABLE work_triggers ADD COLUMN kind TEXT NOT NULL DEFAULT 'webhook';
ALTER TABLE work_triggers ADD COLUMN signing TEXT NOT NULL DEFAULT 'github';
ALTER TABLE work_triggers ADD COLUMN config TEXT NOT NULL DEFAULT '{}';
ALTER TABLE work_triggers ADD COLUMN verified_at TEXT;
UPDATE work_triggers SET signing = 'none' WHERE secret_sealed IS NULL;
`,
  },
  {
    version: 187,
    name: 'provided',
    // Build F (provided.ts): what each app or bot was given, call by call (a search, a fetch, a context pack), so the
    // owner can see which records an answer could have drawn on.
    sql: `
CREATE TABLE provided_calls (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  via TEXT,
  tool TEXT NOT NULL,
  ask TEXT,
  items INTEGER NOT NULL
);
CREATE INDEX provided_calls_principal ON provided_calls (principal_id, at);
CREATE INDEX provided_calls_at ON provided_calls (at);
CREATE TABLE provided_items (
  call_id TEXT NOT NULL REFERENCES provided_calls(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (call_id, record_id)
);
CREATE INDEX provided_items_record ON provided_items (record_id);
`,
  },
  {
    version: 188,
    name: 'handoffs',
    // Build C (handoffs.ts): a piece of work handed from one agent (or the owner) to another, with its goal, open
    // questions, scope and the records it rests on, each pinned at the version it was handed over at.
    sql: `
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY,
  from_principal_id TEXT,
  to_principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  questions TEXT NOT NULL DEFAULT '[]',
  project TEXT,
  record_ids TEXT NOT NULL DEFAULT '[]',
  pins TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('open', 'taken', 'closed')),
  supersedes TEXT,
  created_at TEXT NOT NULL,
  taken_at TEXT,
  closed_at TEXT
);
CREATE INDEX handoffs_to ON handoffs (to_principal_id, status, created_at);
CREATE INDEX handoffs_from ON handoffs (from_principal_id, created_at);
`,
  },
  {
    version: 189,
    name: 'handoffs-qc388',
    // QC388-3: the handoff tools answer with private context no citation bounds (textrefs.ts UNCITED_TOOLS): a session
    // already collected that names them is owner-only and private context, as one collected from now is. QC388-7: the
    // connection a handoff came through (a dot or sub-bot's), so creation is counted per connection.
    sql: `
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT r.id, t.tag, 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM records r JOIN (SELECT 'owner-only' AS tag UNION ALL SELECT 'uncited-private') t
  WHERE r.lifecycle_state <> 'deleted' AND (
    instr(r.title || char(10) || r.body_md, 'tensorbank_handoff') > 0
    OR EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND instr(v.title || char(10) || v.body_md, 'tensorbank_handoff') > 0))
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source';
ALTER TABLE handoffs ADD COLUMN via_principal_id TEXT;
`,
  },
  {
    version: 190,
    name: 'handoffs-qc389',
    // QC389-1: migration 189 matched only the plain name; stored text is read again for every spelling (rescanPrivateContext,
    // which moves the version of a record it tags) and originals are read again at the next start. QC389-3: a record
    // migration 189 tagged kept its version, so an editor opened before it could save over the tag's protection: the
    // version of every record naming a handoff tool that carries the rule moves. QC389 CQ-1: the hourly quota's lookup.
    sql: `
UPDATE records SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM record_tags t WHERE t.record_id = records.id AND t.tag = 'uncited-private' AND t.origin = 'rule')
    AND (instr(lower(title || char(10) || body_md), 'handoff') > 0
      OR EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = records.id AND instr(lower(v.title || char(10) || v.body_md), 'handoff') > 0));
DELETE FROM original_citation_scans;
CREATE INDEX handoffs_via ON handoffs (COALESCE(via_principal_id, from_principal_id), created_at);
`,
    run: (db) => rescanPrivateContext(db),
  },
  {
    version: 191,
    name: 'living-briefs',
    // J (docs/briefs.md): once the owner has accepted a project's brief, a newer one waits for them (pending_record_id,
    // written from pending_basis) while the accepted one stays current; bots read the accepted one unless the owner
    // lets them read the newest (setting briefs.bots_read). A rejected pending brief's basis is kept (rejected_basis),
    // so the same inputs aren't written up again. changed_at and pending_at: when each last changed (brief.changed).
    // A brief the owner had already confirmed counts as accepted.
    sql: `
ALTER TABLE briefs ADD COLUMN accepted_at TEXT;
ALTER TABLE briefs ADD COLUMN pending_record_id TEXT REFERENCES records(id) ON DELETE SET NULL;
ALTER TABLE briefs ADD COLUMN pending_basis TEXT;
ALTER TABLE briefs ADD COLUMN pending_at TEXT;
ALTER TABLE briefs ADD COLUMN rejected_basis TEXT;
ALTER TABLE briefs ADD COLUMN changed_at TEXT;
UPDATE briefs SET changed_at = updated_at,
  accepted_at = (SELECT COALESCE(r.verified_at, r.updated_at) FROM records r WHERE r.id = briefs.brief_record_id AND r.review_state = 'confirmed');
CREATE INDEX briefs_pending ON briefs (pending_record_id) WHERE pending_record_id IS NOT NULL;
`,
  },
  {
    version: 192,
    name: 'brief-proposals',
    // QC390-1: a brief written while the project's brief is accepted is held from bots by its own row here, not by the
    // project's pending pointer, so it stays held when a newer one replaces it, a merge orphans it, or it is archived:
    // waiting (bots may read it only if the owner lets them read the newest), accepted (released: the owner accepted it
    // and it became current), rejected or retired (replaced, set aside, or left by its project; never released).
    // CQ390-2: the current brief is looked up by its record too.
    sql: `
CREATE TABLE brief_proposals (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'accepted', 'rejected', 'retired')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
INSERT OR IGNORE INTO brief_proposals (record_id, state, created_at)
  SELECT pending_record_id, 'waiting', COALESCE(pending_at, updated_at) FROM briefs WHERE pending_record_id IS NOT NULL;
CREATE INDEX briefs_current ON briefs (brief_record_id);
`,
  },
  {
    version: 193,
    name: 'brief-review-repairs',
    // QC391-3: whether a project's briefs need the owner's review is the project's own (brief_review), not inferred from
    // whether its current brief is accepted, so a restore of a bank from before can't drop it (restore.ts
    // reconcileBriefs). QC391-1: a brief written since migration 191 that is no project's current brief and has no hold
    // may have been a waiting brief replaced before migration 192: held as retired (released only by the owner
    // accepting a brief as current, which never applies to these). CQ391-2: a record is one project's current or
    // waiting brief, never two.
    sql: `
CREATE TABLE brief_review (
  project_folded TEXT PRIMARY KEY,
  since TEXT NOT NULL
);
INSERT OR IGNORE INTO brief_review (project_folded, since) SELECT project_folded, accepted_at FROM briefs WHERE accepted_at IS NOT NULL;
INSERT OR IGNORE INTO brief_proposals (record_id, state, created_at, decided_at)
  SELECT r.id, 'retired', r.created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM records r
  WHERE r.type = 'brief' AND r.created_at >= COALESCE((SELECT applied_at FROM schema_migrations WHERE version = 191), '9999')
    AND NOT EXISTS (SELECT 1 FROM briefs b WHERE b.brief_record_id = r.id OR b.pending_record_id = r.id);
DROP INDEX briefs_current;
CREATE UNIQUE INDEX briefs_current ON briefs (brief_record_id);
DROP INDEX briefs_pending;
CREATE UNIQUE INDEX briefs_pending ON briefs (pending_record_id) WHERE pending_record_id IS NOT NULL;
`,
  },
  {
    version: 194,
    name: 'enrichments-by-record',
    // CQ392-1: the work that wrote a record (dependents.ts producers), its newest enrichment, looked up by record.
    sql: `
CREATE INDEX IF NOT EXISTS enrichments_record ON enrichments (record_id, created_at);
`,
  },
  {
    version: 195,
    name: 'no-refresh-references',
    // QC393-1: a refresh queued by an earlier version named the record it refreshed (refreshed_from), which a worker
    // must never be given (work.ts strips it at hand-out too).
    sql: `
UPDATE work_items SET params = json_remove(params, '$.refreshed_from') WHERE params IS NOT NULL AND json_extract(params, '$.refreshed_from') IS NOT NULL;
`,
  },
  {
    version: 196,
    name: 'lessons',
    // D (docs/lessons.md): the owner's corrections of what AI and bots wrote, what ChatGPT proposes to learn from them,
    // and what the owner adopted. A correction keeps only the words the owner added (never what they removed: it may
    // be what they took out on purpose). A proposal is never adopted but by the owner; one adopted is a record, and one
    // scoped to a bot is read by that bot (and its sub-bots) only, of all bots (agents.ts).
    sql: `
CREATE TABLE corrections (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('edit', 'external')),
  record_id TEXT REFERENCES records(id) ON DELETE CASCADE,
  author_principal_id TEXT,
  added_text TEXT NOT NULL,
  removed_lines INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'queued', 'done', 'muted', 'skipped')),
  work_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX corrections_status ON corrections (status, created_at);
CREATE INDEX corrections_record ON corrections (record_id);
CREATE TABLE memory_proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'instruction')),
  text TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('everywhere', 'project', 'agent')),
  scope_value TEXT,
  dedupe_key TEXT NOT NULL,
  evidence TEXT NOT NULL,
  corrections TEXT NOT NULL,
  times INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'pending', 'adopted', 'declined')),
  from_work_id TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT,
  decided_at TEXT,
  adopted_record_id TEXT REFERENCES records(id) ON DELETE SET NULL
);
CREATE INDEX memory_proposals_status ON memory_proposals (status, created_at);
CREATE INDEX memory_proposals_key ON memory_proposals (dedupe_key);
CREATE TABLE lesson_mutes (
  principal_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
CREATE TABLE lesson_scopes (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL
);
`,
  },
  {
    version: 197,
    name: 'lesson-dependencies',
    // QC394-5, CQ394-2: what a proposed lesson rests on is every record of the batch it was learned from, whatever it
    // cites (a worker chooses its citations; it was given them all): kept here, indexed, for deletion and for the record
    // it becomes. CQ394-3: the day's release and the waiting order. QC394-10: a correction must name its record.
    sql: `
CREATE TABLE proposal_deps (
  proposal_id TEXT NOT NULL REFERENCES memory_proposals(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  PRIMARY KEY (proposal_id, record_id)
);
CREATE INDEX proposal_deps_record ON proposal_deps (record_id);
INSERT OR IGNORE INTO proposal_deps (proposal_id, record_id) SELECT p.id, j.value FROM memory_proposals p, json_each(p.evidence) j;
CREATE INDEX memory_proposals_released ON memory_proposals (released_at) WHERE released_at IS NOT NULL;
CREATE INDEX memory_proposals_waiting ON memory_proposals (status, times DESC, created_at);
UPDATE corrections SET status = 'skipped' WHERE record_id IS NULL AND status IN ('pending', 'queued');
`,
  },
  {
    version: 198,
    name: 'lesson-repairs',
    // QC395. (4) Learn results written before results were kept the owner's are made so (owner-only, as a rule), found by
    // the work that wrote them. (3) A proposal rests on every record of every batch it came from: its first batch's
    // inputs and those of its corrections' batches (not only what it cited); one whose first batch is gone is set
    // aside (declined: it can't be shown to rest on what it did). (1) An adopted lesson cites every record it rests on,
    // so who may read it follows them (lineage). (5) A batch still waiting is withdrawn, its corrections queued again
    // (lessons.ts scheduleLessons keeps each to what its record still says).
    sql: `
INSERT INTO record_tags (record_id, tag, origin, created_at)
  SELECT DISTINCT w.result_record_id, 'owner-only', 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM work_items w
  WHERE w.task = 'learn' AND w.result_record_id IS NOT NULL AND EXISTS (SELECT 1 FROM records r WHERE r.id = w.result_record_id)
ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule';
INSERT OR IGNORE INTO proposal_deps (proposal_id, record_id)
  SELECT p.id, j.value FROM memory_proposals p JOIN work_items w ON w.id = p.from_work_id, json_each(w.input_record_ids) j;
INSERT OR IGNORE INTO proposal_deps (proposal_id, record_id)
  SELECT p.id, j.value FROM memory_proposals p, json_each(p.corrections) c JOIN corrections k ON k.id = c.value JOIN work_items w ON w.id = k.work_id, json_each(w.input_record_ids) j;
UPDATE memory_proposals SET status = 'declined', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE status IN ('waiting', 'pending') AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.id = memory_proposals.from_work_id);
UPDATE corrections SET status = 'pending', work_id = NULL
  WHERE status = 'queued' AND work_id IN (SELECT id FROM work_items WHERE task = 'learn' AND status = 'pending');
UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', params = json_set(COALESCE(params, '{}'), '$.corrections', json('[]')), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task = 'learn' AND status = 'pending';
`,
    run: (db) => {
      const add = db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
      const deps = db.prepare('SELECT d.record_id FROM proposal_deps d WHERE d.proposal_id = ? AND EXISTS (SELECT 1 FROM records r WHERE r.id = d.record_id)');
      for (const p of db.prepare("SELECT id, adopted_record_id FROM memory_proposals WHERE status = 'adopted' AND adopted_record_id IS NOT NULL").all() as { id: string; adopted_record_id: string }[]) {
        for (const { record_id } of deps.all(p.id) as { record_id: string }[]) if (record_id !== p.adopted_record_id) add.run(newId('edg'), p.adopted_record_id, record_id);
      }
    },
  },
  {
    version: 199,
    name: 'repeatable-jobs',
    // E (docs/jobs.md): a run the owner made repeatable. A job is versioned (job_versions keeps each definition), runs
    // on its own schedule (scheduler.ts, kind job.run), and only within the standing grant the owner gives it (runs
    // left, until when): reuse never carries an approval forward. Each run is recorded with the work it queued and
    // whether it met the job's completion criteria.
    sql: `
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ask', 'brief')),
  version INTEGER NOT NULL DEFAULT 1,
  definition TEXT NOT NULL,
  schedule_id TEXT REFERENCES schedules(id) ON DELETE SET NULL,
  created_from TEXT,
  grant_runs_left INTEGER,
  grant_until TEXT,
  granted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX jobs_schedule ON jobs (schedule_id) WHERE schedule_id IS NOT NULL;
CREATE TABLE job_versions (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  definition TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_id, version)
);
CREATE TABLE job_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  work_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'met', 'missed', 'refused', 'skipped')),
  detail TEXT,
  due_by TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX job_runs_job ON job_runs (job_id, started_at);
CREATE INDEX job_runs_open ON job_runs (state) WHERE state = 'queued';
`,
  },
  {
    version: 200,
    name: 'one-open-job-run',
    // QC396-7: one open run per job, held by the database too (two concurrent runs can't both be queued).
    sql: `
UPDATE job_runs SET state = 'missed', detail = 'Closed: another run of the job was open.', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE state = 'queued' AND rowid NOT IN (SELECT MIN(rowid) FROM job_runs WHERE state = 'queued' GROUP BY job_id);
CREATE UNIQUE INDEX job_runs_one_open ON job_runs (job_id) WHERE state = 'queued';
`,
  },
  {
    version: 201,
    name: 'job-and-lesson-repairs',
    // QC397. (6) A correction says whether its added text was cut at the length limit, so only that last line may be a
    // prefix of what the record says. (7) The work of a run migration 200 closed as a duplicate is withdrawn too (the
    // item it became, if replaced): nothing else stops it being handed out. CQ397-1: a standing grant is all or nothing
    // and never below zero, held by the database.
    sql: `
ALTER TABLE corrections ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0;
UPDATE corrections SET truncated = 1 WHERE length(added_text) >= 2000;
CREATE TRIGGER jobs_grant_whole_insert BEFORE INSERT ON jobs
  WHEN NOT ((NEW.grant_runs_left IS NULL AND NEW.grant_until IS NULL) OR (NEW.grant_runs_left >= 0 AND NEW.grant_until IS NOT NULL))
  BEGIN SELECT RAISE(ABORT, 'a standing grant is its runs and its end together, never fewer than none'); END;
CREATE TRIGGER jobs_grant_whole_update BEFORE UPDATE OF grant_runs_left, grant_until ON jobs
  WHEN NOT ((NEW.grant_runs_left IS NULL AND NEW.grant_until IS NULL) OR (NEW.grant_runs_left >= 0 AND NEW.grant_until IS NOT NULL))
  BEGIN SELECT RAISE(ABORT, 'a standing grant is its runs and its end together, never fewer than none'); END;
`,
    run: (db) => {
      const next = db.prepare("SELECT json_extract(params, '$.replaced_by') AS r FROM work_items WHERE id = ? AND status = 'cancelled'");
      const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'duplicate_run', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'pending'");
      for (const { work_id } of db.prepare("SELECT work_id FROM job_runs WHERE state = 'missed' AND detail = 'Closed: another run of the job was open.' AND work_id IS NOT NULL").all() as { work_id: string }[]) {
        let cur = work_id;
        const seen = new Set([cur]);
        for (let r = (next.get(cur) as { r: string | null } | undefined)?.r; r && !seen.has(r); r = (next.get(cur) as { r: string | null } | undefined)?.r) {
          seen.add(r);
          cur = r;
        }
        cancel.run(cur);
      }
    },
  },
  {
    version: 202,
    name: 'grant-triggers-total',
    // QC398-10: the grant check is total (each branch decides on its own, never NULL), so a grant with an end but no
    // runs is refused too. Any grant left partial or below zero is withdrawn first.
    sql: `
UPDATE jobs SET grant_runs_left = NULL, grant_until = NULL, granted_at = NULL
  WHERE (grant_runs_left IS NULL) <> (grant_until IS NULL) OR grant_runs_left < 0;
DROP TRIGGER jobs_grant_whole_insert;
DROP TRIGGER jobs_grant_whole_update;
CREATE TRIGGER jobs_grant_whole_insert BEFORE INSERT ON jobs
  WHEN NOT ((NEW.grant_runs_left IS NULL AND NEW.grant_until IS NULL) OR (NEW.grant_runs_left IS NOT NULL AND NEW.grant_runs_left >= 0 AND NEW.grant_until IS NOT NULL))
  BEGIN SELECT RAISE(ABORT, 'a standing grant is its runs and its end together, never fewer than none'); END;
CREATE TRIGGER jobs_grant_whole_update BEFORE UPDATE OF grant_runs_left, grant_until ON jobs
  WHEN NOT ((NEW.grant_runs_left IS NULL AND NEW.grant_until IS NULL) OR (NEW.grant_runs_left IS NOT NULL AND NEW.grant_runs_left >= 0 AND NEW.grant_until IS NOT NULL))
  BEGIN SELECT RAISE(ABORT, 'a standing grant is its runs and its end together, never fewer than none'); END;
`,
  },
  {
    version: 203,
    name: 'reading-provenance',
    // QC401-11: which task wrote a record, kept for a record that came in a package (packages.ts), where the AI work
    // history (enrichments) doesn't travel. A commitment carried from an earlier reading is hidden when that reading is
    // rejected or deleted (commitments.ts PRIOR_READINGS_LIVE), known by either.
    sql: `
CREATE TABLE reading_provenance (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  PRIMARY KEY (record_id, task)
);
`,
  },
  {
    version: 204,
    name: 'handoff-triggers',
    // A work trigger may wake its connection when something is handed to it (handoffs.ts) instead of when work waits
    // (triggers.ts): fires_on, and the (created_at, rowid) checkpoint of the handoffs it has woken for, each once.
    sql: `
ALTER TABLE work_triggers ADD COLUMN fires_on TEXT NOT NULL DEFAULT 'work' CHECK (fires_on IN ('work', 'handoffs'));
ALTER TABLE work_triggers ADD COLUMN handoff_since TEXT;
ALTER TABLE work_triggers ADD COLUMN handoff_since_rid INTEGER;
`,
  },
  {
    version: 205,
    name: 'librarian',
    // The Librarian (librarian.ts): which bots the owner lets ask for briefs, and each request with its brief (not a
    // record: only the bot that asked reads it).
    sql: `
CREATE TABLE librarian_access (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
  enabled_at TEXT NOT NULL
);
CREATE TABLE librarian_requests (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  project TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'withdrawn', 'empty')),
  work_item_id TEXT,
  input_ids TEXT NOT NULL DEFAULT '[]',
  title TEXT,
  body_md TEXT,
  model_reported TEXT,
  playbook_version INTEGER,
  created_at TEXT NOT NULL,
  ready_at TEXT,
  collected_at TEXT
);
CREATE INDEX librarian_requests_principal ON librarian_requests(principal_id, created_at);
CREATE INDEX librarian_requests_topic ON librarian_requests(principal_id, topic_key, status);
`,
  },
  {
    version: 206,
    name: 'work-leases',
    // A pending item handed out is held for the connection it went to (work.ts WORK_LEASE) until lease_until: no other
    // connection is handed it, or counts it as waiting, before then. Nothing else reads these columns.
    sql: `
ALTER TABLE work_items ADD COLUMN lease_by TEXT;
ALTER TABLE work_items ADD COLUMN lease_until TEXT;
`,
  },
];

/** Migration 181 (QC382-1): see its comment. Only adds edges; ids that name no record are skipped. */
export function repairDocPressNames(db: Database.Database): { withdrawn: number; edges: number } {
  let withdrawn = 0;
  let edges = 0;
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_lost', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'pending'");
  const items = db.prepare("SELECT id, params FROM work_items WHERE task = 'doc-press' AND status = 'pending'").all() as { id: string; params: string }[];
  for (const it of items) {
    let name = '';
    try {
      name = String((JSON.parse(it.params) as { document?: { name?: unknown } }).document?.name ?? '');
    } catch {
      // Unreadable params: nothing to send either way; the queue's own checks deal with it.
    }
    if (recordIdsIn(name).length) withdrawn += cancel.run(it.id).changes;
  }
  db.prepare("UPDATE doc_press_runs SET status = 'withdrawn', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'pending' AND work_id IN (SELECT id FROM work_items WHERE status = 'cancelled')").run();
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const edge = db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
  const texts = db.prepare('SELECT title, body_md FROM revisions WHERE record_id = ?');
  for (const { id } of db.prepare("SELECT id FROM records WHERE source = 'doc-press'").all() as { id: string }[]) {
    const named = new Set<string>();
    for (const t of texts.all(id) as { title: string; body_md: string }[]) for (const x of recordIdsIn(`${t.title}\n${t.body_md}`)) named.add(x);
    for (const x of named) if (x !== id && exists.get(x)) edges += edge.run(newId('edg'), id, x).changes;
  }
  return { withdrawn, edges };
}

/**
 * Migration 168: a bot index written as an update carries the text of the index it updated, so it depends on what that
 * one was written from too. Per bot, oldest first: an update's dependencies become its own plus its predecessor's (as
 * repaired); one whose predecessor is no longer kept can't be proven and is removed (the bot is served the one before,
 * and the schedule writes a new one).
 */
export function repairIndexUpdates(db: Database.Database): { repaired: number; removed: number } {
  let repaired = 0;
  let removed = 0;
  const bots = db.prepare('SELECT DISTINCT principal_id FROM bot_indexes').all() as { principal_id: string }[];
  for (const { principal_id } of bots) {
    let prev: string[] | null = null;
    const rows = db
      .prepare(
        `SELECT b.id, b.input_ids, CASE WHEN json_valid(w.params) THEN json_extract(w.params, '$.mode') END AS mode FROM bot_indexes b LEFT JOIN work_items w ON w.id = b.work_item_id
          WHERE b.principal_id = ? ORDER BY b.created_at, b.id`,
      )
      .all(principal_id) as { id: string; input_ids: string; mode: string | null }[];
    for (const r of rows) {
      let ids = JSON.parse(r.input_ids) as string[];
      if (r.mode === 'update') {
        if (!prev) {
          db.prepare('DELETE FROM bot_indexes WHERE id = ?').run(r.id);
          removed++;
          continue;
        }
        const all = [...new Set([...ids, ...prev])];
        if (all.length !== ids.length) {
          db.prepare('UPDATE bot_indexes SET input_ids = ? WHERE id = ?').run(JSON.stringify(all), r.id);
          repaired++;
        }
        ids = all;
      }
      prev = ids;
    }
  }
  return { repaired, removed };
}

/**
 * The code for why a worker set an item aside, read from its reason when it gave none (yield.ts HOLD_CODES):
 * too long or cut short, already covered, its status can't be told, about another project, unreadable, or other.
 */
export function holdCodeOf(reason: string): string {
  const r = reason.toLowerCase();
  if (/truncat|cut short|abbreviat|omit|incomplete|too long|exceed|over a million/.test(r)) return 'too_long';
  if (/duplicat|already (been )?(covered|checked|compared|reported|represented|digested|written|exists?|in)|repeat|same .* (already|again)/.test(r)) return 'duplicate';
  if (/(wrong|different|another|other) project|not .*'s current state|belongs? to/.test(r)) return 'wrong_project';
  if (/unreadable|can(no|')t be read|garbled|corrupt|unclear text/.test(r)) return 'unreadable';
  if (/not establish|cannot be establish|can't (tell|establish)|unclear whether|may (already )?have been|superseded|current (status|state|outcome)|later (outcome|completion)/.test(r)) return 'status_unknown';
  return 'other';
}

/** Citations found by a rescan (stated by the text) take their author's provenance, as migrations 149 and 150 gave them. */
const CITATION_AUTHORS = `
  UPDATE edges SET origin = 'owner'
    WHERE rel = 'cites' AND origin = 'source' AND EXISTS (SELECT 1 FROM records r WHERE r.id = edges.src_id AND r.origin_kind = 'owner');
  UPDATE edges SET origin = (SELECT r.origin_kind FROM records r WHERE r.id = edges.src_id), principal_id = (SELECT r.origin_principal_id FROM records r WHERE r.id = edges.src_id)
    WHERE rel = 'cites' AND origin = 'source'
      AND EXISTS (SELECT 1 FROM records r WHERE r.id = edges.src_id AND r.origin_kind IN ('ai', 'agent') AND r.origin_principal_id IS NOT NULL);
`;

/**
 * Marks what holds what an uncited TensorBank tool returned, in any spelling, as private context, add-only: stored records
 * and revisions (title or text naming a tool, or holding an escape) get owner-only and uncited-private rules; people's
 * notes note_private; commitments the owner edited private. Ids are read first, then each row on its own (nothing is
 * written while a query is still being read). With `only`, just those records (and their revisions), people and
 * commitments: a package's rows as they are imported, leaving everything already here as it is (packages.ts, QC410-9).
 */
export function rescanPrivateContext(db: Database.Database, only?: { records: string[]; entities: string[]; commitments: string[] }): void {
  const scope = (col: string, ids: string[] | undefined): [string, string[]] => (ids ? [` AND ${col} IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]] : ['', []]);
  const [inRecords, recArgs] = scope('id', only?.records);
  const [inRevisions, revArgs] = scope('record_id', only?.records);
  const [inEntities, entArgs] = scope('id', only?.entities);
  const [inCommitments, cmtArgs] = scope('id', only?.commitments);
  const rule = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source'");
  const live = db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  const mark = (id: string, text: string) => {
    if (live.get(id) && callsUncitedTool(text)) {
          let changed = false;
          for (const tag of ['owner-only', 'uncited-private']) changed = rule.run(id, tag).changes > 0 || changed;
          // A protective tag added: the version moves, so an editor opened before the upgrade can't save over it.
          if (changed) db.prepare("UPDATE records SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(id);
        }
  };
  // A backslash or & (a JSON, Markdown or HTML escape: textrefs.ts eachSpelling) or the plain name.
  const hint = "(instr(title, char(92)) > 0 OR instr(body_md, char(92)) > 0 OR instr(title, '&') > 0 OR instr(body_md, '&') > 0 OR instr(lower(title), 'tensorbank_') > 0 OR instr(lower(body_md), 'tensorbank_') > 0)";
  const recText = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
  for (const { id } of db.prepare(`SELECT id FROM records WHERE ${hint}${inRecords}`).all(...recArgs) as { id: string }[]) {
    const r = recText.get(id) as { title: string; body_md: string };
    mark(id, `${r.title}\n${r.body_md}`);
  }
  const revText = db.prepare('SELECT record_id, title, body_md FROM revisions WHERE id = ?');
  for (const { id } of db.prepare(`SELECT id FROM revisions WHERE ${hint}${inRevisions}`).all(...revArgs) as { id: string }[]) {
    const v = revText.get(id) as { record_id: string; title: string; body_md: string };
    mark(v.record_id, `${v.title}\n${v.body_md}`);
  }
  const ent = db.prepare('SELECT name, note FROM entities WHERE id = ?');
  for (const { id } of db.prepare(`SELECT id FROM entities WHERE note IS NOT NULL AND note_private = 0${inEntities}`).all(...entArgs) as { id: string }[]) {
    const e = ent.get(id) as { name: string; note: string };
    if (callsUncitedTool(`${e.name}\n${e.note}`)) db.prepare('UPDATE entities SET note_private = 1 WHERE id = ?').run(id);
  }
  const cmt = db.prepare('SELECT text, who FROM commitments WHERE id = ?');
  for (const { id } of db.prepare(`SELECT id FROM commitments WHERE owner_set = 1 AND private = 0${inCommitments}`).all(...cmtArgs) as { id: string }[]) {
    const c = cmt.get(id) as { text: string; who: string | null };
    if (callsUncitedTool(`${c.text}\n${c.who ?? ''}`)) db.prepare('UPDATE commitments SET private = 1 WHERE id = ?').run(id);
  }
}

/**
 * Digest parts now carry the date their record happened (digests.ts partBasis ':d:', work.ts partChanged). A stored part
 * basis in an older form that still holds for its record as it is now (same title, project, review state and type, as
 * far as the form recorded them) moves to the dated form with the record's current date, as migration 120 did for
 * fingerprints; one that doesn't hold is left and written again. A pending part still current is given the date too.
 */
export function datePartBases(db: Database.Database): void {
  type R = { title: string; project: string | null; review_state: string; type: string; source_created_at: string | null };
  const rec = db.prepare('SELECT title, project, review_state, type, source_created_at FROM records WHERE id = ?');
  const h = (v: unknown[]) => sha256hex(JSON.stringify(v)).slice(0, 16);
  for (const p of db.prepare('SELECT record_id, part_index, slice_sha FROM digest_parts').all() as { record_id: string; part_index: number; slice_sha: string }[]) {
    if (p.slice_sha.includes(':d:')) continue;
    const r = rec.get(p.record_id) as R | undefined;
    if (!r) continue;
    const [slice] = p.slice_sha.split(':');
    const holds = p.slice_sha.includes(':m:')
      ? p.slice_sha === `${slice}:m:${h([r.title, r.project, r.review_state, r.type])}`
      : p.slice_sha.includes(':t:')
        ? p.slice_sha === `${slice}:t:${h([r.title, r.project])}`
        : !p.slice_sha.includes(':'); // a part from before bases were kept: judged by its slice, as it was
    if (holds) db.prepare('UPDATE digest_parts SET slice_sha = ? WHERE record_id = ? AND part_index = ?').run(`${slice}:d:${h([r.title, r.project, r.review_state, r.type, r.source_created_at ?? null])}`, p.record_id, p.part_index);
  }
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE task = 'digest' AND status = 'pending'").all() as { id: string; params: string }[]) {
    const p = JSON.parse(w.params) as Record<string, unknown>;
    if (p.occurred_at !== undefined) continue;
    const r = typeof p.record_id === 'string' ? (rec.get(p.record_id) as R | undefined) : undefined;
    if (!r || p.title !== r.title || (p.project ?? null) !== (r.project ?? null) || (p.review_state !== undefined && p.review_state !== r.review_state) || (p.type !== undefined && p.type !== r.type)) continue;
    p.occurred_at = r.source_created_at ?? null;
    db.prepare('UPDATE work_items SET params = ? WHERE id = ?').run(JSON.stringify(p), w.id);
  }
}

/**
 * Moves stored version-3 work fingerprints that still match their record to version 4 (work.ts inputFingerprint): digest
 * and commitment-reading bases, and pending work's input fingerprints, dependency fingerprints and bases. A brief's
 * basis (a hash over its inputs) can't be recomputed here; a project's brief is written again once.
 */
export function upgradeFingerprints(db: Database.Database): void {
  type R = { title: string; body_sha256: string; review_state: string; project: string | null; type: string; source_created_at: string | null };
  // Not a Calendar event: its date can change after it is created (calendar.ts), so its date now needn't be the one a
  // stored fingerprint was taken with. Every other record's date is set once, at creation.
  const rec = db.prepare("SELECT title, body_sha256, review_state, project, type, source_created_at FROM records WHERE id = ? AND source <> 'gcal'");
  const v3 = (r: R) => sha256hex(JSON.stringify([r.title, r.body_sha256, r.review_state, r.project, r.type]));
  const v4 = (r: R) => sha256hex(JSON.stringify([r.title, r.body_sha256, r.review_state, r.project, r.type, r.source_created_at ?? null]));
  const get = (id: unknown) => (typeof id === 'string' ? (rec.get(id) as R | undefined) : undefined);
  /** A basis moved to v4 if it is the record's v3 fingerprint, alone or as a commitment reading's (v<n>:<id>:<fp>). */
  const moved = (basis: string, recordId: unknown): string | null => {
    const m = /^(v\d+):([^:]+):(.+)$/.exec(basis);
    if (m) {
      const r = get(m[2]);
      return r && m[3] === v3(r) ? `${m[1]}:${m[2]}:${v4(r)}` : null;
    }
    const r = get(recordId);
    return r && basis === v3(r) ? v4(r) : null;
  };
  for (const d of db.prepare('SELECT record_id, basis FROM digests').all() as { record_id: string; basis: string }[]) {
    const next = moved(d.basis, d.record_id);
    if (next) db.prepare('UPDATE digests SET basis = ? WHERE record_id = ?').run(next, d.record_id);
  }
  for (const c of db.prepare('SELECT record_id, basis FROM commitment_runs').all() as { record_id: string; basis: string }[]) {
    const next = moved(c.basis, c.record_id);
    if (next) db.prepare('UPDATE commitment_runs SET basis = ? WHERE record_id = ?').run(next, c.record_id);
  }
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE status = 'pending' AND params IS NOT NULL").all() as { id: string; params: string }[]) {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(w.params) as Record<string, unknown>;
    } catch {
      continue;
    }
    let changed = false;
    const fp = p.input_fp as Record<string, string> | undefined;
    if (p.fp_v === 3 && fp && typeof fp === 'object') {
      const next: Record<string, string> = {};
      let all = true;
      for (const [id, f] of Object.entries(fp)) {
        const r = get(id);
        if (!r || f !== v3(r)) {
          all = false;
          break;
        }
        next[id] = v4(r);
      }
      if (all) ((p.input_fp = next), (p.fp_v = 4), (changed = true));
    }
    const deps = p.deps_fp as Record<string, string> | undefined;
    if (deps && typeof deps === 'object') {
      for (const [id, f] of Object.entries(deps)) {
        const r = get(id);
        if (r && f === v3(r)) ((deps[id] = v4(r)), (changed = true));
      }
    }
    if (typeof p.basis === 'string') {
      const next = moved(p.basis, p.record_id);
      if (next) ((p.basis = next), (changed = true));
    }
    if (changed) db.prepare('UPDATE work_items SET params = ? WHERE id = ?').run(JSON.stringify(p), w.id);
  }
}

/**
 * Migration 160: stored work fingerprints of version 4 (review state as it was) move to version 5 (review standing:
 * work.ts reviewTrust) where they differ from the record now only by a review state of the same standing (a
 * confirmation); digest part bases move to the slice-and-date form where the part's own work item shows what it was
 * told; and results stale only through such a confirmation are current again. Anything else is left as it was, and found
 * changed as before. Calendar events are left out (their date can change behind a stored value: upgradeFingerprints).
 */
export function trustFingerprints(db: Database.Database): void {
  type R = { id: string; kind: string; title: string; body_sha256: string; review_state: string; project: string | null; type: string; source_created_at: string | null; stale: number; updated_at: string };
  const rec = db.prepare("SELECT id, kind, title, body_sha256, review_state, project, type, source_created_at, stale, updated_at FROM records WHERE id = ? AND source <> 'gcal' AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  const get = (id: unknown) => (typeof id === 'string' ? (rec.get(id) as R | undefined) : undefined);
  const standing = (s: string) => (s === 'disputed' || s === 'rejected' ? s : 'standing');
  // A confirmation given since is no change; one withdrawn since is (QC320, migration 164): a record not confirmed now
  // holds only what was taken while it wasn't confirmed either.
  const sameStanding = (s: string) => (standing(s) !== 'standing' ? [s] : s === 'confirmed' ? ['unreviewed', 'suggested', 'confirmed'] : ['unreviewed', 'suggested']);
  const v4 = (r: R, state = r.review_state) => sha256hex(JSON.stringify([r.title, r.body_sha256, state, r.project, r.type, r.source_created_at ?? null]));
  const v5 = (r: R) => sha256hex(JSON.stringify([r.title, r.body_sha256, standing(r.review_state), r.project, r.type, r.source_created_at ?? null]));
  /** Whether a version-4 fingerprint is the record's now but for a review state of the same standing. */
  const holds = (fp: unknown, r: R | undefined): r is R => !!r && typeof fp === 'string' && sameStanding(r.review_state).some((s) => v4(r, s) === fp);
  /** A basis moved to v5: a commitment reading's (v<n>:<id>:<fp>), or a record's fingerprint alone. */
  const moved = (basis: string, recordId: unknown): string | null => {
    const m = /^(v\d+):([^:]+):(.+)$/.exec(basis);
    if (m) {
      const r = get(m[2]);
      return holds(m[3], r) ? `${m[1]}:${m[2]}:${v5(r)}` : null;
    }
    const r = get(recordId);
    return holds(basis, r) ? v5(r) : null;
  };
  /** A brief's basis (digests.ts briefBasis) over these inputs' fingerprints. */
  const briefHash = (pairs: [string, string][]) => sha256hex(JSON.stringify(pairs.map(([id, fp]) => [id, fp]).sort()));
  /** A brief's v4 basis recomputed from its work item's v4 inputs, moved to v5 if every input holds. */
  const movedBrief = (basis: string, p: Record<string, unknown>): string | null => {
    const fp = p.input_fp as Record<string, string> | undefined;
    if (p.fp_v !== 4 || !fp || typeof fp !== 'object') return null;
    const ids = Object.keys(fp).filter((id) => id !== p.previous_brief_id);
    if (briefHash(ids.map((id) => [id, fp[id]!])) !== basis) return null;
    const now = ids.map((id) => get(id));
    if (!ids.every((id, i) => holds(fp[id], now[i]))) return null;
    return briefHash(ids.map((id, i) => [id, v5(now[i]!)]));
  };
  const parse = (s: string | null): Record<string, unknown> | null => {
    try {
      return s ? (JSON.parse(s) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  for (const d of db.prepare('SELECT record_id, basis FROM digests').all() as { record_id: string; basis: string }[]) {
    const next = moved(d.basis, d.record_id);
    if (next) db.prepare('UPDATE digests SET basis = ? WHERE record_id = ?').run(next, d.record_id);
  }
  for (const c of db.prepare('SELECT record_id, basis FROM commitment_runs').all() as { record_id: string; basis: string }[]) {
    const next = moved(c.basis, c.record_id);
    if (next) db.prepare('UPDATE commitment_runs SET basis = ? WHERE record_id = ?').run(next, c.record_id);
  }
  // A project's brief: through the work item that wrote it (its basis is a hash over its inputs).
  for (const b of db.prepare('SELECT project_folded, brief_record_id, basis FROM briefs').all() as { project_folded: string; brief_record_id: string; basis: string }[]) {
    const w = db.prepare("SELECT params FROM work_items WHERE result_record_id = ? AND task = 'brief'").get(b.brief_record_id) as { params: string | null } | undefined;
    const p = parse(w?.params ?? null);
    const next = p && p.basis === b.basis ? movedBrief(b.basis, p) : null;
    if (next) db.prepare('UPDATE briefs SET basis = ? WHERE project_folded = ?').run(next, b.project_folded);
  }
  // Digest parts: a ':d:' basis becomes the slice-and-date form when it can be reproduced: from what the part's work
  // item was told (queued since 26 Oct, or given the date by migration 121), or, for a part written before, as migration
  // 121 dated it (the record's title, project, review state and type then, as its work item or the record still shows
  // them, with the record's date). Calendar events are left (their date can change).
  const h16 = (v: unknown[]) => sha256hex(JSON.stringify(v)).slice(0, 16);
  const STATES = ['unreviewed', 'suggested', 'confirmed', 'disputed', 'rejected'];
  const partRec = db.prepare("SELECT title, project, review_state, type, source_created_at FROM records WHERE id = ? AND source <> 'gcal'");
  for (const part of db.prepare('SELECT record_id, part_index, slice_sha, part_record_id FROM digest_parts').all() as { record_id: string; part_index: number; slice_sha: string; part_record_id: string }[]) {
    if (!part.slice_sha.includes(':d:')) continue;
    const slice = part.slice_sha.split(':')[0]!;
    const w = db.prepare("SELECT params FROM work_items WHERE result_record_id = ? AND task = 'digest'").get(part.part_record_id) as { params: string | null } | undefined;
    const p = parse(w?.params ?? null) ?? {};
    let date: unknown;
    if (p.occurred_at !== undefined && part.slice_sha === `${slice}:d:${h16([p.title ?? null, p.project ?? null, p.review_state ?? null, p.type ?? null, p.occurred_at ?? null])}`) date = p.occurred_at ?? null;
    else {
      const r = partRec.get(part.record_id) as { title: string; project: string | null; review_state: string; type: string; source_created_at: string | null } | undefined;
      if (!r) continue;
      const found = [...new Set([p.title, r.title])].some((t) =>
        [...new Set([p.project ?? null, r.project])].some((pr) =>
          [...new Set([p.review_state ?? null, ...STATES])].some((rs) => [...new Set([p.type ?? null, r.type])].some((ty) => part.slice_sha === `${slice}:d:${h16([t ?? null, pr, rs, ty, r.source_created_at ?? null])}`)),
        ),
      );
      if (!found) continue;
      date = r.source_created_at ?? null;
    }
    db.prepare('UPDATE digest_parts SET slice_sha = ? WHERE record_id = ? AND part_index = ?').run(`${slice}:s:${h16([date])}`, part.record_id, part.part_index);
  }
  // Pending work: its inputs' fingerprints (all of them, or none), dependencies and basis.
  for (const w of db.prepare("SELECT id, task, params FROM work_items WHERE status = 'pending' AND params IS NOT NULL").all() as { id: string; task: string; params: string }[]) {
    const p = parse(w.params);
    if (!p) continue;
    let changed = false;
    if (w.task === 'brief' && typeof p.basis === 'string') {
      const next = movedBrief(p.basis, p);
      if (next) ((p.basis = next), (changed = true));
    } else if (typeof p.basis === 'string') {
      const next = moved(p.basis, p.record_id);
      if (next) ((p.basis = next), (changed = true));
    }
    const fp = p.input_fp as Record<string, string> | undefined;
    if (p.fp_v === 4 && fp && typeof fp === 'object') {
      const next: Record<string, string> = {};
      let all = true;
      for (const [id, f] of Object.entries(fp)) {
        const r = get(id);
        if (!holds(f, r)) {
          all = false;
          break;
        }
        next[id] = v5(r);
      }
      if (all) ((p.input_fp = next), (p.fp_v = 5), (changed = true));
    }
    const deps = p.deps_fp as Record<string, string> | undefined;
    if (deps && typeof deps === 'object') {
      for (const [id, f] of Object.entries(deps)) {
        const r = get(id);
        if (holds(f, r)) ((deps[id] = v5(r)), (changed = true));
      }
    }
    if (changed) db.prepare('UPDATE work_items SET params = ? WHERE id = ?').run(JSON.stringify(p), w.id);
  }
  // Evaluation cases remember their records' fingerprints (evals.ts): moved in place, keys in their order.
  for (const c of db.prepare('SELECT id, input_fp FROM eval_cases WHERE input_fp IS NOT NULL').all() as { id: string; input_fp: string }[]) {
    const fp = parse(c.input_fp) as Record<string, string> | null;
    if (!fp) continue;
    const entries = Object.entries(fp);
    if (!entries.every(([id, f]) => holds(f, get(id)))) continue;
    db.prepare('UPDATE eval_cases SET input_fp = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(entries.map(([id]) => [id, v5(get(id)!)]))), c.id);
  }

  // Results stale only through a confirmation: current again when every input still holds as the result's work item
  // remembered it (a digest part: its slice and date), no input is stale, everything it depends on is among its inputs,
  // and no record its source inputs cite (followed as the staleness triggers follow them) changed since it was written.
  // Repeated until nothing changes, so a result on a result follows.
  const deps = db.prepare("SELECT dst_id FROM edges WHERE src_id = ? AND rel IN ('derived_from', 'cites')");
  const body = db.prepare('SELECT body_md FROM records WHERE id = ?');
  const current = (resultId: string, createdAt: string, p: Record<string, unknown>, inputs: string[]): boolean => {
    if (!inputs.length) return false;
    const fp = p.input_fp as Record<string, string> | undefined;
    for (const id of inputs) {
      const r = get(id);
      if (!r || r.stale === 1) return false;
      if (p.mode === 'part' && p.record_id === id) {
        if (typeof p.start !== 'number' || typeof p.end !== 'number' || p.occurred_at === undefined) return false;
        const text = (body.get(id) as { body_md: string }).body_md;
        if (sha256hex(text.slice(p.start, p.end)) !== p.slice_sha || (p.part === p.parts && text.length > p.end) || (p.occurred_at ?? null) !== (r.source_created_at ?? null)) return false;
        continue;
      }
      if (p.fp_v === 5 ? fp?.[id] !== v5(r) : p.fp_v !== 4 || !holds(fp?.[id], r)) return false;
    }
    // A digest's combining step is written for its record as it was then (its inputs are the parts): that record must
    // still be as it was, but for a confirmation.
    if (p.mode === 'combine') {
      const src = get(p.record_id);
      if (!src || typeof p.basis !== 'string' || (p.basis !== v5(src) && !holds(p.basis, src))) return false;
    }
    const own = new Set(inputs);
    for (const { dst_id } of deps.all(resultId) as { dst_id: string }[]) if (!own.has(dst_id)) return false;
    // Through source inputs, as dependentsReached follows them: nothing changed since this was written, and nothing
    // reached is stale (a derived record a source cites, gone stale from its own inputs).
    const seen = new Set<string>();
    const queue = inputs.filter((id) => get(id)?.kind === 'source');
    while (queue.length) {
      const s = queue.pop()!;
      if (seen.has(s)) continue;
      seen.add(s);
      for (const { dst_id } of deps.all(s) as { dst_id: string }[]) {
        const t = get(dst_id);
        if (!t || t.updated_at > createdAt || t.stale === 1) return false;
        if (t.kind === 'source') queue.push(t.id);
      }
    }
    return true;
  };
  for (let pass = 0; pass < 10; pass++) {
    const stale = db
      .prepare(
        `SELECT r.id, r.created_at, w.params, w.input_record_ids FROM records r JOIN work_items w ON w.result_record_id = r.id AND w.status = 'done'
          WHERE r.stale = 1 AND r.kind = 'derived' AND r.lineage_blocked = 0 AND r.source <> 'gcal' AND r.lifecycle_state IN ('active', 'archived', 'superseded')`,
      )
      .all() as { id: string; created_at: string; params: string | null; input_record_ids: string }[];
    let fixed = 0;
    for (const s of stale) {
      const p = parse(s.params);
      if (p && current(s.id, s.created_at, p, JSON.parse(s.input_record_ids) as string[])) fixed += db.prepare('UPDATE records SET stale = 0 WHERE id = ? AND stale = 1').run(s.id).changes;
    }
    if (!fixed) break;
  }
}

/**
 * Migration 162: a record's current digest whose basis (digests.basis, kept current by migrations 120 and 160 wherever
 * the record was unchanged) isn't the record's fingerprint now was written for the record as it was: stale again
 * (migration 160 could clear a combined one from its parts alone). The schedule rewrites it either way; until then
 * nothing takes it as current. The triggers carry it to what depends on it.
 */
export function restaleCombinedDigests(db: Database.Database): number {
  type R = { title: string; body_sha256: string; review_state: string; project: string | null; type: string; source_created_at: string | null };
  const standing = (s: string) => (s === 'disputed' || s === 'rejected' ? s : 'standing');
  const v5 = (r: R) => sha256hex(JSON.stringify([r.title, r.body_sha256, standing(r.review_state), r.project, r.type, r.source_created_at ?? null]));
  const src = db.prepare('SELECT title, body_sha256, review_state, project, type, source_created_at FROM records WHERE id = ?');
  const mark = db.prepare('UPDATE records SET stale = 1 WHERE id = ? AND stale = 0');
  let n = 0;
  for (const d of db.prepare('SELECT d.record_id, d.digest_record_id, d.basis FROM digests d JOIN records r ON r.id = d.digest_record_id WHERE r.stale = 0').all() as {
    record_id: string;
    digest_record_id: string;
    basis: string;
  }[]) {
    const r = src.get(d.record_id) as R | undefined;
    if (!r || d.basis !== v5(r)) n += mark.run(d.digest_record_id).changes;
  }
  return n;
}

/**
 * Migration 165 (again in 167): a record whose confirmation was withdrawn after migration 160 (when that stopped
 * counting as a change) and not given again: the results depending on it (as dependentsReached follows them: derived
 * from or citing it, through sources) written while it was confirmed, from its last confirmation (or its creation, if
 * it was created confirmed) until the withdrawal, or submitted after it from work queued before it, are stale; pending
 * work queued before the withdrawal is told the record was confirmed, so work.ts confirmationWithdrawn replaces it
 * rather than accept it.
 */
export function repairWithdrawnConfirmations(db: Database.Database): { stale: number; work: number } {
  const since = (db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 160').get() as { applied_at: string } | undefined)?.applied_at;
  if (!since) return { stale: 0, work: 0 };
  // With when the work that wrote each was queued: a result submitted after the withdrawal from work queued before it
  // may have been written from the record as confirmed (QC321).
  const deps = db.prepare(
    `SELECT e.src_id AS id, r.kind, r.created_at, (SELECT MIN(w.created_at) FROM work_items w WHERE w.result_record_id = r.id) AS queued_at
       FROM edges e JOIN records r ON r.id = e.src_id WHERE e.dst_id = ? AND e.rel IN ('derived_from', 'cites')`,
  );
  const mark = db.prepare('UPDATE records SET stale = 1 WHERE id = ? AND stale = 0');
  const remember = db.prepare(
    `UPDATE work_items SET params = json_set(params, '$.confirmed_inputs', json(?)) WHERE id = ?`,
  );
  let stale = 0;
  let work = 0;
  for (const x of db
    .prepare(
      `SELECT id, created_at, verified_at FROM records
        WHERE review_state IN ('unreviewed', 'suggested') AND lifecycle_state NOT IN ('deleted', 'deletion_pending')
          AND EXISTS (SELECT 1 FROM review_events e WHERE e.record_id = records.id AND e.state <> 'confirmed' AND e.at >= ?)`,
    )
    .all(since) as { id: string; created_at: string; verified_at: string | null }[]) {
    const from = x.verified_at ?? x.created_at;
    // The withdrawal: the first change away from confirmed after its last confirmation.
    const w = (db.prepare("SELECT MIN(at) AS at FROM review_events WHERE record_id = ? AND state <> 'confirmed' AND at >= ?").get(x.id, from) as { at: string | null }).at;
    if (!w || w < since) continue;
    // Created confirmed (no confirmation recorded): only if its first review event is that withdrawal.
    if (!x.verified_at && db.prepare('SELECT 1 FROM review_events WHERE record_id = ? AND at < ?').get(x.id, w)) continue;
    const seen = new Set<string>([x.id]);
    const queue = [x.id];
    while (queue.length) {
      const id = queue.pop()!;
      for (const d of deps.all(id) as { id: string; kind: string; created_at: string; queued_at: string | null }[]) {
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        if (d.kind === 'derived') {
          if (d.created_at >= from && (d.created_at < w || (d.queued_at !== null && d.queued_at < w))) stale += mark.run(d.id).changes;
        } else queue.push(d.id); // a source passes it on
      }
    }
    for (const p of db
      .prepare("SELECT id, params FROM work_items WHERE status = 'pending' AND created_at < ? AND json_valid(params) AND EXISTS (SELECT 1 FROM json_each(work_items.input_record_ids) j WHERE j.value = ?)")
      .all(w, x.id) as { id: string; params: string }[]) {
      const had = (JSON.parse(p.params) as { confirmed_inputs?: unknown }).confirmed_inputs;
      const list = Array.isArray(had) ? (had as string[]) : [];
      if (!list.includes(x.id)) (remember.run(JSON.stringify([...list, x.id]), p.id), work++);
    }
  }
  return { stale, work };
}

/**
 * Migration 161: the queue looked at again under the rules of migrations 159-161.
 * - Finished contradiction checks whose records are all as they were then (their basis comes out the same) count their
 *   pairs as compared (conflict_pairs).
 * - A pending check given a record too long to read whole (over review.ts REVIEW_LIMITS.readChars, 16,000 then) is
 *   withdrawn ('too_long': its record is checked through its digest); one whose pairs were all compared already, or
 *   whose records another pending check compares too, is withdrawn ('duplicate'). Those left remember their pairs.
 * - A pending digest part whose slice is already written (digests.ts partBasis), a brief or commitment reading whose
 *   result is current for the same basis: withdrawn ('duplicate').
 * - Whatever is left that a worker set aside under the old rules goes back to the queue (hold cleared, count reset).
 */
export function requeueUnderNewRules(db: Database.Database): void {
  const READ_CHARS = 16_000;
  type R = { id: string; title: string; body_sha256: string; project: string | null; type: string; source_created_at: string | null; len: number; usable: number };
  const rec = db.prepare(
    "SELECT id, title, body_sha256, project, type, source_created_at, length(body_md) AS len, (lifecycle_state = 'active' AND review_state <> 'rejected') AS usable FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')",
  );
  const get = (id: string) => rec.get(id) as R | undefined;
  const checkedAs = (r: R) => sha256hex(JSON.stringify([r.title, r.body_sha256, r.project, r.type, r.source_created_at ?? null]));
  const parse = (s: string | null): Record<string, unknown> | null => {
    try {
      return s ? (JSON.parse(s) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const now = new Date().toISOString();
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'");
  const putPair = db.prepare(
    `INSERT INTO conflict_pairs (a, b, a_fp, b_fp, checked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (a, b) DO UPDATE SET a_fp = excluded.a_fp, b_fp = excluded.b_fp, checked_at = excluded.checked_at`,
  );
  const pairs = (rows: R[], at: string) => {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const [x, y] = rows[i]!.id < rows[j]!.id ? [rows[i]!, rows[j]!] : [rows[j]!, rows[i]!];
        putPair.run(x.id, y.id, checkedAs(x), checkedAs(y), at);
      }
    }
  };
  const compared = db.prepare('SELECT a_fp, b_fp FROM conflict_pairs WHERE a = ? AND b = ?');
  const isCompared = (x: R, y: R) => {
    const [a, b] = x.id < y.id ? [x, y] : [y, x];
    const row = compared.get(a.id, b.id) as { a_fp: string; b_fp: string } | undefined;
    return !!row && row.a_fp === checkedAs(a) && row.b_fp === checkedAs(b);
  };

  // Finished checks, oldest first.
  for (const w of db
    .prepare(
      `SELECT w.params, w.input_record_ids, w.completed_at FROM work_items w JOIN records res ON res.id = w.result_record_id
        WHERE w.task = 'conflicts' AND w.status = 'done' AND res.stale = 0 ORDER BY w.completed_at`,
    )
    .all() as { params: string | null; input_record_ids: string; completed_at: string | null }[]) {
    const p = parse(w.params);
    if (!p || typeof p.basis !== 'string' || !p.basis.startsWith('d:')) continue;
    const rows = (JSON.parse(w.input_record_ids) as string[]).map(get);
    if (rows.length < 2 || rows.some((r) => !r) || rows[0]!.id !== p.record_id) continue;
    const [c, ...related] = rows as [R, ...R[]];
    const basis = `d:${sha256hex(JSON.stringify([checkedAs(c), related.map((r) => [r.id, checkedAs(r)]).sort()]))}`;
    if (basis === p.basis) pairs(rows as R[], w.completed_at ?? now);
  }

  // Pending checks, oldest first: too long, already compared, or compared by another pending check.
  const pendingChecks = db.prepare("SELECT id, params, input_record_ids FROM work_items WHERE task = 'conflicts' AND status = 'pending' ORDER BY created_at, id").all() as {
    id: string;
    params: string | null;
    input_record_ids: string;
  }[];
  const kept: { id: string; ids: Set<string>; params: Record<string, unknown>; rows: R[] }[] = [];
  for (const w of pendingChecks) {
    const rows = (JSON.parse(w.input_record_ids) as string[]).map(get);
    if (rows.some((r) => !r)) continue; // an input gone: the schedule withdraws it as before
    const rs = rows as R[];
    if (rs.some((r) => r.len > READ_CHARS)) {
      cancel.run('too_long', now, w.id);
      continue;
    }
    const [c, ...related] = rs;
    if (c && related.length && related.every((r) => isCompared(c, r))) {
      cancel.run('duplicate', now, w.id);
      continue;
    }
    kept.push({ id: w.id, ids: new Set(rs.map((r) => r.id)), params: parse(w.params) ?? {}, rows: rs });
  }
  // Larger checks first (then oldest): one whose records a check already kept compares too is withdrawn. Only a check
  // whose records are all still usable (active, not rejected) covers another: one the schedule will withdraw covers none.
  const survivors: typeof kept = [];
  for (const k of [...kept].sort((x, y) => y.ids.size - x.ids.size)) {
    if (survivors.some((s) => s.rows.every((r) => r.usable === 1) && [...k.ids].every((id) => s.ids.has(id)))) {
      cancel.run('duplicate', now, k.id);
      continue;
    }
    survivors.push(k);
    k.params.pair_fp = Object.fromEntries(k.rows.map((r) => [r.id, checkedAs(r)]));
    db.prepare('UPDATE work_items SET params = ? WHERE id = ?').run(JSON.stringify(k.params), k.id);
  }

  // Digest parts already written from the same slice and date.
  const body = db.prepare('SELECT body_md, source_created_at FROM records WHERE id = ?');
  const part = db.prepare(
    `SELECT p.slice_sha FROM digest_parts p JOIN records pr ON pr.id = p.part_record_id
      WHERE p.record_id = ? AND p.part_index = ? AND pr.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND pr.review_state <> 'rejected'`,
  );
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE task = 'digest' AND status = 'pending'").all() as { id: string; params: string | null }[]) {
    const p = parse(w.params);
    if (!p || p.mode !== 'part' || typeof p.record_id !== 'string' || typeof p.start !== 'number' || typeof p.end !== 'number' || typeof p.slice_sha !== 'string') continue;
    const r = body.get(p.record_id) as { body_md: string; source_created_at: string | null } | undefined;
    if (!r || sha256hex(r.body_md.slice(p.start, p.end)) !== p.slice_sha) continue;
    const have = part.get(p.record_id, Number(p.part) - 1) as { slice_sha: string } | undefined;
    if (have && have.slice_sha === `${p.slice_sha}:s:${sha256hex(JSON.stringify([r.source_created_at ?? null])).slice(0, 16)}`) cancel.run('duplicate', now, w.id);
  }

  // Briefs and commitment readings whose current result has the same basis.
  for (const w of db.prepare("SELECT id, task, params FROM work_items WHERE task IN ('brief', 'commitments') AND status = 'pending'").all() as { id: string; task: string; params: string | null }[]) {
    const p = parse(w.params);
    if (!p || typeof p.basis !== 'string') continue;
    const current =
      w.task === 'brief'
        ? db.prepare("SELECT 1 FROM briefs b JOIN records r ON r.id = b.brief_record_id WHERE b.project_folded = ? AND b.basis = ? AND r.stale = 0 AND r.lifecycle_state = 'active' AND r.review_state <> 'rejected'").get(p.project_folded ?? null, p.basis)
        : db.prepare('SELECT 1 FROM commitment_runs WHERE record_id = ? AND basis = ?').get(p.record_id ?? null, p.basis);
    if (current) cancel.run('duplicate', now, w.id);
  }

  // Everything else set aside under the old rules: back in the queue.
  db.prepare("UPDATE work_items SET held_until = NULL, hold_count = 0, held_by = NULL, hold_reason = NULL WHERE status = 'pending' AND (held_until IS NOT NULL OR hold_count > 0 OR hold_reason IS NOT NULL)").run();
}

/**
 * Adds to an entity's note_cites and a commitment's cites the records their text names in a spelling the earlier
 * reading missed (a JSON escape, an entity), existing or not: one not here bounds the text too, as the write paths keep
 * it (people.ts updateEntity), so the read check withholds it until that record is there and readable. Only rows holding
 * a backslash or ampersand can gain any; add-only.
 */
export function backfillEscapedNoteCites(db: Database.Database): void {
  const merge = (cur: string | null, text: string): string | null => {
    const have = new Set(JSON.parse(cur || '[]') as string[]);
    const before = have.size;
    for (const id of recordIdsIn(text)) have.add(id);
    return have.size > before ? JSON.stringify([...have]) : null;
  };
  const notes = db.prepare('UPDATE entities SET note_cites = ? WHERE id = ?');
  for (const e of db
    .prepare("SELECT id, name, COALESCE(note, '') AS note, note_cites FROM entities WHERE instr(name || COALESCE(note, ''), char(92)) > 0 OR instr(name || COALESCE(note, ''), '&') > 0")
    .all() as { id: string; name: string; note: string; note_cites: string | null }[]) {
    const next = merge(e.note_cites, `${e.name}\n${e.note}`);
    if (next) notes.run(next, e.id);
  }
  const cites = db.prepare('UPDATE commitments SET cites = ? WHERE id = ?');
  const rows = db
    .prepare(
      `SELECT id, cites, text, COALESCE(who, '') AS who, COALESCE(why, '') AS why, COALESCE(quote, '') AS quote, COALESCE(extracted_who, '') AS extracted_who FROM commitments
       WHERE instr(text || COALESCE(who, '') || COALESCE(why, '') || COALESCE(quote, '') || COALESCE(extracted_who, ''), char(92)) > 0
          OR instr(text || COALESCE(who, '') || COALESCE(why, '') || COALESCE(quote, '') || COALESCE(extracted_who, ''), '&') > 0`,
    )
    .all() as { id: string; cites: string | null; text: string; who: string; why: string; quote: string; extracted_who: string }[];
  for (const c of rows) {
    const next = merge(c.cites, [c.text, c.who, c.why, c.quote, c.extracted_who].join('\n'));
    if (next) cites.run(next, c.id);
  }
}

/**
 * Reads every record's current text and every revision holding a backslash (an escape is all that could hide a
 * reference the earlier scans missed) for the record ids and uncited tool calls it names in any spelling: existing
 * records become dependencies, missing ones an 'unresolved' reason on any live record, as the write paths give it
 * (records.ts citeIds: a note or an edited result too, since QC317), a tool call private context (records.ts
 * markPrivateContext). Add-only; a page of rows at a time.
 */
export function backfillEscapedReferences(db: Database.Database, opts: { everything?: boolean } = {}): void {
  const now = new Date().toISOString();
  // Every record and revision (migration 157: text a NUL had split), not only those holding an escape; a citation found
  // then is stated by the text (migration 147 gave edges their origin; its author's provenance is set after).
  const where = opts.everything ? '1' : "(instr(body_md, char(92)) > 0 OR instr(title, char(92)) > 0 OR instr(body_md, '&') > 0 OR instr(title, '&') > 0)";
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const live = db.prepare("SELECT 1 AS live FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  const has = db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'");
  const edge = db.prepare(
    opts.everything
      ? "INSERT INTO edges (id, src_id, dst_id, rel, created_at, origin) VALUES (?, ?, ?, 'cites', ?, 'source')"
      : "INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', ?)",
  );
  const pending = db.prepare("INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, 'unresolved', ?, ?)");
  const incomplete = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'");
  const rule = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source'");
  const touch = db.prepare('UPDATE records SET updated_at = ? WHERE id = ?');
  const read = (id: string, text: string) => {
    if (!live.get(id)) return; // a deleted record holds nothing
    for (const ref of recordIdsIn(text)) {
      if (ref === id) continue;
      if (exists.get(ref)) {
        if (!has.get(id, ref)) edge.run(newId('edg'), id, ref, now);
      } else {
        // As markLineageIncomplete: an editor opened before this sees the record changed.
        if (pending.run(id, ref, now).changes) touch.run(now, id);
        incomplete.run(id, now);
      }
    }
    if (callsUncitedTool(text)) for (const tag of ['owner-only', 'uncited-private']) rule.run(id, tag, now);
  };
  const records = db.prepare(`SELECT id, title, body_md FROM records WHERE id > ? AND ${where} ORDER BY id LIMIT 20`);
  for (let after = ''; ; ) {
    const rows = records.all(after) as { id: string; title: string; body_md: string }[];
    if (!rows.length) break;
    for (const r of rows) read(r.id, `${r.title}\n${r.body_md}`);
    after = rows.at(-1)!.id;
  }
  const revisions = db.prepare(`SELECT id, record_id, title, body_md FROM revisions WHERE id > ? AND ${where} ORDER BY id LIMIT 20`);
  for (let after = ''; ; ) {
    const rows = revisions.all(after) as { id: string; record_id: string; title: string; body_md: string }[];
    if (!rows.length) break;
    for (const v of rows) read(v.record_id, `${v.title}\n${v.body_md}`);
    after = rows.at(-1)!.id;
  }
}

/** Cites edges from the citations in owner revisions (add only), in pages: migration 40. */
export function backfillRevisionCitations(db: Database.Database, opts: { allOrigins?: boolean } = {}): void {
  const cite = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const edge = db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
  const page = db.prepare(
    `SELECT id, record_id, title, body_md FROM revisions WHERE (? OR origin_kind = 'owner') AND id > ? AND (instr(body_md, '[rec_') > 0 OR instr(title, '[rec_') > 0) ORDER BY id LIMIT 20`,
  );
  for (let after = ''; ; ) {
    const rows = page.all(opts.allOrigins ? 1 : 0, after) as { id: string; record_id: string; title: string; body_md: string }[];
    if (!rows.length) return;
    for (const r of rows) {
      for (const id of new Set([...`${r.title}\n${r.body_md}`.matchAll(cite)].map((m) => m[1]!))) {
        if (id !== r.record_id && exists.get(id)) edge.run(newId('edg'), r.record_id, id);
      }
    }
    after = rows.at(-1)!.id;
  }
}

/**
 * Trigger statement for "record x changed" (migration 34): the derived records depending on it,
 * directly or through source records that cite it (a memory, a conversation; any number of them,
 * each visited once), go stale; source records are passed through, never marked. Derived records
 * spread it further through records_stale_propagate (guarded by stale = 0).
 */
function dependentsReached(x: string): string {
  return `  UPDATE records SET stale = 1 WHERE stale = 0 AND kind = 'derived' AND id IN (
    WITH RECURSIVE tb_dep(id) AS (
      SELECT src_id FROM edges WHERE dst_id = ${x} AND rel IN ('derived_from', 'cites')
      UNION
      SELECT e.src_id FROM edges e JOIN tb_dep d ON e.dst_id = d.id JOIN records s ON s.id = d.id
        WHERE s.kind = 'source' AND e.rel IN ('derived_from', 'cites'))
    SELECT id FROM tb_dep);`;
}
/**
 * Trigger statements for "record x changed": results built on it (derived_from) or derived records
 * citing it go stale (and spread from there through records_stale_propagate); source records citing
 * it pass the change on through cites_changed (records_cites_changed) without going stale.
 */
function dependentsChanged(x: string): string {
  return `  UPDATE records SET stale = 1 WHERE stale = 0 AND (id IN (SELECT src_id FROM edges WHERE dst_id = ${x} AND rel = 'derived_from')
    OR (kind = 'derived' AND id IN (SELECT src_id FROM edges WHERE dst_id = ${x} AND rel = 'cites')));
  UPDATE records SET cites_changed = 1 WHERE cites_changed = 0 AND kind = 'source' AND id IN (SELECT src_id FROM edges WHERE dst_id = ${x} AND rel = 'cites');`;
}/**
 * Projects a bot policy denies or writes to, folded the way policies match names (db.ts foldCase:
 * NFKC, then lower case): their records must keep that name.
 */
function policyProjectNames(db: Database.Database): Set<string> {
  const out = new Set<string>();
  const fold = (s: string) => s.trim().normalize('NFKC').toLowerCase();
  type Rule = { field?: unknown; value?: unknown };
  for (const { policy } of db.prepare('SELECT policy FROM principals WHERE policy IS NOT NULL').all() as { policy: string }[]) {
    try {
      const p = JSON.parse(policy) as { read?: { deny?: Rule[] }; write?: { project?: unknown } };
      for (const r of p.read?.deny ?? []) if (r.field === 'project' && typeof r.value === 'string') out.add(fold(r.value));
      if (typeof p.write?.project === 'string') out.add(fold(p.write.project));
    } catch {
      // An unreadable policy grants nothing (agentPolicy falls back to none).
    }
  }
  return out;
}

/** Restores derived_from edges from completed work items and blocks results with lost inputs (migration 18). */
export function repairLineage(db: Database.Database): { edges: number; blocked: number } {
  let edges = 0;
  let blocked = 0;
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const edge = db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'derived_from', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
  const block = db.prepare('UPDATE records SET lineage_blocked = 1 WHERE id = ? AND lineage_blocked = 0');
  const items = db.prepare("SELECT input_record_ids, result_record_id FROM work_items WHERE status = 'done' AND result_record_id IS NOT NULL").all() as {
    input_record_ids: string;
    result_record_id: string;
  }[];
  for (const it of items) {
    if (!exists.get(it.result_record_id)) continue;
    for (const input of JSON.parse(it.input_record_ids) as string[]) {
      if (exists.get(input)) edges += edge.run(newId('edg'), it.result_record_id, input).changes;
      else blocked += block.run(it.result_record_id).changes;
    }
  }
  blocked += db
    .prepare(
      `UPDATE records SET lineage_blocked = 1 WHERE kind = 'derived' AND stale = 1 AND lineage_blocked = 0
         AND id NOT IN (SELECT result_record_id FROM work_items WHERE status = 'done' AND result_record_id IS NOT NULL)`,
    )
    .run().changes;
  return { edges, blocked };
}

/**
 * Cites edges for the inline citations of records: memories saved or imported by apps and bots,
 * items from sources (imported conversations, transcripts), and the owner's notes and edits (30-33,
 * 37). It only adds edges; ids that name no record are skipped.
 */
export function backfillCitations(db: Database.Database): void {
  const cite = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const edge = db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'cites', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");
  // In pages (by id), and only records that hold a citation: a corpus of long transcripts is never
  // held in memory at once.
  const page = db.prepare(
    `SELECT id, title, body_md FROM records WHERE id > ?
       AND (instr(body_md, '[rec_') > 0 OR instr(title, '[rec_') > 0) ORDER BY id LIMIT 20`,
  );
  for (let after = ''; ; ) {
    const rows = page.all(after) as { id: string; title: string; body_md: string }[];
    if (!rows.length) return;
    for (const r of rows) {
      for (const id of new Set([...`${r.title}\n${r.body_md}`.matchAll(cite)].map((m) => m[1]!))) {
        if (id !== r.id && exists.get(id)) edge.run(newId('edg'), r.id, id);
      }
    }
    after = rows.at(-1)!.id;
  }
}

/**
 * Marks stale every result that depends, through derived_from and cites edges, on a record that is
 * stale now (migration 34: before migration 32, staleness stopped at cites). A source record on the way (a
 * memory, a conversation citing what changed) is passed through, not marked: it is never rebuilt.
 * Ids only are held; each record is visited once, so cycles end.
 */
export function propagateStaleness(db: Database.Database): number {
  const deps = db.prepare("SELECT e.src_id AS id, e.rel, r.kind FROM edges e JOIN records r ON r.id = e.src_id WHERE e.dst_id = ? AND e.rel IN ('derived_from', 'cites')");
  const mark = db.prepare('UPDATE records SET stale = 1 WHERE id = ? AND stale = 0');
  const queue = (db.prepare('SELECT id FROM records WHERE stale = 1').all() as { id: string }[]).map((r) => r.id);
  const seen = new Set<string>();
  let marked = 0;
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of deps.all(id) as { id: string; rel: string; kind: string }[]) {
      if (d.rel === 'derived_from' || d.kind === 'derived') marked += mark.run(d.id).changes;
      queue.push(d.id);
    }
  }
  return marked;
}