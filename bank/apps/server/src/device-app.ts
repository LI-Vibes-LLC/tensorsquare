import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as z from 'zod';
import type { AppDeps } from './deps.js';
import { allowedSources, authenticateDevice, DEVICE_LIMITS, DeviceBatchError, DeviceError, deviceDue, deviceIngest, isPrivateDeviceAddress, lineCountOver, pairDevice, touchDevice, type DeviceRow } from './devices.js';
import { releasedFor } from './deletion.js';
import { safeErrorText } from './secrets.js';
import { prewarmIngest, type Prewarmed } from './prewarm.js';

// The device listener (devices.ts): what paired collectors talk to, on this server's private-network (Tailscale)
// address only. Nothing else is served here: no admin, no MCP. Requests from outside the private ranges are refused
// whatever the listener is bound to.
//   POST /device/v1/pair                {code, version?}  → {device_id, name, token}
//   GET  /device/v1/whoami              (Bearer token)    → the device
//   GET  /device/v1/due?source=S        (Bearer token)    → {due}
//   POST /device/v1/ingest?source=S     (Bearer token, NDJSON body) → NDJSON results, as ingest:batch prints them

const SOURCE = z.enum(['claude-code', 'codex']);
const INGEST_MAX = '64mb';
const INGEST_CONCURRENT = 2;

export function createDeviceApp(deps: AppDeps): Express {
  const { db, config } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use((req, res, next) => {
    if (!isPrivateDeviceAddress(req.socket.remoteAddress)) return res.status(403).json({ error: 'forbidden' });
    next();
  });

  // Every request, authenticated or not, counts toward a per-address limit.
  app.use(rateLimit({ windowMs: 60 * 1000, limit: 240, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'rate_limited' } }));

  const pairLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'rate_limited' } });

  app.post('/device/v1/pair', pairLimiter, express.json({ limit: '4kb' }), (req, res) => {
    const b = z.object({ code: z.string().min(4).max(40), version: z.string().max(40).optional() }).safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: 'invalid_request' });
    try {
      res.status(201).json(pairDevice(db, b.data.code, { version: b.data.version, address: req.socket.remoteAddress }));
    } catch (err) {
      if (err instanceof DeviceError) return res.status(400).json({ error: 'invalid_code', message: err.message });
      throw err;
    }
  });

  /** The device behind the bearer token (refused if revoked or unknown), touched as seen. */
  const device = (req: Request, res: Response): DeviceRow | null => {
    const h = req.headers.authorization;
    const d = authenticateDevice(db, h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined);
    if (!d) {
      res.status(401).json({ error: 'unauthenticated', message: 'This device is not paired, or was revoked. Pair it again from TensorBank → Connections → Devices.' });
      return null;
    }
    const v = req.headers['x-collector-version'];
    touchDevice(db, d.id, { version: typeof v === 'string' ? v : undefined, address: req.socket.remoteAddress });
    return d;
  };

  app.get('/device/v1/whoami', (req, res) => {
    const d = device(req, res);
    if (d) res.json({ device_id: d.id, name: d.name, status: d.status });
  });

  app.get('/device/v1/due', (req, res) => {
    const d = device(req, res);
    if (!d) return;
    const s = SOURCE.safeParse(req.query.source);
    if (!s.success) return res.status(400).json({ error: 'invalid_source' });
    const isDue = deviceDue(db, d, s.data);
    // With it, this source's records allowed back in after a deletion (the collector sends them again).
    res.json({ due: isDue, released: isDue ? releasedFor(db, s.data) : [] });
  });

  // Ingest: the token and the source are checked before the body is read (a machine without a valid credential
  // can't make the server read and unpack 64 MB), and few batches are read at once.
  const ingestLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'rate_limited' } });
  let reading = 0;
  const admitIngest = (req: Request, res: Response, next: NextFunction) => {
    const d = device(req, res);
    if (!d) return;
    const s = SOURCE.safeParse(req.query.source);
    if (!s.success) return res.status(400).json({ error: 'invalid_request' });
    if (!allowedSources(d).includes(s.data)) return res.status(403).json({ error: 'forbidden', message: 'This device may not send that source.' });
    if (reading >= INGEST_CONCURRENT) return res.status(503).set('Retry-After', '30').json({ error: 'busy', message: 'Other batches are being read; this one is sent again on the next run.' });
    reading++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        reading--;
      }
    };
    // Released when the response ends, unless the handler is still working on the batch (a client that disconnects
    // doesn't free its place while its batch is still being checked or stored): then when the handler is done.
    const settle = () => {
      if (!res.locals.working) release();
    };
    res.on('finish', settle);
    res.on('close', settle);
    res.locals.release = release;
    res.locals.device = d;
    res.locals.source = s.data;
    next();
  };
  app.post('/device/v1/ingest', ingestLimiter, admitIngest, express.text({ type: '*/*', limit: INGEST_MAX }), async (req, res, next) => {
    if (typeof req.body !== 'string') return res.status(400).json({ error: 'invalid_request' });
    // Its large texts checked first on a worker thread (prewarm.ts), so storing it doesn't hold up everything else (a
    // batch over the item limit is refused below, unchecked). Its place among the batches read at once is kept until
    // then, whether or not the client is still there.
    res.locals.working = true;
    let warm: Prewarmed = { outcome: 'none', release: () => undefined };
    try {
      if (!lineCountOver(req.body, DEVICE_LIMITS.batchItems)) warm = await prewarmIngest(req.body, res.locals.source as string);
    } finally {
      res.locals.working = false;
      if (res.writableEnded || res.destroyed) (res.locals.release as () => void)();
    }
    try {
      if (res.destroyed) return; // gone while it was checked: stored on its next run
      // Its checks couldn't be done off the main thread (too slow, the worker failed or busy): not stored now, so they
      // never run on the thread serving everyone. The device keeps the batch and sends it again.
      if (warm.outcome === 'failed') return res.status(503).set('Retry-After', '300').json({ error: 'busy', message: 'This batch could not be checked now; it is sent again on the next run.' });
      // Read again now the body is in (and checked): a device revoked, paused or narrowed meanwhile is held to that.
      const d = device(req, res);
      if (!d) return;
      if (d.id !== (res.locals.device as DeviceRow).id) return res.status(401).json({ error: 'unauthenticated' });
      try {
        const results = deviceIngest(db, config, d, res.locals.source as string, req.body);
        deps.vectors?.nudge();
        res.type('application/x-ndjson').send(results.map((r) => JSON.stringify(r)).join('\n') + '\n');
      } catch (err) {
        if (err instanceof DeviceBatchError) return res.status(413).json({ error: 'too_many_items', message: err.message });
        if (err instanceof DeviceError) return res.status(403).json({ error: 'forbidden', message: err.message });
        return next(err); // (an async handler's throw would never reach the error handler)
      }
    } finally {
      // Its results no longer held once it is stored (or not).
      warm.release();
    }
  });

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status;
    if (status === 413) return res.status(413).json({ error: 'too_large' });
    console.error(JSON.stringify({ level: 'error', msg: 'device api error', error: safeErrorText(err) }));
    res.status(500).json({ error: 'server_error' });
  });
  return app;
}
