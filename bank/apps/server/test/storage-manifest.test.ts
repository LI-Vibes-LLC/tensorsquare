import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { STORAGE, type StorageEntry } from '../src/storage-manifest.js';
import { makeDeps } from './helpers.js';

// The storage manifest (src/storage-manifest.ts) against the database and the code: every table is declared, every
// rule naming code is borne out by that code, every table the mechanisms name in their code is declared as handled,
// and the known gaps are listed here, so a new one is a deliberate act.

const SRC = path.resolve(import.meta.dirname, '../src');

type Mechanism = 'purge' | 'redact' | 'restore' | 'export';
const MECHANISMS: Mechanism[] = ['purge', 'redact', 'restore', 'export'];
type Rule = StorageEntry[Mechanism];

const texts = new Map<string, string>();
/** A source file's text, by its path under src. */
function source(file: string): string {
  let text = texts.get(file);
  if (text === undefined) {
    text = fs.readFileSync(path.join(SRC, file), 'utf8').replace(/\r\n/g, '\n');
    texts.set(file, text);
  }
  return text;
}

/** Whether text names the table as a whole word (record_tags doesn't count as records). */
const mentions = (text: string, table: string) => new RegExp(`\\b${table}\\b`).test(text);

/** Every rule of every table, tables in the manifest's order, then purge, redact, restore, export. */
function rules(): { table: string; mechanism: Mechanism; rule: Rule }[] {
  return Object.entries(STORAGE).flatMap(([table, entry]) => MECHANISMS.map((mechanism) => ({ table, mechanism, rule: entry[mechanism] })));
}

/** The table names SQL in text acts on: the word after FROM, UPDATE, INTO or JOIN. */
function sqlTables(text: string, keywords = 'FROM|UPDATE|INTO|JOIN'): Set<string> {
  return new Set([...text.matchAll(new RegExp(`\\b(?:${keywords})\\s+([a-z_]+)`, 'g'))].map((m) => m[1]!));
}

