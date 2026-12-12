import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import type { DB } from '../db/db.js';
import { safeEqual } from '../util.js';
import { PACKAGE_LIMITS } from '../package-format.js';
import { exportJobs } from '../uploads/index.js';
import { EXTRACT_LIMITS } from '../uploads/extract.js';
import { squareAgentAuth, squareKeys, squareModeOn } from './mode.js';
import { SQUARE_ORIGINAL_LIMITS } from './originals.js';

// Bodies in Square mode (TensorSquare QC58-3, docs/fork-ledger.md): the Bank's two loopback listeners are reached only
// by its Square, but any process on the host can connect to them. So before a body is read, its sender's token is
// checked (the owner token on the admin API, a Square-signed agent token on /mcp); compressed bodies are refused (what
// they expand to is past any bound); and only so many bodies are read at once, each within a deadline. Plain TensorBank:
// nothing here applies.

// And by bytes (QC61-3): a file upload is buffered whole (up to 50 MB) and then extracted, so what is held at once is
// bounded below the Bank's 400 MB, from the moment a body is admitted until its answer has ended (extraction included).
// A body must say its length.
const UPLOADS = { max: 16, deadlineMs: 120_000, bytes: 192 * 1024 * 1024 };
let reading = 0;
let held = 0;

function bearer(req: Request): string {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

function hasBody(req: Request): boolean {
  const len = req.headers['content-length'];
  return (len !== undefined && len !== '0') || req.headers['transfer-encoding'] !== undefined;
}

/**
 * Bodies the Bank streams to disk instead of buffering (QC62-4): a ChatGPT or Claude export, and (B18, TensorBank 0.7) a
 * TensorBank package, each up to 8 GB. Charged a fixed working allowance against the memory budget, not their size, and
 * given longer to arrive.
 */
const STREAMED = new Set(['/uploads/chatgpt-export', '/uploads/package']);
const STREAMED_LIMITS = { charge: 16 * 1024 * 1024, maxBytes: 8 * 1024 ** 3, deadlineMs: 2 * 3_600_000 };

/**
 * An export's import goes on in the background after its answer (QC71-7), parsing a conversation of up to 64 MB with its
 * copies: one at a time, charged for that working memory, and held until the import has settled, not the response.
 */
const EXPORT = '/uploads/chatgpt-export';
const EXPORT_CHARGE = 128 * 1024 * 1024;
let exportBusy = false;

/**
 * An uploaded file is extracted in memory (QC73-3): an HTML page's quote indexes alone are 8 bytes per character for
 * each quote style, besides the file, its text and the Markdown made of it. So in a Square a file is at most 16 MB and
 * is charged twelve times its length (one of the largest at a time); other bodies (JSON, at most 8 MB) four times.
 * A compressed file can expand well past its length (QC74-2: a small .docx of millions of empty paragraphs), so a .docx's
 * document part is held to 8 MB here (an object per paragraph, at most a few per 8 bytes) and every file is charged at
 * least 128 MB: one extraction at a time.
 */
export const SQUARE_FILE_LIMITS = { maxBytes: 16 * 1024 * 1024, fileFactor: 12, otherFactor: 4, docxXmlBytes: 8 * 1024 * 1024, minFileCharge: 128 * 1024 * 1024 };
const FILE = '/uploads/file';
/** The longest a file's extraction keeps its allowance without its route answering (a backstop). */
const FILE_STUCK_MS = 30 * 60_000;
const importing = () => exportJobs().some((j) => j.state === 'running');

function bounded(req: Request, res: Response, next: NextFunction): void {
  const enc = req.headers['content-encoding'];
  if (enc !== undefined && enc !== 'identity') return void res.status(415).json({ error: 'unsupported_encoding', message: 'Send the body uncompressed.' });
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length < 0) return void res.status(411).json({ error: 'length_required', message: 'Say the body’s length.' });
  // As Express routes it (any case, trailing slashes: QC72-1), so no spelling of an import escapes its slot or charge.
  const route = req.path.replace(/\/+$/, '').toLowerCase();
  const streamed = STREAMED.has(route);
  if (streamed && length > STREAMED_LIMITS.maxBytes) return void res.status(413).json({ error: 'too_large', message: 'An export or package is at most 8 GB.' });
  const isExport = route === EXPORT;
  const isFile = route === FILE;
  if (isFile && length > SQUARE_FILE_LIMITS.maxBytes) return void res.status(413).json({ error: 'too_large', message: `Files are at most ${SQUARE_FILE_LIMITS.maxBytes >> 20} MB here.` });
  const charge = isExport ? EXPORT_CHARGE : streamed ? STREAMED_LIMITS.charge : (isFile ? Math.max(length * SQUARE_FILE_LIMITS.fileFactor, SQUARE_FILE_LIMITS.minFileCharge) : length * SQUARE_FILE_LIMITS.otherFactor);
  if (isExport && (exportBusy || importing())) return void res.status(503).set('Retry-After', '30').json({ error: 'busy', message: 'An import is still running: try again when it has finished.' });
  if (reading >= UPLOADS.max || held + charge > UPLOADS.bytes) return void res.status(503).set('Retry-After', '2').json({ error: 'busy', message: 'Busy: try again in a moment.' });
  reading++;
  held += charge;
  if (isExport) exportBusy = true;
  // Admitted: a streamed import's own, longer deadline replaces the short one every body starts with (cutoff).
  if (streamed) clearTimeout(res.locals.shortDeadline as NodeJS.Timeout | undefined);
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    reading--;
    clearTimeout(deadline);
  };
  // Its bytes are held until its answer has ended, not only its upload (what it buffered is still in use until then).
  let freed = false;
  const free = () => {
    if (freed) return;
    freed = true;
    held -= charge;
    if (isExport) exportBusy = false;
  };
  if (isFile) {
    // Extraction goes on after a client has gone (QC75-1): held until the route itself answers, whether or not anyone
    // is still there to read it, with a backstop for a route that never does.
    const end = res.end.bind(res) as (...a: unknown[]) => Response;
    const backstop = setTimeout(free, FILE_STUCK_MS);
    backstop.unref();
    res.end = ((...a: unknown[]) => {
      clearTimeout(backstop);
      free();
      return end(...a);
    }) as typeof res.end;
  }
  res.once('close', () => {
    if (isFile) return;
    if (!isExport || !importing()) return free();
    // The import it started goes on: its allowance with it, until it settles.
    const wait = setInterval(() => {
      if (importing()) return;
      clearInterval(wait);
      free();
    }, 2000);
    wait.unref();
  });
  const deadline = setTimeout(() => {
    release();
    req.destroy();
  }, streamed ? STREAMED_LIMITS.deadlineMs : UPLOADS.deadlineMs);
  deadline.unref();
  req.once('end', release);
  req.once('close', release);
  next();
}

