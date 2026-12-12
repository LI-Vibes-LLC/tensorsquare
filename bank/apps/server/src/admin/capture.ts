import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import { capture, CAPTURE_KINDS, CAPTURE_LIMITS } from '../capture.js';
import type { AppDeps } from '../deps.js';

// Quick capture (capture.ts, H): the capture page saves a page, conversation, meeting or document's text as a source
// record of its own. The admin GUI's own route: reachable only where the GUI is (the tailnet).

const Body = z.object({
  kind: z.enum(CAPTURE_KINDS),
  title: z.string().max(CAPTURE_LIMITS.titleMax).default(''),
  text: z.string().max(CAPTURE_LIMITS.textMax),
  url: z.string().max(CAPTURE_LIMITS.urlMax).nullable().optional(),
  project: z.string().max(80).nullable().optional(),
  tags: z.array(z.string().max(40)).max(CAPTURE_LIMITS.tags).optional(),
  occurred_at: z.string().max(40).nullable().optional(),
  keep_duplicate: z.boolean().optional(),
});

export function captureRoutes(r: Router, deps: AppDeps): void {
  r.post('/capture', (req, res) => {
    const b = Body.parse(req.body);
    const out = capture(deps.db, b);
    audit(deps.db, { actor: 'owner', action: 'capture', target: out.record_id, outcome: 'ok', detail: { kind: b.kind, status: out.status } });
    res.status(out.status === 'created' ? 201 : 200).json(out);
  });
}