/** A top-level function's text, from its declaration to its closing brace (the first at the start of a line). */
function functionText(text: string, name: string): string {
  const start = text.indexOf(`function ${name}(`);
  expect(start, `function ${name} not found`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('\n}\n', start);
  return text.slice(start, end < 0 ? undefined : end);
}

describe('storage manifest', () => {
  it('declares every table in a freshly migrated database, and only those', () => {
    const { db } = makeDeps();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
      .map((t) => t.name)
      // SQLite's own tables, the keyword index's shadow tables (search_fts is declared), and sqlite-vec's vector table
      // and its shadows if present (made at run time by vectors/store.ts; declared under vector_chunks).
      .filter((n) => !n.startsWith('sqlite_') && !n.startsWith('search_fts_') && !n.startsWith('vec_chunks'));
    const declared = Object.keys(STORAGE);
    const missing = tables.filter((t) => !declared.includes(t));
    const extra = declared.filter((t) => !tables.includes(t));
    expect(
      missing,
      `No entry in src/storage-manifest.ts for: ${missing.join(', ')}. Add each table to STORAGE with what it holds and its four rules (how record deletion, credential redaction, restore and export treat it).`,
    ).toEqual([]);
    expect(extra, `src/storage-manifest.ts declares tables a fresh database doesn't have: ${extra.join(', ')}. Remove them, or match the migration's name.`).toEqual([]);
    expect(declared, 'Keep STORAGE in alphabetical order.').toEqual([...declared].sort());
  });

  it('says what each table holds, and why wherever no code handles it', () => {
    const problems: string[] = [];
    for (const [table, entry] of Object.entries(STORAGE)) if (!entry.holds.trim()) problems.push(`${table}: holds is empty`);
    for (const { table, mechanism, rule } of rules()) {
      if ('why' in rule && !rule.why.trim()) problems.push(`${table}.${mechanism}: why is empty`);
      if ('by' in rule && !rule.by.trim()) problems.push(`${table}.${mechanism}: by is empty`);
      if ('partial' in rule && rule.partial !== undefined && !rule.partial.trim()) problems.push(`${table}.${mechanism}: partial is empty`);
    }
    expect(problems).toEqual([]);
  });

  it('names code that really mentions each table it says it handles', () => {
    const problems: string[] = [];
    for (const { table, mechanism, rule } of rules()) {
      if (!('by' in rule)) continue;
      if (mechanism === 'restore') {
        // by: the restore.ts functions that reconcile it.
        const text = source('restore.ts');
        for (const fn of rule.by.split(/,\s*/)) if (!text.includes(`function ${fn}(`)) problems.push(`${table}.restore: restore.ts has no function ${fn}`);
        if (!mentions(text, table)) problems.push(`${table}.restore: restore.ts never mentions ${table}; was its reconciliation removed? Update the code or the manifest.`);
        continue;
      }
      if (!fs.existsSync(path.join(SRC, rule.by))) {
        problems.push(`${table}.${mechanism}: there is no src/${rule.by}`);
        continue;
      }
      if (!mentions(source(rule.by), table)) problems.push(`${table}.${mechanism}: src/${rule.by} never mentions ${table}; was its handling removed or moved? Update the code or the manifest.`);
    }
    expect(problems).toEqual([]);
  });

  it('declares as handled every table the mechanisms name in their code', () => {
    const problems: string[] = [];
    const expectKind = (table: string, mechanism: Mechanism, kinds: string[], where: string) => {
      const rule = STORAGE[table]?.[mechanism];
      if (!rule) problems.push(`${table} is named in ${where} but has no entry in src/storage-manifest.ts`);
      else if (!kinds.includes(rule.kind)) problems.push(`${table} is named in ${where}, but its ${mechanism} rule is '${rule.kind}' (expected ${kinds.join(' or ')})`);
    };

    // Record deletion: every table purgeOne (and scrubWork, which it calls) writes to.
    // Names it only reads, or writes nothing of the record to, are not tables it purges:
    const purgeLookups = new Set([
      'json_each', // SQLite's JSON table function
      'enrichments', // read to find which commitments readings an item was carried over from
      'artifact_deletions', // the queue it adds unused originals to (storage paths only)
    ]);
    const deletion = source('deletion.ts');
    const purged = sqlTables(`${functionText(deletion, 'purgeOne')}\n${functionText(deletion, 'scrubWork')}`);
    expect(purged.size, 'reading the tables out of purgeOne').toBeGreaterThan(15);
    for (const t of purged) if (!purgeLookups.has(t)) expectKind(t, 'purge', ['removed', 'scrubbed', 'tombstone'], 'deletion.ts purgeOne');

    // Redaction: every table in maintenance.ts OTHER_TEXT ([table, key, column, kind]; mapped columns are named c).
    const maintenance = source('maintenance.ts');
    const start = maintenance.indexOf('const OTHER_TEXT');
    expect(start, 'OTHER_TEXT not found in maintenance.ts').toBeGreaterThanOrEqual(0);
    const otherText = maintenance.slice(start, maintenance.indexOf('\n];', start));
    const scanned = new Set([...otherText.matchAll(/\[\s*'([a-z_]+)',\s*'[a-z_]+',\s*(?:'[a-z_]+'|c),\s*'(?:text|json|key)'\s*\]/g)].map((m) => m[1]!));
    expect(scanned.size, 'reading the tables out of OTHER_TEXT').toBeGreaterThan(20);
    for (const t of scanned) expectKind(t, 'redact', ['scanned'], 'maintenance.ts OTHER_TEXT');

    // Export: every table exporter.ts reads.
    const exported = sqlTables(source('exporter.ts'), 'FROM|JOIN');
    expect(exported.size, 'reading the tables out of exporter.ts').toBeGreaterThanOrEqual(8);
    for (const t of exported) expectKind(t, 'export', ['exported'], 'exporter.ts');

    // Restore: every table in restore.ts CREDENTIALS and GRANTS.
    const reconciled = new Set([...source('restore.ts').matchAll(/\{ table: '([a-z_]+)'/g)].map((m) => m[1]!));
    expect(reconciled.size, 'reading the tables out of CREDENTIALS and GRANTS').toBeGreaterThan(15);
    for (const t of reconciled) expectKind(t, 'restore', ['reconciled'], 'restore.ts CREDENTIALS or GRANTS');

    expect(problems).toEqual([]);
  });

  it('lists the known gaps, so a new one is a deliberate act', () => {
    // Tables a mechanism ought to reach and doesn't (kind 'gap'). Closing one: change its rule and remove it here.
    expect(rules().filter((r) => r.rule.kind === 'gap').map((r) => `${r.table}.${r.mechanism}`)).toEqual([]);
    // Holes in tables that are otherwise handled (partial).
    expect(rules().filter((r) => 'partial' in r.rule && r.rule.partial !== undefined).map((r) => `${r.table}.${r.mechanism}`)).toEqual([
      'agent_profiles.restore',
      'principals.restore',
      'records.purge',
      'work_routing.restore',
    ]);
  });
});
