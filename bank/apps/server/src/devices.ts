import { randomBytes, randomInt } from 'node:crypto';
import { audit } from './audit.js';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import { ingestBatch, type IngestResult } from './ingest.js';
import { findSecrets } from './secrets.js';
import { collectionPaused } from './settings.js';
import { claimRun } from './sources.js';
import { newId, nowIso, sha256hex } from './util.js';

// Devices: collectors on the owner's machines that send over the private network (Tailscale) to the
// device listener, each with its own credential. Enrollment: the owner chooses Add device in Connections and gets a
// pairing code (single-use, short-lived, bound to that device's name and OS, at most a few open); the collector
// exchanges it once for its own token (stored hashed here; DPAPI-sealed on Windows). Tailscale identity is never
// authority: a paused device's items wait, a revoked one is refused, whatever the network says.

export const DEVICE_OS = ['windows', 'macos', 'linux'] as const;
export type DeviceOs = (typeof DEVICE_OS)[number];
export const DEVICE_LIMITS = { pairingMinutes: 15, openPairings: 3, nameMax: 60, devices: 20, batchItems: 2000 };
/** Sources a collector may send (it collects these on the machine). */
export const DEVICE_SOURCES = ['claude-code', 'codex'] as const;

// Unambiguous characters (no 0/O, 1/I/L): a code read off one screen and typed on another.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export class DeviceError extends Error {}
/** A batch too large to take (the collector sends smaller ones). */
export class DeviceBatchError extends DeviceError {}

/** Whether a text has more than `max` lines (blank ones too: each is split and answered), stopping as soon as it does. */
export function lineCountOver(text: string, max: number): boolean {
  let n = 0;
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    // A final newline ends the last line; it doesn't start another.
    if (++n > max) return true;
    start = end + 1;
  }
  return false;
}

export interface DeviceRow {
  id: string;
  name: string;
  os: string;
  status: 'active' | 'paused' | 'revoked';
  token_hash: string | null;
  sources: string;
  collector_version: string | null;
  last_seen_at: string | null;
  last_address: string | null;
  records_sent: number;
  records_received?: number;
  created_at: string;
  revoked_at: string | null;
  last_runs?: string;
}

/** A collector version as stored and shown: version characters only, and never something that looks like a credential. */
function safeVersion(v: string | null | undefined): string | null {
  return v && /^[0-9A-Za-z.+-]{1,40}$/.test(v) && !findSecrets(v).length ? v : null;
}

export function deviceView(d: DeviceRow) {
  const { token_hash: _t, sources, last_runs: _r, ...rest } = d;
  rest.collector_version = safeVersion(rest.collector_version); // one stored before this check
  let list: string[] = [];
  try {
    list = JSON.parse(sources) as string[];
  } catch {
    list = [];
  }
  return { ...rest, sources: list };
}

function checkName(name: string): string {
  const n = name.trim();
  if (!n || n.length > DEVICE_LIMITS.nameMax || /[\u0000-\u001f]/.test(n)) throw new DeviceError(`Name the device (up to ${DEVICE_LIMITS.nameMax} characters).`);
  if (findSecrets(n).length) throw new DeviceError('A device name must not contain a credential.');
  return n;
}

const normalizeCode = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, '');

