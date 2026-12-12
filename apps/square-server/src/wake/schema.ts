// Migration 19 (B9): wake-ups (wake/wake.ts). No imports, so db.ts can take it without a cycle.
export const WAKE_MIGRATION = `
  CREATE TABLE wake_subscriptions (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    url TEXT NOT NULL,
    secret_sealed TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    watermark INTEGER NOT NULL DEFAULT 0,
    ended_at TEXT,
    ended_reason TEXT
  );
  CREATE INDEX wake_subscriptions_live ON wake_subscriptions (principal_id) WHERE ended_at IS NULL;
  CREATE TABLE wake_events (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES wake_subscriptions(id),
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','sent','dropped')),
    outcome TEXT,
    UNIQUE (subscription_id, seq)
  );
  CREATE INDEX wake_events_due ON wake_events (next_ms) WHERE state = 'pending';
  -- What has become waiting for each principal, counted: a delivery reaching queued (sent on, or released by the owner)
  -- or a notice. A wake goes out when the count passes what its subscription last woke for.
  CREATE TABLE wake_marks (principal_id TEXT PRIMARY KEY, n INTEGER NOT NULL);
  CREATE TRIGGER wake_mark_delivery_insert AFTER INSERT ON deliveries WHEN NEW.state = 'queued' BEGIN
    INSERT INTO wake_marks (principal_id, n) VALUES (NEW.recipient_id, 1) ON CONFLICT(principal_id) DO UPDATE SET n = n + 1;
  END;
  CREATE TRIGGER wake_mark_delivery_queued AFTER UPDATE OF state ON deliveries WHEN NEW.state = 'queued' AND OLD.state != 'queued' BEGIN
    INSERT INTO wake_marks (principal_id, n) VALUES (NEW.recipient_id, 1) ON CONFLICT(principal_id) DO UPDATE SET n = n + 1;
  END;
  CREATE TRIGGER wake_mark_notice AFTER INSERT ON notices BEGIN
    INSERT INTO wake_marks (principal_id, n) VALUES (NEW.principal_id, 1) ON CONFLICT(principal_id) DO UPDATE SET n = n + 1;
  END;
`;

// Migration 20 (QC25-13, QC25-14): a request whose claim lapsed is waiting again (read → delivered), and work that was
// waiting before wake-ups existed is counted once.
export const WAKE_MIGRATION_2 = `
  CREATE TRIGGER wake_mark_delivery_returned AFTER UPDATE OF state ON deliveries WHEN NEW.state = 'delivered' AND OLD.state = 'read' BEGIN
    INSERT INTO wake_marks (principal_id, n) VALUES (NEW.recipient_id, 1) ON CONFLICT(principal_id) DO UPDATE SET n = n + 1;
  END;
  INSERT INTO wake_marks (principal_id, n)
    SELECT p, 1 FROM (SELECT recipient_id AS p FROM deliveries WHERE state IN ('queued','delivered') UNION SELECT principal_id AS p FROM notices WHERE read_at IS NULL) WHERE true
    ON CONFLICT(principal_id) DO UPDATE SET n = n + 1;
`;

// Migration 21 (QC27-2): what each subscription has already woken for, item by item (a readable delivery or notice),
// so only something newly readable wakes it, never activity hidden from it.
export const WAKE_MIGRATION_3 = `
  CREATE TABLE wake_seen (
    subscription_id TEXT NOT NULL REFERENCES wake_subscriptions(id) ON DELETE CASCADE,
    item TEXT NOT NULL,
    PRIMARY KEY (subscription_id, item)
  );
`;

// Migration 22 (QC28-2, QC28-3): each wake keeps the items it is for, so it goes out only while one of them is still
// readable (checked again at the moment of sending); and a delivery the agent took (claimed or read) is no longer one it
// was woken for, so the same message returned to it (a lapsed claim, a copy released again) wakes it again.
export const WAKE_MIGRATION_4 = `
  ALTER TABLE wake_events ADD COLUMN items TEXT;
  CREATE TRIGGER wake_seen_delivery_taken AFTER UPDATE OF state ON deliveries WHEN NEW.state NOT IN ('queued','delivered') AND OLD.state IN ('queued','delivered') BEGIN
    DELETE FROM wake_seen WHERE item = 'd:' || NEW.message_id AND subscription_id IN (SELECT id FROM wake_subscriptions WHERE principal_id = NEW.recipient_id);
  END;
`;

// Migration 23 (QC31-1): what an agent may read can change without anything new arriving (a deny lifted, a pair's
// mediation eased, a Road resumed): each such change counts for every live subscription, so its next check looks again
// (and wakes only if something it hasn't woken for is now readable).
const RECHECK = `INSERT INTO wake_marks (principal_id, n) SELECT DISTINCT principal_id, 1 FROM wake_subscriptions WHERE ended_at IS NULL ON CONFLICT(principal_id) DO UPDATE SET n = n + 1;`;
export const WAKE_MIGRATION_5 = `
  CREATE TRIGGER wake_recheck_principal AFTER UPDATE OF rules, status ON principals WHEN OLD.rules IS NOT NEW.rules OR OLD.status IS NOT NEW.status BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_pair_insert AFTER INSERT ON relationships BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_pair_update AFTER UPDATE OF mode ON relationships WHEN OLD.mode IS NOT NEW.mode BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_pair_delete AFTER DELETE ON relationships BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_road AFTER UPDATE OF state, settings, peer_paused ON roads BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_road_agent_insert AFTER INSERT ON road_agents BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_road_agent_update AFTER UPDATE OF advertised ON road_agents WHEN OLD.advertised IS NOT NEW.advertised BEGIN ${RECHECK} END;
  CREATE TRIGGER wake_recheck_road_agent_delete AFTER DELETE ON road_agents BEGIN ${RECHECK} END;
`;
