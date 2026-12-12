import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { retryRuleSkipped } from '../google/drive.js';
import { resetRepos } from '../github.js';
import { listPrincipals, sourceLabel } from '../principals.js';
import { normalizeTags, RecordError } from '../records.js';
import { SCHEDULED_SOURCES, SOURCE_LABELS, SOURCE_MODES, SOURCE_PRIVACY, SourceRuleError, saveSourceRule, sourceInterval, sourceRule } from '../sources.js';

// Sources screen: every source of records (the PC collectors, Google, uploads and imports, each app and
// bot saving), how much each has brought, and its rule: collected or not, which projects, the smallest
// item kept, the defaults new records get, and for scheduled ones how often they run.

const Patch = z.object({
  mode: z.enum(SOURCE_MODES).optional(),
  interval_minutes: z.number().int().nullable().optional(),
  include: z.array(z.string().max(120)).max(50).optional(),
  exclude: z.array(z.string().max(120)).max(50).optional(),
  default_project: z.string().max(80).nullable().optional(),
  tags: z.array(z.string().max(40)).max(10).optional(),
  privacy: z.enum(SOURCE_PRIVACY).optional(),
  review: z.enum(['unreviewed', 'confirmed']).optional(),
  min_chars: z.number().int().min(0).max(100_000).optional(),
  decay_class: z.enum(['transient', 'ordinary', 'durable']).nullable().optional(),
});

export function sourceRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/sources', (_req, res) => {
    // Known sources, the apps and bots that save (by the name their saves carry), and any other source
    // records came from.
    const names = new Map<string, { label: string; kind: 'collector' | 'google' | 'service' | 'import' | 'app' | 'bot' | 'other' }>();
    for (const [s, label] of Object.entries(SOURCE_LABELS)) {
      names.set(s, { label, kind: s === 'claude-code' || s === 'codex' ? 'collector' : ['gmail', 'gdrive', 'gcal'].includes(s) ? 'google' : s === 'github' ? 'service' : 'import' });
    }
    for (const p of listPrincipals(db)) {
      if (p.status !== 'active') continue;
      const s = sourceLabel(p);
      if (!names.has(s)) names.set(s, { label: `Saves by ${p.name}`, kind: p.kind === 'agent' ? 'bot' : 'app' });
    }
    const stats = db.prepare("SELECT source, COUNT(*) AS records, MAX(created_at) AS last_at FROM records WHERE is_fixture = 0 AND lifecycle_state <> 'deleted' GROUP BY source").all() as { source: string; records: number; last_at: string | null }[];
    for (const s of stats) if (!names.has(s.source) && s.source !== 'eval') names.set(s.source, { label: s.source, kind: 'other' });
    // A source with rules saved stays on the screen with no records left (QC399-5).
    for (const { source } of db.prepare('SELECT source FROM source_rules').all() as { source: string }[]) if (!names.has(source) && source !== 'eval') names.set(source, { label: source, kind: 'other' });
    const bySource = new Map(stats.map((s) => [s.source, s]));
    const sources = [...names.entries()].map(([source, meta]) => {
      const rule = sourceRule(db, source);
      const interval = sourceInterval(rule);
      return {
        source,
        ...meta,
        records: bySource.get(source)?.records ?? 0,
        last_at: bySource.get(source)?.last_at ?? null,
        scheduled: !!SCHEDULED_SOURCES[source],
        min_interval: SCHEDULED_SOURCES[source]?.minMinutes ?? null,
        interval_minutes: interval,
        next_run_at: interval !== null && rule.mode === 'collect' && rule.last_run_at ? new Date(Date.parse(rule.last_run_at) + interval * 60_000).toISOString() : null,
        rule,
      };
    });
    res.json({ sources });
  });

  r.put('/sources/:source', (req, res) => {
    const b = Patch.parse(req.body);
    const source = String(req.params.source);
    try {
      const rule = saveSourceRule(db, source, { ...b, tags: b.tags ? normalizeTags(b.tags) : undefined });
      // What the old rule left out is looked at again under the new one.
      if (source === 'gdrive') retryRuleSkipped(db);
      if (source === 'github') resetRepos(db);
      audit(db, { actor: 'owner', action: 'source.rule', target: source, outcome: 'ok', detail: { mode: rule.mode, interval_minutes: rule.interval_minutes, privacy: rule.privacy } });
      res.json(rule);
    } catch (err) {
      if (err instanceof SourceRuleError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  });
}
