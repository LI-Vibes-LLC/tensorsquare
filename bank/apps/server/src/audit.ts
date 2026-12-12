import type { DB } from './db/db.js';
import { nowIso } from './util.js';

export interface AuditEvent {
  /** 'owner', 'system', 'anonymous', or a principal id. */
  actor: string;
  action: string;
  target?: string | null;
  outcome: 'ok' | 'denied' | 'error' | 'rejected';
  /** Never include secrets, tokens, passwords or record bodies. */
  detail?: Record<string, unknown>;
  ip?: string | null;
}

export function audit(db: DB, e: AuditEvent): void {
  db.prepare('INSERT INTO audit_log (at, actor, action, target, outcome, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    nowIso(),
    e.actor,
    e.action,
    e.target ?? null,
    e.outcome,
    e.detail ? JSON.stringify(e.detail) : null,
    e.ip ?? null,
  );
}