/** A new pairing code for a device to be added (shown once; only its hash is kept). */
export function createPairing(db: DB, name: string, os: DeviceOs, nowMs = Date.now()): { pairing_id: string; code: string; expires_at: string } {
  const n = checkName(name);
  if (!DEVICE_OS.includes(os)) throw new DeviceError('Choose the device’s operating system.');
  return db
    .transaction(() => {
      const now = new Date(nowMs).toISOString();
      const open = (db.prepare('SELECT COUNT(*) AS n FROM device_pairings WHERE used_at IS NULL AND expires_at > ?').get(now) as { n: number }).n;
      if (open >= DEVICE_LIMITS.openPairings) throw new DeviceError(`At most ${DEVICE_LIMITS.openPairings} pairing codes can be open at once; use or let one expire first.`);
      const active = (db.prepare("SELECT COUNT(*) AS n FROM devices WHERE status <> 'revoked'").get() as { n: number }).n;
      if (active >= DEVICE_LIMITS.devices) throw new DeviceError(`At most ${DEVICE_LIMITS.devices} devices.`);
      const raw = Array.from({ length: 12 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
      const expires = new Date(nowMs + DEVICE_LIMITS.pairingMinutes * 60_000).toISOString();
      const pairingId = newId('dvp');
      db.prepare('INSERT INTO device_pairings (code_hash, id, name, os, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(sha256hex(normalizeCode(code)), pairingId, n, os, expires, now);
      return { pairing_id: pairingId, code, expires_at: expires };
    })
    .immediate();
}

/** Exchanges a pairing code (once) for the device's own token. */
export function pairDevice(db: DB, code: string, info: { version?: string | undefined; address?: string | undefined }, nowMs = Date.now()): { device_id: string; name: string; token: string } {
  return db
    .transaction(() => {
      const now = new Date(nowMs).toISOString();
      const h = sha256hex(normalizeCode(code));
      const p = db.prepare('SELECT * FROM device_pairings WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').get(h, now) as { name: string; os: string } | undefined;
      // One answer for unknown, used and expired codes alike.
      if (!p) throw new DeviceError('That pairing code is not valid (it may have expired or been used). Ask for a new one in TensorBank.');
      const id = newId('dev');
      const token = `tbdv_${randomBytes(32).toString('base64url')}`;
      const version = safeVersion(info.version);
      db.prepare('INSERT INTO devices (id, name, os, status, token_hash, collector_version, last_seen_at, last_address, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id,
        p.name,
        p.os,
        'active',
        sha256hex(token),
        version,
        now,
        info.address?.slice(0, 64) ?? null,
        now,
      );
      db.prepare('UPDATE device_pairings SET used_at = ?, device_id = ? WHERE code_hash = ?').run(now, id, h);
      audit(db, { actor: `device:${id}`, action: 'device.pair', target: id, outcome: 'ok', detail: { name: p.name, os: p.os } });
      return { device_id: id, name: p.name, token };
    })
    .immediate();
}

/** The device a token belongs to, unless revoked. */
export function authenticateDevice(db: DB, token: string | undefined): DeviceRow | null {
  if (!token || !/^tbdv_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const d = db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(sha256hex(token)) as DeviceRow | undefined;
  return d && d.status !== 'revoked' ? d : null;
}

export function touchDevice(db: DB, id: string, info: { version?: string | undefined; address?: string | undefined }): void {
  const version = safeVersion(info.version);
  db.prepare('UPDATE devices SET last_seen_at = ?, last_address = COALESCE(?, last_address), collector_version = COALESCE(?, collector_version) WHERE id = ?').run(nowIso(), info.address?.slice(0, 64) ?? null, version, id);
}

export function allowedSources(d: DeviceRow): string[] {
  try {
    return (JSON.parse(d.sources) as string[]).filter((s) => (DEVICE_SOURCES as readonly string[]).includes(s));
  } catch {
    return [];
  }
}

/** Whether a source is due for this device: allowed for it, the device active, due by the source's rule on this device's own schedule. */
export function deviceDue(db: DB, d: DeviceRow, source: string): boolean {
  if (d.status !== 'active' || !allowedSources(d).includes(source)) return false;
  return claimRun(db, source, Date.now(), false, d.id);
}

/** A batch from a device: as ingest:batch takes it, for a source the device may send; records remember the device. */
export function deviceIngest(db: DB, config: Pick<Config, 'artifactsDir'>, d: DeviceRow, source: string, ndjson: string): IngestResult[] {
  if (!allowedSources(d).includes(source)) throw new DeviceError('This device may not send that source.');
  // Counted before anything is split or parsed: a batch of millions of tiny lines would hold the server up.
  if (lineCountOver(ndjson, DEVICE_LIMITS.batchItems)) throw new DeviceBatchError(`At most ${DEVICE_LIMITS.batchItems} items a batch.`);
  const lines = ndjson.split('\n');
  // Paused (the device, or all collection): every item waits on the device and is sent again later.
  if (d.status !== 'active' || collectionPaused(db)) {
    return lines.flatMap((l, i) => (l.trim() ? [{ line: i + 1, status: 'deferred' as const, error: 'This device is paused in TensorBank.' }] : []));
  }
  // Each item must be of the source the batch is for (a device can't write into another source).
  const checked = lines.map((l) => {
    if (!l.trim()) return l;
    try {
      const o = JSON.parse(l) as { source?: unknown };
      return o.source === source ? l : '{"invalid":true}';
    } catch {
      return l;
    }
  });
  const results = ingestBatch(db, config, checked.join('\n'), source);
  const ids = results.flatMap((r) => (r.record_id && (r.status === 'created' || r.status === 'updated' || r.status === 'unchanged' || r.status === 'held') ? [r.record_id] : []));
  db.transaction(() => {
    for (const id of ids) db.prepare('UPDATE records SET device_id = ? WHERE id = ?').run(d.id, id);
    const sent = results.filter((r) => r.status === 'created' || r.status === 'updated').length;
    db.prepare('UPDATE devices SET records_sent = records_sent + ?, records_received = records_received + ? WHERE id = ?').run(sent, ids.length, d.id);
  })();
  return results;
}

/** What became of one pairing code (by its id, for the wizard that made it): still open, used (by which device), or expired. */
export function pairingStatus(db: DB, pairingId: string): { status: 'open' | 'paired' | 'expired'; device_id: string | null } | null {
  const p = db.prepare('SELECT used_at, device_id, expires_at FROM device_pairings WHERE id = ?').get(pairingId) as { used_at: string | null; device_id: string | null; expires_at: string } | undefined;
  if (!p) return null;
  if (p.used_at) return { status: 'paired', device_id: p.device_id };
  return { status: p.expires_at > nowIso() ? 'open' : 'expired', device_id: null };
}

export function listDevices(db: DB) {
  return (db.prepare("SELECT * FROM devices ORDER BY status = 'revoked', created_at").all() as DeviceRow[]).map(deviceView);
}

export function openPairings(db: DB) {
  return db.prepare('SELECT name, os, expires_at, created_at FROM device_pairings WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at').all(nowIso()) as { name: string; os: string; expires_at: string; created_at: string }[];
}

export function setDeviceStatus(db: DB, id: string, status: 'active' | 'paused' | 'revoked'): boolean {
  // Revoking is final: the token is dropped (a paired device must pair again).
  if (status === 'revoked') return db.prepare("UPDATE devices SET status = 'revoked', token_hash = NULL, revoked_at = ? WHERE id = ? AND status <> 'revoked'").run(nowIso(), id).changes > 0;
  return db.prepare("UPDATE devices SET status = ? WHERE id = ? AND status <> 'revoked'").run(status, id).changes > 0;
}

/**
 * Renames a device or changes what it may send: the whole list, or one source switched on or off (applied to the list
 * as it is now, in one transaction, so a stale list elsewhere can't switch another back). Returns the sources, or null
 * if there's no such device.
 */
export function updateDevice(
  db: DB,
  id: string,
  patch: { name?: string | undefined; sources?: string[] | undefined; source?: { name: string; enabled: boolean } | undefined },
): string[] | null {
  return db.transaction(() => {
    const d = db.prepare("SELECT * FROM devices WHERE id = ? AND status <> 'revoked'").get(id) as DeviceRow | undefined;
    if (!d) return null;
    const name = patch.name !== undefined ? checkName(patch.name) : d.name;
    let list = allowedSources(d);
    const known = (s: string) => (DEVICE_SOURCES as readonly string[]).includes(s);
    if (patch.sources) {
      if (patch.sources.some((s) => !known(s))) throw new DeviceError('A device can send Claude Code and Codex sessions only.');
      list = [...new Set(patch.sources)];
    }
    if (patch.source) {
      if (!known(patch.source.name)) throw new DeviceError('A device can send Claude Code and Codex sessions only.');
      list = patch.source.enabled ? [...new Set([...list, patch.source.name])] : list.filter((s) => s !== patch.source!.name);
    }
    db.prepare('UPDATE devices SET name = ?, sources = ? WHERE id = ?').run(name, JSON.stringify(list), id);
    return list;
  })();
}

/** Whether an address is on the private network the device listener serves: Tailscale's ranges, or this machine. */
export function isPrivateDeviceAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/, '');
  if (a === '127.0.0.1' || a === '::1') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127; // 100.64.0.0/10 (Tailscale CGNAT)
  return /^fd7a:115c:a1e0:/i.test(a); // Tailscale's IPv6 range
}