/**
 * Every body's short deadline, set before its sender is even checked (QC66-7: a refused body could otherwise drip for
 * the listener's two hours), and the connection closed once an answer has gone with the body unfinished. Only an admitted
 * streamed import trades it for its longer one (bounded).
 */
function cutoff(req: Request, res: Response): void {
  // Once per request (squareBodies sets it first; the gates below again for their own bodies).
  if (res.locals.shortDeadline) return;
  const t = setTimeout(() => {
    if (!req.complete) req.destroy();
  }, UPLOADS.deadlineMs);
  t.unref();
  req.once('end', () => clearTimeout(t));
  res.once('finish', () => {
    if (!req.complete) req.socket.destroySoon();
  });
  res.locals.shortDeadline = t;
}

/**
 * First on both of the Bank's listeners in Square mode (QC67-2): every body gets its short deadline before anything else
 * reads it, whatever route it is for; on the public listener only /mcp takes one (the Bank's own OAuth and consent pages
 * aren't used in a Square, its agents come with tokens the Square signs), so nothing else there parses a body at all.
 */
export function squareBodies(listener: 'public' | 'admin') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!squareModeOn() || !hasBody(req)) return next();
    cutoff(req, res);
    if (listener === 'public' && req.path !== '/mcp') return void res.status(404).json({ error: 'not_found' });
    next();
  };
}

/**
 * Packages (TensorBank 0.7, QC67-1): previewing and importing one reads its data whole into memory, which upstream lets be
 * 1.5 GB unpacked. Inside a Square the Bank has 400 MB, so a package's data is held to what fits beside the rest, and only
 * one package is previewed or imported at a time.
 */
