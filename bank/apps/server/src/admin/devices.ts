import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { createPairing, DEVICE_OS, DEVICE_SOURCES, DeviceError, listDevices, openPairings, pairingStatus, setDeviceStatus, updateDevice } from '../devices.js';
import { RecordError } from '../records.js';
import { collectorStatuses, COLLECTOR_VERSION } from '../collectorversion.js';

// Connections → Devices (devices.ts): add a device (a pairing code and the command to run on it), see each device
// and what it sent, pause, resume, revoke, rename, and choose what it may send.

const ID = z.string().regex(/^dev_[0-9a-z]{26}$/);

export function deviceRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const invalid = (err: unknown) => (err instanceof DeviceError ? new RecordError(err.message, 'invalid') : err);
  const serverUrl = () => (config.deviceHost ? `http://${config.deviceHost.includes(':') ? `[${config.deviceHost}]` : config.deviceHost}:${config.devicePort}` : null);

  r.get('/devices', (_req, res) => {
    // The PC collector that sends over SSH (before devices): seen through its ingest batches.
    const ssh = db.prepare("SELECT MAX(at) AS at, COUNT(*) AS batches FROM audit_log WHERE action = 'ingest.batch' AND actor LIKE 'collector:%'").get() as { at: string | null; batches: number };
    res.json({
      devices: listDevices(db),
      pairings: openPairings(db),
      listener: { configured: !!config.deviceHost, url: serverUrl() },
      ssh_collector: { last_batch_at: ssh.at },
      // Each collector's version as it last said, against the current release (collectorversion.ts).
      collectors: { current: COLLECTOR_VERSION, statuses: collectorStatuses(db) },
      sources: DEVICE_SOURCES,
    });
  });

  r.post('/devices/pair', (req, res) => {
    const b = z.object({ name: z.string().max(80), os: z.enum(DEVICE_OS) }).parse(req.body);
    try {
      const p = createPairing(db, b.name, b.os);
      audit(db, { actor: 'owner', action: 'device.pairing', outcome: 'ok', detail: { os: b.os }, ip: req.ip ?? null });
      const url = serverUrl() ?? 'http://<this server’s Tailscale address>:7412';
      const exe = b.os === 'windows' ? '& "$env:LOCALAPPDATA\\TensorBank\\bin\\tb-collector-claudecode.exe"' : '~/.local/share/tensorbank/tb-collector-claudecode';
      // The code is shown once (only its hash is kept).
      res.json({ ...p, command: `${exe} pair --server ${url} --code ${p.code}`, listener_configured: !!config.deviceHost });
    } catch (err) {
      throw invalid(err);
    }
  });

  r.get('/devices/pairings/:pid', (req, res) => {
    const pid = z.string().regex(/^dvp_[0-9a-z]{26}$/).parse(req.params.pid);
    const s = pairingStatus(db, pid);
    if (!s) throw new RecordError('No such pairing code.', 'not_found');
    res.json(s);
  });

  r.put('/devices/:id', (req, res) => {
    const id = ID.parse(req.params.id);
    // sources: the whole list; source + enabled: one switch, applied to the list as it is now (preferred: a stale list
    // in a browser can't switch another source back on).
    const b = z
      .object({ name: z.string().max(80).optional(), sources: z.array(z.string().max(40)).max(5).optional(), source: z.string().max(40).optional(), enabled: z.boolean().optional() })
      .parse(req.body);
    let list: string[] | null;
    try {
      list = updateDevice(db, id, { name: b.name, sources: b.sources, source: b.source !== undefined && b.enabled !== undefined ? { name: b.source, enabled: b.enabled } : undefined });
    } catch (err) {
      throw invalid(err);
    }
    if (!list) throw new RecordError('No such device.', 'not_found');
    audit(db, { actor: 'owner', action: 'device.update', target: id, outcome: 'ok', detail: { sources: list }, ip: req.ip ?? null });
    res.json({ ok: true, sources: list });
  });

  r.post('/devices/:id/status', (req, res) => {
    const id = ID.parse(req.params.id);
    const b = z.object({ status: z.enum(['active', 'paused', 'revoked']) }).parse(req.body);
    if (!setDeviceStatus(db, id, b.status)) throw new RecordError('No such device (or it was revoked).', 'not_found');
    audit(db, { actor: 'owner', action: `device.${b.status === 'active' ? 'resume' : b.status === 'paused' ? 'pause' : 'revoke'}`, target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });
}
