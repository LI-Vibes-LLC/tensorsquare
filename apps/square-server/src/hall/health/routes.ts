import type { Request, Router } from 'express';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { ACTIONS } from '@tensorsquare/policy';
import { requireFresh } from '../../auth/sessions.js';
import type { Square } from '../../square.js';
import { body, h } from '../routes.js';
import { addAntiJob, listAntiJobs, RECIPIENT_KINDS, removeAntiJob, TAGS, WORDS_MAX, type Enforce } from './antijobs.js';
import { actOnFinding, listFindings } from './findings.js';
import { setThresholds, THRESHOLDS, thresholds } from './thresholds.js';
import { getReport, listReports, markReportSeen } from './weekly.js';

// H2's owner routes (findings, reports, anti-jobs; detector thresholds under settings), on the Hall's router:
// only through its gate (the Hall on, the owner's session, an agent's key refused with 403, the CSRF token and this
// Square's page on every change). Every input checked with zod. Each owner action is in history (the functions log it).

const Id = (p: string) => z.string().regex(new RegExp(`^${p}_[0-9a-z]{9}[0-9a-f]{16}$`));
// Each list's cursor is the last row's place in its whole order (QC-h2-19).
const FindingQuery = z
  .object({
    state: z.enum(['open', 'snoozed', 'dismissed', 'fixed']).optional(),
    subject: z.string().regex(/^[A-Za-z0-9_:.>~-]{1,200}$/).optional(),
    limit: z.string().regex(/^\d{1,3}$/).transform(Number).optional(),
    before: z.string().regex(/^[0-2]\.\d{1,15}\.hfd_[0-9a-z]{9}[0-9a-f]{16}$/).optional(),
  })
  .strict();
const ReportsQuery = z.object({ before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict();
const AntiJobsQuery = z
  .object({
    agent: z.string().regex(/^prn_[0-9a-z]{26}$/).optional(),
    before: z.string().regex(/^\d{1,15}\.haj_[0-9a-z]{9}[0-9a-f]{16}$/).optional(),
    limit: z.string().regex(/^\d{1,3}$/).transform(Number).optional(),
  })
  .strict();
const Act = z.object({ act: z.enum(['snooze', 'dismiss', 'reopen']) }).strict();
const EnforceIn = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('action'), action: z.string().refine((a) => a in ACTIONS, 'not an action') }).strict(),
  z.object({ kind: z.literal('tag'), tag: z.enum(TAGS) }).strict(),
  z.object({ kind: z.literal('recipient'), target: z.string().max(60) }).strict(),
]);
const AntiJobIn = z.object({ agent: z.string().regex(/^prn_[0-9a-z]{26}$/).nullable(), words: z.string().min(1).max(WORDS_MAX * 2), enforce: EnforceIn.nullable().optional() }).strict();
const ThresholdsIn = z.object({ values: z.record(z.string().max(40), z.number()).optional(), reset: z.literal(true).optional() }).strict();

const param = (req: Request, k: string) => String(req.params[k] ?? '');

export function healthRoutes(r: Router, sq: Square): void {
  r.get(
    '/api/v1/hall/findings',
    h((req) => {
      const q = FindingQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'That address has something wrong in it.');
      return listFindings(sq, q.data);
    }),
  );
  r.post(
    '/api/v1/hall/findings/:id',
    h((req) => {
      if (!Id('hfd').safeParse(param(req, 'id')).success) throw new SquareError('NOT_FOUND', 'There is no such finding.');
      return { finding: actOnFinding(sq, req.owner!, param(req, 'id'), body(Act, req).act) };
    }),
  );

  r.get(
    '/api/v1/hall/reports',
    h((req) => {
      const q = ReportsQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'before: a date (YYYY-MM-DD).');
      return listReports(sq, q.data.before);
    }),
  );
  r.get(
    '/api/v1/hall/reports/:id',
    h((req) => {
      const rep = Id('hrp').safeParse(param(req, 'id')).success ? getReport(sq, param(req, 'id')) : null;
      if (!rep) throw new SquareError('NOT_FOUND', 'There is no such report.');
      return rep;
    }),
  );
  r.post(
    '/api/v1/hall/reports/:id/seen',
    h((req) => {
      if (!Id('hrp').safeParse(param(req, 'id')).success || !getReport(sq, param(req, 'id'))) throw new SquareError('NOT_FOUND', 'There is no such report.');
      return { seen: true, changed: markReportSeen(sq, param(req, 'id')) };
    }),
  );

  r.get(
    '/api/v1/hall/anti-jobs',
    h((req) => {
      const q = AntiJobsQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'agent: an agent’s id; before: a cursor from the last page.');
      return { ...listAntiJobs(sq, q.data.agent, { before: q.data.before, limit: q.data.limit }), limits: { words: WORDS_MAX }, recipient_kinds: RECIPIENT_KINDS, tags: TAGS };
    }),
  );
  r.post(
    '/api/v1/hall/anti-jobs',
    h((req) => {
      const b = body(AntiJobIn, req);
      return { anti_job: addAntiJob(sq, req.owner!, { agent: b.agent, words: b.words, enforce: (b.enforce ?? null) as Enforce | null }) };
    }),
  );
  r.delete(
    '/api/v1/hall/anti-jobs/:id',
    h((req) => {
      if (!Id('haj').safeParse(param(req, 'id')).success) throw new SquareError('NOT_FOUND', 'There is no such anti-job.');
      return removeAntiJob(sq, req.owner!, param(req, 'id'), { confirm: () => requireFresh(req.session) });
    }),
  );

  r.get('/api/v1/hall/thresholds', h(() => ({ values: thresholds(sq.db), defs: THRESHOLDS })));
  r.put(
    '/api/v1/hall/thresholds',
    h((req) => {
      const b = body(ThresholdsIn, req);
      if (!b.reset && (!b.values || !Object.keys(b.values).length)) throw new SquareError('INVALID_REQUEST', 'Nothing to change.');
      return { values: setThresholds(sq, req.owner!, b.values ?? {}, !!b.reset), defs: THRESHOLDS };
    }),
  );
}