export const SQUARE_PACKAGE_LIMITS = { dataBytes: 64 * 1024 * 1024, rows: 400_000 };
const PACKAGE_WORK = /^\/(uploads\/package|packages\/[^/]+\/import)$/;
/** The longest a package's work keeps its slot after its connection has gone without its answer (a backstop). */
const PACKAGE_STUCK_MS = 3 * 3_600_000;
let packageBusy = false;

/** Square mode's package limits, before any request of the admin API, whatever it is (QC68-3). */
function packageLimits(): void {
  EXTRACT_LIMITS.docxXmlBytes = Math.min(EXTRACT_LIMITS.docxXmlBytes, SQUARE_FILE_LIMITS.docxXmlBytes);
  PACKAGE_LIMITS.dataBytes = Math.min(PACKAGE_LIMITS.dataBytes, SQUARE_PACKAGE_LIMITS.dataBytes);
  PACKAGE_LIMITS.rows = Math.min(PACKAGE_LIMITS.rows, SQUARE_PACKAGE_LIMITS.rows);
  // Each original read whole at most this large (QC80-1); a larger one is left out, as the preview says.
  PACKAGE_LIMITS.originalBytes = Math.min(PACKAGE_LIMITS.originalBytes, SQUARE_ORIGINAL_LIMITS.bytes);
}

/** A package's work, however Express spells its route (trailing slashes, any case: QC68-3). */
function packageWork(req: Request): boolean {
  return req.method === 'POST' && PACKAGE_WORK.test(req.path.replace(/\/+$/, '').toLowerCase());
}

/**
 * The one slot, held until the route has answered (QC68-4: its answer is written only once the package's reading or
 * import has settled, so a connection that went meanwhile doesn't free it while that work still holds the data), and
 * at most a few hours after the connection went without one.
 */
function packageSlot(res: Response): 'taken' | 'busy' {
  if (packageBusy) return 'busy';
  packageBusy = true;
  let freed = false;
  const free = () => {
    if (freed) return;
    freed = true;
    packageBusy = false;
  };
  const end = res.end.bind(res) as (...a: unknown[]) => unknown;
  (res as unknown as { end: unknown }).end = (...a: unknown[]) => {
    free();
    return end(...a);
  };
  res.once('close', () => {
    if (res.writableEnded) return free();
    const t = setTimeout(free, PACKAGE_STUCK_MS);
    t.unref();
  });
  return 'taken';
}

/** Before the admin API's body parser: a body only with the owner token. */
export function squareAdminBodyGate(req: Request, res: Response, next: NextFunction): void {
  if (!squareModeOn()) return next();
  packageLimits();
  // A package's work, whether or not it has a body (an import has none): the owner's, one at a time (QC67-1).
  if (packageWork(req)) {
    const m = squareKeys();
    if (!m || !safeEqual(bearer(req), m.ownerToken)) {
      if (hasBody(req)) cutoff(req, res);
      return void res.status(401).json({ error: 'unauthenticated' });
    }
    if (packageSlot(res) === 'busy') {
      if (hasBody(req)) cutoff(req, res);
      return void res.status(503).set('Retry-After', '30').json({ error: 'busy', message: 'Another package is being read or imported: try again when it is done.' });
    }
  }
  if (!hasBody(req)) return next();
  cutoff(req, res);
  const m = squareKeys();
  if (!m || !safeEqual(bearer(req), m.ownerToken)) return void res.status(401).json({ error: 'unauthenticated' });
  bounded(req, res, next);
}

/** Before /mcp's body parser: a body only with an agent token the Square signed. */
export function squareMcpBodyGate(db: DB, resource: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!squareModeOn() || !hasBody(req)) return next();
    cutoff(req, res);
    try {
      if (!squareAgentAuth(db, bearer(req), resource)) return void res.status(401).json({ error: 'unauthenticated' });
    } catch {
      return void res.status(401).json({ error: 'unauthenticated' });
    }
    bounded(req, res, next);
  };
}

/**
 * The listener's own request timeout in Square mode (QC64-4): above the two hours an export import may take (bodies have
 * their own deadlines here, short for every other one); Node's default (five minutes) would cut a large import short.
 */
export function squareRequestTimeout(server: Server): Server {
  // Plain TensorBank keeps Node's default (QC65-9: applied to both listener branches, so only Square mode changes it).
  if (squareModeOn()) server.requestTimeout = STREAMED_LIMITS.deadlineMs + 60_000;
  return server;
}
