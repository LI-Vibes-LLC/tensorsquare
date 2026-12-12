import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from '@tensorsquare/contracts';
import { Journal, loadOrCreateHistoryKeys, SpoolCustodyAdapter, type FetchLike, type HistorySummary, type RetentionSink } from '@tensorsquare/history';
import type { Config } from './config.js';
import { instanceId, type DB } from './db.js';

// The instance's history: kept 30 days, then condensed into a summary for TensorBank; protected the
// free way, by an off-host witness copying it and public hourly timestamps.

export function openJournal(db: DB, config: Config, opts: { clock?: () => number; fetch?: FetchLike } = {}): Journal {
  const file = path.join(config.dataDir, 'history.db');
  const keyFile = path.join(config.secretsDir, 'history-keys.json');
  // History already written is encrypted and signed under its keys: a missing key file is refused, never replaced (QC21-6).
  if (!fs.existsSync(keyFile) && fs.existsSync(file)) throw new Error('The history keys (history-keys.json) are missing, and history.db holds history written under them.');
  return new Journal({
    file,
    instanceId: instanceId(db),
    keys: loadOrCreateHistoryKeys(keyFile),
    custody: new SpoolCustodyAdapter(config.custodyDir, { kind: config.custodyKind }),
    limits: { retentionDays: config.retentionDays },
    timestamps: { enabled: config.timestamps, calendars: config.otsCalendars, explorer: config.bitcoinExplorer, fetch: opts.fetch },
    mustExist: config.databasesMustExist,
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
}

/** Markdown for the TensorBank record a summary becomes: counts and chain anchors, never message content. */
export function summaryMarkdown(s: HistorySummary, names: Map<string, string>): string {
  const rows = (o: Record<string, number>, label: (k: string) => string) =>
    Object.entries(o)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `| ${label(k)} | ${n} |`)
      .join('\n');
  return [
    `TensorSquare history from ${s.from_ts} to ${s.to_ts}, condensed after ${s.events} events reached the end of their 30-day retention. It verified before it was removed.`,
    '',
    '## By kind',
    '| Event | Count |',
    '|---|---|',
    rows(s.by_type, (k) => `\`${k}\``),
    '',
    '## By who',
    '| Principal | Events |',
    '|---|---|',
    rows(s.by_actor, (k) => `${names.get(k) ?? 'removed principal'} (\`${k}\`)`),
    '',
    '## By day',
    '| Day | Events |',
    '|---|---|',
    rows(s.by_day, (k) => k),
    '',
    `External effects: ${s.external_effects}. Conversations and objects touched: ${s.subjects}.`,
    '',
    '## Chain anchors',
    `Events ${s.first_seq}–${s.last_seq}; previous hash \`${s.first_prev_hash}\`, last hash \`${s.last_hash}\`. Summary id \`${s.id}\`, instance \`${s.instance_id}\`.`,
    '',
    // Every id: a summary covers at most MAX_SEGMENTS_PER_SUMMARY of them, well within what the Bank files.
    `Segments (${s.segments.length}): ${s.segments.map((id) => `\`${id}\``).join(', ')}`,
  ].join('\n');
}

/**
 * Until the Bank fork is wired in (B2), summaries wait in square.db's bank_outbox, which B2 drains into TensorBank as
 * records. The full structured summary is kept with the Markdown. square.db runs synchronous=FULL throughout (QC16-17),
 * so the insert is on disk before the journal removes the originals (and nothing here changes that setting: QC20-8).
 */
export function outboxSink(db: DB): RetentionSink {
  return {
    async deliver(s) {
      const names = new Map((db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]).map((r) => [r.id, r.name]));
      // The summary's own id: retention hands the same summary over again after a crash (its intent), and that is one entry.
      const id = s.id;
      {
        db.prepare("INSERT OR IGNORE INTO bank_outbox (id, kind, title, body, data, created_at) VALUES (?, 'history_summary', ?, ?, ?, ?)").run(
          id,
          `TensorSquare activity, ${s.from_ts.slice(0, 10)} to ${s.to_ts.slice(0, 10)}`,
          summaryMarkdown(s, names),
          JSON.stringify(s),
          nowIso(),
        );
      }
      return { ref: `outbox:${id}` };
    },
  };
}
