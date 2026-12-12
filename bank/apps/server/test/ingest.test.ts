import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ingestBatch, redactOriginal, redactSecrets } from '../src/ingest.js';
import { storeArtifact } from '../src/artifacts.js';
import { acquireBackupLock } from '../src/backup.js';
import { redactStored } from '../src/maintenance.js';
import { openDb } from '../src/db/db.js';
import { readable, saveMemory } from '../src/memory.js';
import { createPrincipal, getPrincipal, setReadLimits } from '../src/principals.js';
import { getRecord, insertRecord } from '../src/records.js';
import { findSecrets, hasDuplicateKeys, redactJsonValue, safeErrorText } from '../src/secrets.js';
import { sha256hex } from '../src/util.js';
import { makeDeps } from './helpers.js';

function setup() {
  const deps = makeDeps();
  deps.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ingest-'));
  deps.config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ingest-backups-'));
  return deps;
}

const item = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    source: 'claude-code',
    source_ref: 'session-1',
    type: 'conversation',
    title: 'Fix the deploy script',
    project: 'TensorBank',
    body_md: '## User\nPlease fix deploy.sh\n\n## Assistant\nDone.',
    source_created_at: '2026-10-20T10:00:00Z',
    source_modified_at: '2026-10-20T11:00:00Z',
    ...over,
  });

describe('redaction', () => {
  it('replaces credentials but leaves ordinary code alone', () => {
    const sk = `sk-proj-${'Ab12'.repeat(8)}`;
    const out = redactSecrets(`key ${sk}\npassword = "Hunter2Hunter2x9"\nconst token: string = await getToken();\npassword = await ask('Password')`);
    expect(out.text).not.toContain(sk);
    expect(out.text).not.toContain('Hunter2Hunter2x9');
    expect(out.text).toContain('[REDACTED:api-key]');
    expect(out.text).toContain('password = "[REDACTED:secret-assignment]');
    expect(out.text).toContain('const token: string = await getToken();');
    expect(out.text).toContain("password = await ask('Password')");
    expect(out.count).toBe(2);
    expect(redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----').text).toBe('[REDACTED:private-key]');
  });

  it('logs errors redacted before they are shortened', () => {
    const pat = `ghp_${'A1b2'.repeat(9)}`;
    // The token's last character falls just past the 2,000-character log limit.
    const err = new Error(`${'x'.repeat(2000 - 'Error: '.length - pat.length)} ${pat}`);
    const out = safeErrorText(err);
    expect(out).not.toContain('ghp_');
    expect(out).not.toContain('A1b2A1b2');
  });
});

describe('ingestBatch', () => {
  it('creates, skips unchanged and revises items idempotently, storing originals', () => {
    const { db, config } = setup();
    const original = Buffer.from('{"type":"user"}\n').toString('base64');
    const first = ingestBatch(db, config, `${item({ original_b64: original, original_mime: 'application/x-ndjson' })}\n${item({ source_ref: 'session-2' })}\n`, 'claude-code');
    expect(first.map((r) => r.status)).toEqual(['created', 'created']);
    const rec = getRecord(db, first[0]!.record_id!)!;
    expect(rec).toMatchObject({ source: 'claude-code', project: 'TensorBank', type: 'conversation', source_created_at: '2026-10-20T10:00:00.000Z' });
    expect(rec.original_sha256).toMatch(/^[0-9a-f]{64}$/);

    expect(ingestBatch(db, config, item(), 'claude-code')[0]!.status).toBe('unchanged');
    const changed = ingestBatch(db, config, item({ body_md: 'New text with sk-ant-AAAABBBBCCCCDDDDEEEEFFFF' }), 'claude-code')[0]!;
    expect(changed).toMatchObject({ status: 'updated', redactions: 1 });
    expect(getRecord(db, changed.record_id!)!.body_md).toBe('New text with [REDACTED:api-key]');
  });

  it('redacts originals value by value, so escaped JSON quotes cannot hide a password', () => {
    const { db, config } = setup();
    const raw = `{"type":"user","message":{"content":"set password = \\"Sw0rdfish2026x\\" now"}}\n{"n":1}\n`;
    const out = ingestBatch(db, config, item({ source_ref: 'r1', original_b64: Buffer.from(raw).toString('base64'), original_mime: 'application/x-ndjson' }), 'claude-code')[0]!;
    expect(out.redactions).toBe(1);
    const sha = getRecord(db, out.record_id!)!.original_sha256!;
    const art = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(sha) as { storage: string };
    const stored = fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8');
    expect(stored).not.toContain('Sw0rdfish2026x');
    expect(stored).toContain('{"n":1}');
  });

  it('redacts values under secret-named keys and escaped assignments in text', () => {
    const { bytes, count } = redactOriginal(Buffer.from('{"input":{"password":"plainword","command":"ls"}}\n'), 'application/x-ndjson');
    expect(bytes.toString()).not.toContain('plainword');
    expect(bytes.toString()).toContain('"command":"ls"');
    expect(count).toBe(1);
    expect(redactSecrets('run --password=\\"SyntheticPass2026\\"').text).not.toContain('SyntheticPass2026');
  });

  it('redacts a pretty-printed JSON document as a whole', () => {
    const doc = JSON.stringify({ config: { password: 'plainword', api_key: 'short', user: 'tom' } }, null, 2);
    const { bytes, count } = redactOriginal(Buffer.from(doc), 'application/json');
    const out = bytes.toString();
    expect(out).not.toContain('plainword');
    expect(out).not.toContain('"short"');
    expect(JSON.parse(out).config.user).toBe('tom');
    expect(count).toBe(2);
    // Numbers keep their exact text when the document is re-encoded (JSON and JSON Lines).
    const big = redactOriginal(Buffer.from('{"id": 9007199254740993, "ratio": 1.50, "password": "x"}'), 'application/json').bytes.toString();
    expect(big).toContain('9007199254740993');
    expect(big).toContain('1.50');
    expect(redactOriginal(Buffer.from('{"id":9007199254740993,"token":"t"}\n'), 'application/x-ndjson').bytes.toString()).toBe('{"id":9007199254740993,"token":"[REDACTED:field]"}\n');
    // Credentials used as object keys are replaced too, without merging entries.
    const k1 = `sk-proj-${'Ab12'.repeat(8)}`;
    const k2 = `sk-proj-${'Cd34'.repeat(8)}`;
    const keyed = redactOriginal(Buffer.from(JSON.stringify({ tokens: { [k1]: { scope: 'all' }, [k2]: { scope: 'read' } } })), 'application/json');
    expect(keyed.count).toBe(2);
    expect(keyed.bytes.toString()).not.toContain('sk-proj-');
    expect(Object.keys(JSON.parse(keyed.bytes.toString()).tokens)).toEqual(['[REDACTED:key-1]', '[REDACTED:key-2]']);
    // Array values of secret-named fields are redacted too, nested arrays included.
    const arr = redactOriginal(Buffer.from(JSON.stringify({ Authorization: ['Bearer synthetic-example-value'], password: ['pw1', ['pw2']], tags: ['a'] })), 'application/json');
    expect(arr.count).toBe(3);
    expect(arr.bytes.toString()).not.toMatch(/synthetic-example|pw1|pw2/);
    expect(JSON.parse(arr.bytes.toString()).tags).toEqual(['a']);
    // Numbers under secret-named fields too (arrays included); other numbers keep their exact text.
    const num = redactOriginal(Buffer.from('{"password":123456,"token":[987654],"count":9007199254740993}'), 'application/json');
    expect(num.count).toBe(2);
    expect(num.bytes.toString()).not.toMatch(/123456|987654/);
    expect(num.bytes.toString()).toContain('9007199254740993');
    // A key that already looks like a placeholder is never overwritten, whichever comes first.
    for (const obj of [{ '[REDACTED:key-1]': 'kept', [k1]: 'x' }, { [k1]: 'x', '[REDACTED:key-1]': 'kept' }]) {
      const out = JSON.parse(redactOriginal(Buffer.from(JSON.stringify(obj)), 'application/json').bytes.toString()) as Record<string, string>;
      expect(Object.keys(out)).toHaveLength(2);
      expect(out['[REDACTED:key-1]']).toBe('kept');
    }
    // JSON text sequences: RS-framed records are decoded record by record.
    const seq = redactOriginal(Buffer.from('\x1e{"password":"pw1"}\n\x1e{"n":1}\n'), 'application/json-seq');
    expect(seq.count).toBe(1);
    expect(seq.bytes.toString()).toBe('\x1e{"password":"[REDACTED:field]"}\n\x1e{"n":1}\n');
    // Not one document after all: still redacted line by line.
    expect(redactOriginal(Buffer.from('{"password":"a"}\n{"password":"b"}\n'), 'application/json').bytes.toString()).not.toMatch(/"[ab]"/);
  });

  it('rejects items with a credential in their metadata, without echoing it', () => {
    const { db, config } = setup();
    const key = `sk-proj-${'Zz9'.repeat(10)}`;
    const out = ingestBatch(
      db,
      config,
      [item({ source_ref: key }), item({ source_ref: 'ok', project: key }), item({ source_ref: 'ok2', tags: [key] }), item({ source_ref: 'ok3', source: key.toLowerCase().slice(0, 40) })].join('\n'),
      'claude-code',
    );
    expect(out.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
    expect(JSON.stringify(out)).not.toContain(key);
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(0);
  });

  it('records a new original even when the rendered text is unchanged', () => {
    const { db, config } = setup();
    const v1 = ingestBatch(db, config, item({ original_b64: Buffer.from('a\n').toString('base64'), original_mime: 'application/x-ndjson' }), 'claude-code')[0]!;
    const before = getRecord(db, v1.record_id!)!.original_sha256;
    const v2 = ingestBatch(db, config, item({ original_b64: Buffer.from('a\nb\n').toString('base64'), original_mime: 'application/x-ndjson' }), 'claude-code')[0]!;
    expect(v2.status).toBe('updated');
    const after = getRecord(db, v2.record_id!)!;
    expect(after.original_sha256).not.toBe(before);
    expect(after.revision_count).toBe(2);
  });

  it('keeps an original only in a form whose credentials can be redacted', () => {
    const { db, config } = setup();
    const json = Buffer.from('{"password":"Hunter2Secret99"}').toString('base64');
    const out = ingestBatch(
      db,
      config,
      [item({ source_ref: 'm1', original_b64: json }), item({ source_ref: 'm2', original_b64: json, original_mime: 'application/octet-stream' }), item({ source_ref: 'm3', original_b64: json, original_mime: 'application/json' })].join('\n'),
      'claude-code',
    );
    expect(out.map((r) => r.status)).toEqual(['rejected', 'rejected', 'created']);
    expect(out[0]!.error).toMatch(/original_mime/);
    // Other character sets and HTML aren't kept: the rules couldn't read them.
    const utf16 = Buffer.from('password = Hunter2Secret99', 'utf16le').toString('base64');
    const html = Buffer.from('<p>&#115;k-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd</p>').toString('base64');
    const more = ingestBatch(
      db,
      config,
      [
        item({ source_ref: 'u1', original_b64: utf16, original_mime: 'text/plain; charset=utf-16le' }),
        item({ source_ref: 'u2', original_b64: utf16, original_mime: 'text/plain' }),
        item({ source_ref: 'u3', original_b64: html, original_mime: 'text/html' }),
      ].join('\n'),
      'claude-code',
    );
    expect(more.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('stores source times as UTC instants, so text order is time order', () => {
    const { db, config } = setup();
    const out = ingestBatch(db, config, [item({ source_ref: 'a', source_created_at: '2026-10-22T11:00:00Z' }), item({ source_ref: 'b', source_created_at: '2026-10-22T08:00:00-04:00' })].join('\n'), 'claude-code');
    expect(getRecord(db, out[1]!.record_id!)!.source_created_at).toBe('2026-10-22T12:00:00.000Z');
    const newest = db.prepare('SELECT source_ref FROM records ORDER BY source_created_at DESC LIMIT 1').get() as { source_ref: string };
    expect(newest.source_ref).toBe('b');
  });

  it('ignores a delayed upload of an older version', () => {
    const { db, config } = setup();
    const id = ingestBatch(db, config, item({ body_md: 'Version two.', source_modified_at: '2026-10-20T12:00:00Z' }), 'claude-code')[0]!.record_id!;
    const late = ingestBatch(db, config, item({ body_md: 'Version one.', source_modified_at: '2026-10-20T11:00:00Z' }), 'claude-code')[0]!;
    expect(late.status).toBe('unchanged');
    expect(getRecord(db, id)).toMatchObject({ body_md: 'Version two.', source_modified_at: '2026-10-20T12:00:00.000000000Z' });
    // The same content seen again later advances the known time; a change from in between is older.
    ingestBatch(db, config, item({ body_md: 'Version two.', source_modified_at: '2026-10-20T14:00:00Z' }), 'claude-code');
    const between = ingestBatch(db, config, item({ body_md: 'Version 1.5.', source_modified_at: '2026-10-20T13:00:00Z' }), 'claude-code')[0]!;
    expect(between.status).toBe('unchanged');
    expect(getRecord(db, id)!.body_md).toBe('Version two.');
    // Two versions within one millisecond (file times are finer), newer first: the older is ignored.
    ingestBatch(db, config, item({ source_ref: 'fine', body_md: 'Newer.', source_modified_at: '2026-10-21T12:00:00.1239Z' }), 'claude-code');
    const older = ingestBatch(db, config, item({ source_ref: 'fine', body_md: 'Older.', source_modified_at: '2026-10-21T12:00:00.1234Z' }), 'claude-code')[0]!;
    expect(older.status).toBe('unchanged');
    expect(getRecord(db, older.record_id!)).toMatchObject({ body_md: 'Newer.', source_modified_at: '2026-10-21T12:00:00.123900000Z' });
    // Each column has one fraction width, so text order is time order (sorting, MIN/MAX).
    const created = ingestBatch(db, config, item({ source_ref: 'c', source_created_at: '2026-10-21T12:00:00.1234Z' }), 'claude-code')[0]!;
    expect(getRecord(db, created.record_id!)!.source_created_at).toBe('2026-10-21T12:00:00.123Z');
  });

  it('replaces JSON texts with repeated member names, which parsing would hide from redaction', () => {
    const doc = redactOriginal(Buffer.from('{"password":123456,"password":null}'), 'application/json');
    expect(doc.count).toBe(1);
    expect(doc.bytes.toString()).not.toContain('123456');
    const lines = redactOriginal(Buffer.from('{"a":{"token":"t0ken","token":null}}\n{"ok":1,"list":[{"x":1},{"x":2}]}\n'), 'application/x-ndjson');
    expect(lines.bytes.toString()).toBe('"[REDACTED:duplicate-keys]"\n{"ok":1,"list":[{"x":1},{"x":2}]}\n');
    expect(hasDuplicateKeys('{"a":1,"\\u0061":2}')).toBe(true); // escapes name the same member
    // Units that can't be redacted field by field are replaced (fail closed): a line cut short by a
    // crash, and nesting too deep to walk, followed by a repeated member.
    const cut = redactOriginal(Buffer.from('{"ok":1}\n{"password":123456,"unfinished":\n'), 'application/x-ndjson');
    expect(cut.bytes.toString()).toBe('{"ok":1}\n"[REDACTED:unparseable]"\n');
    // An invalid line before the end means one value may span lines: the whole text is replaced.
    for (const mime of ['application/json', 'application/x-ndjson']) {
      const spread = redactOriginal(Buffer.from('{\n"password":\n123456\n'), mime);
      expect(spread.bytes.toString()).toBe('"[REDACTED:unparseable]"');
    }
    // JSON inside a string (a tool result in a transcript): short and numeric values of secret
    // fields are redacted too, also with escaped quotes.
    const embedded = redactOriginal(
      Buffer.from(JSON.stringify({ content: '{"password":"hunter2","pin":"1234"}', more: "{'token': 123456}", esc: '{\\"api_key\\":\\"abc\\"}' })),
      'application/json',
    );
    expect(embedded.bytes.toString()).not.toMatch(/hunter2|123456|"abc|\\"abc/);
    expect(embedded.bytes.toString()).toContain('1234'); // "pin" is not a secret-named field
    expect(redactSecrets('{"password":"[REDACTED:field]"}').count).toBe(0); // markers left alone
    // Only a complete marker is exempt from secret-field redaction.
    expect(redactOriginal(Buffer.from('{"password":"[REDACTED]hunter2"}'), 'application/json').bytes.toString()).not.toContain('hunter2');
    const deep = `{"x":${'['.repeat(10000)}${']'.repeat(10000)},"password":123456,"password":null}`;
    const deepOut = redactOriginal(Buffer.from(deep), 'application/json');
    expect(deepOut.count).toBe(1);
    expect(deepOut.bytes.toString()).not.toContain('123456');
    const deepNoDupes = redactOriginal(Buffer.from(`{"x":${'['.repeat(10000)}${']'.repeat(10000)},"password":123456}`), 'application/json');
    expect(deepNoDupes.bytes.toString()).not.toContain('123456');
    expect(hasDuplicateKeys('{"a":{"b":1},"c":{"b":2},"s":"a"}')).toBe(false);
  });

  it('a changed source loses its earlier confirmation', () => {
    const { db, config } = setup();
    const id = ingestBatch(db, config, item(), 'claude-code')[0]!.record_id!;
    db.prepare("UPDATE records SET review_state = 'confirmed' WHERE id = ?").run(id);
    ingestBatch(db, config, item({ body_md: 'Different text now.' }), 'claude-code');
    expect(getRecord(db, id)!.review_state).toBe('unreviewed');
  });

  it('reports storage failures as temporary errors, not rejections', () => {
    const { db, config } = setup();
    // A directory that can't exist: its parent is a regular file (ENOTDIR).
    const blocker = path.join(config.artifactsDir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    config.artifactsDir = path.join(blocker, 'artifacts');
    const out = ingestBatch(db, config, item({ original_b64: Buffer.from('{}\n').toString('base64'), original_mime: 'application/x-ndjson' }), 'claude-code');
    expect(out[0]).toMatchObject({ status: 'error', error: 'Temporary server error; the collector will retry.' });
    expect(ingestBatch(db, config, item({ title: '' }), 'claude-code')[0]!.status).toBe('rejected');
  });

  it('removes stored originals the rules cannot check (another charset, HTML, binary)', () => {
    const { db, config } = setup();
    const utf16 = storeArtifact(db, config.artifactsDir, Buffer.from('password = Hunter2Secret99', 'utf16le'), { mime: 'text/plain; charset=utf-16le' });
    const html = storeArtifact(db, config.artifactsDir, Buffer.from('<p>&#115;k-x</p>'), { mime: 'text/html' });
    const a = ingestBatch(db, config, item({ source_ref: 'a' }), 'claude-code')[0]!.record_id!;
    const b = ingestBatch(db, config, item({ source_ref: 'b' }), 'claude-code')[0]!.record_id!;
    db.prepare('UPDATE records SET original_sha256 = ? WHERE id = ?').run(utf16.sha256, a);
    db.prepare('UPDATE records SET original_sha256 = ? WHERE id = ?').run(html.sha256, b);
    expect(redactStored(db, config, { apply: true }).originals).toBe(2);
    expect(getRecord(db, a)!.original_sha256).toBeNull();
    expect(getRecord(db, b)!.original_sha256).toBeNull();
    expect(fs.existsSync(path.join(config.artifactsDir, utf16.storage))).toBe(false);
  });

  it('a quoted credential header after a byte-order mark is redacted in originals; cleaning up twice keeps them', () => {
    const { db, config } = setup();
    const csv = '﻿"password",user\nExampleOnlyPassword47,alice\n';
    // From a collector.
    const out = ingestBatch(db, config, item({ source_ref: 'c', original_b64: Buffer.from(csv).toString('base64'), original_mime: 'text/csv' }), 'claude-code')[0]!;
    const a = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(getRecord(db, out.record_id!)!.original_sha256) as { storage: string };
    expect(fs.readFileSync(path.join(config.artifactsDir, a.storage), 'utf8')).not.toContain('ExampleOnlyPassword47');
    // Stored earlier, bypassing the rule: the current record's original and one only a revision keeps.
    const raw = storeArtifact(db, config.artifactsDir, Buffer.from(csv), { mime: 'text/csv' });
    const tsv = storeArtifact(db, config.artifactsDir, Buffer.from('﻿"api_key"\tuser\nExampleOnlyPassword47\talice\n'), { mime: 'text/tab-separated-values' });
    const id = ingestBatch(db, config, item({ source_ref: 'old' }), 'claude-code')[0]!.record_id!;
    db.prepare('UPDATE records SET original_sha256 = ? WHERE id = ?').run(raw.sha256, id);
    db.prepare('UPDATE revisions SET original_sha256 = ? WHERE record_id = ?').run(tsv.sha256, id);
    expect(redactStored(db, config, { apply: true })).toMatchObject({ originals: 2 });
    const kept = () => ({ rec: getRecord(db, id)!.original_sha256, rev: (db.prepare('SELECT original_sha256 AS s FROM revisions WHERE record_id = ?').get(id) as { s: string }).s });
    const first = kept();
    for (const sha of [first.rec, first.rev]) {
      const row = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(sha) as { storage: string };
      expect(fs.readFileSync(path.join(config.artifactsDir, row.storage), 'utf8')).not.toContain('ExampleOnlyPassword47');
    }
    // Again: nothing left to change, and the redacted originals (and their references) stay.
    expect(redactStored(db, config, { apply: true })).toMatchObject({ originals: 0 });
    expect(kept()).toEqual(first);
    for (const sha of [first.rec, first.rev]) {
      const row = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(sha) as { storage: string };
      expect(fs.existsSync(path.join(config.artifactsDir, row.storage))).toBe(true);
    }
  });

  it('cleans a credential out of the project a source gave, a brief and a Drive folder too', () => {
    const { db, config } = setup();
    const secret = `sk-proj-${'qq77'.repeat(8)}`;
    const id = ingestBatch(db, config, item({ source_ref: 'sp' }), 'claude-code')[0]!.record_id!;
    // The owner has since moved the record to another project; the source's baseline keeps the old one.
    db.prepare("UPDATE records SET project = 'Renamed', source_project = ? WHERE id = ?").run(`Client ${secret}`, id);
    const now = new Date().toISOString();
    db.prepare('INSERT INTO briefs (project_folded, project, brief_record_id, basis, updated_at) VALUES (tb_fold(?), ?, ?, ?, ?)').run(`Client ${secret}`, `Client ${secret}`, id, '[]', now);
    db.prepare('INSERT INTO drive_folders (folder_id, name, project, collect, updated_at) VALUES (?, ?, ?, 1, ?)').run('f1', 'Docs', `Client ${secret}`, now);
    expect(redactStored(db, config, { apply: true }).redactions).toBeGreaterThanOrEqual(3);
    const row = getRecord(db, id)!;
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row.project).toBe('Renamed');
    const all = JSON.stringify([db.prepare('SELECT * FROM briefs').all(), db.prepare('SELECT * FROM drive_folders').all()]);
    expect(all).not.toContain(secret);
    expect(all).toContain('redacted-');
    // The brief and the record's baseline name the same stand-in.
    expect((db.prepare('SELECT project FROM briefs').get() as { project: string }).project).toBe((row as unknown as { source_project: string }).source_project);
    expect(redactStored(db, config, { apply: false }).redactions).toBe(0);
  });

  it('cleans credentials out of project aliases; a record arriving under a safe alias lands in the cleaned project', () => {
    const { db, config } = setup();
    const secret = `sk-proj-${'rr88'.repeat(8)}`;
    const id = ingestBatch(db, config, item({ source_ref: 'al', project: 'Placeholder' }), 'claude-code')[0]!.record_id!;
    const now = new Date().toISOString();
    db.prepare('UPDATE records SET project = ?, source_project = ? WHERE id = ?').run(`Client ${secret}`, `Client ${secret}`, id); // stored before redaction
    db.prepare('INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES (?, ?, ?, ?)').run('acme', 'Acme', `Client ${secret}`, now);
    db.prepare('INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES (tb_fold(?), ?, NULL, ?)').run(`Old ${secret}`, `Old ${secret}`, now);
    redactStored(db, config, { apply: true });
    const all = db.prepare('SELECT * FROM project_aliases ORDER BY alias_folded').all() as { alias_folded: string; alias: string; canonical: string | null }[];
    expect(JSON.stringify(all)).not.toContain(secret);
    const aliases = all.filter((a) => a.alias === 'Acme' || a.alias.startsWith('redacted-'));
    expect(JSON.stringify(aliases)).not.toContain(secret);
    expect(aliases).toHaveLength(2);
    for (const a of aliases) expect(a.alias_folded).toBe(a.alias.toLowerCase());
    const cleaned = getRecord(db, id)!.project!;
    expect(aliases.find((a) => a.alias === 'Acme')!.canonical).toBe(cleaned);
    const later = ingestBatch(db, config, item({ source_ref: 'al2', project: 'Acme' }), 'claude-code')[0]!.record_id!;
    expect(getRecord(db, later)!.project).toBe(cleaned);
    expect(JSON.stringify(getRecord(db, later))).not.toContain(secret);
    expect(redactStored(db, config, { apply: false }).redactions).toBe(0);
  });

  it('cleans stored data in pages: every record and revision past the first page is checked', () => {
    const { db, config } = setup();
    for (let i = 0; i < 250; i++) {
      const id = ingestBatch(db, config, item({ source_ref: `pg-${i}` }), 'claude-code')[0]!.record_id!;
      db.prepare('UPDATE records SET body_md = ? WHERE id = ?').run(`password = Hunter2Secret${i}x`, id);
      db.prepare('UPDATE revisions SET body_md = ? WHERE record_id = ?').run(`password = Hunter2Secret${i}x`, id);
    }
    expect(redactStored(db, config, { apply: false })).toMatchObject({ records: 250, revisions: 250 });
    redactStored(db, config, { apply: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE body_md LIKE '%Hunter2Secret%'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE body_md LIKE '%Hunter2Secret%'").get()).toEqual({ n: 0 });
  });
  it('applies the current rules to stored data on request', () => {
    const { db, config } = setup();
    // Stored before the secret-field rule existed: written directly, bypassing redaction.
    const raw = Buffer.from('{"content":"{\\"password\\":\\"hunter2\\"}"}\n');
    const art = storeArtifact(db, config.artifactsDir, raw, { mime: 'application/x-ndjson' });
    const id = ingestBatch(db, config, item({ source_ref: 'old' }), 'claude-code')[0]!.record_id!;
    db.prepare('UPDATE records SET body_md = ?, original_sha256 = ? WHERE id = ?').run('Tool said {"password":"hunter2"}', art.sha256, id);
    db.prepare('UPDATE revisions SET body_md = ? WHERE record_id = ?').run('Tool said {"password":"hunter2"}', id);
    expect(redactStored(db, config, { apply: false })).toMatchObject({ originals: 1, records: 1, revisions: 1, applied: false });
    expect(getRecord(db, id)!.body_md).toContain('hunter2'); // a dry run changes nothing
    expect(redactStored(db, config, { apply: true })).toMatchObject({ originals: 1, records: 1, revisions: 1, applied: true });
    const rec = getRecord(db, id)!;
    expect(rec.body_md).not.toContain('hunter2');
    expect(rec.original_sha256).not.toBe(art.sha256);
    expect(fs.existsSync(path.join(config.artifactsDir, art.storage))).toBe(false);
    expect(JSON.stringify(db.prepare('SELECT body_md FROM revisions WHERE record_id = ?').all(id))).not.toContain('hunter2');
    expect(redactStored(db, config, { apply: false })).toMatchObject({ originals: 0, records: 0, revisions: 0 });
    // Nor in the full-text index's stored blocks (obsolete terms are rebuilt away).
    const blocks = (db.prepare('SELECT block FROM search_fts_data').all() as { block: Buffer | null }[]).map((b) => (b.block ? Buffer.from(b.block).toString('latin1') : '')).join('');
    expect(blocks).not.toContain('hunter2');

    // A removed-tag exclusion and a source label holding a credential, and a stand-in reference
    // that is already taken by another item of the same source.
    db.prepare("INSERT INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, ?, ?)").run(id, 'sk-proj-' + 'zz11'.repeat(8), new Date().toISOString());
    const other = ingestBatch(db, config, item({ source_ref: 'other-item' }), 'claude-code')[0]!.record_id!;
    const legacyRef = '{"token":42}';
    db.prepare('UPDATE records SET source_ref = ? WHERE id = ?').run(`redacted-${sha256hex(legacyRef).slice(0, 32)}`, other);
    db.prepare('UPDATE records SET source_ref = ? WHERE id = ?').run(legacyRef, id);
    redactStored(db, config, { apply: true }); // no UNIQUE failure
    expect(getRecord(db, id)!.source_ref).toBe(`redacted-${sha256hex(legacyRef).slice(0, 32)}-2`);
    // The exclusion stays (the tag stays removed), under the stand-in policies map to.
    expect((db.prepare('SELECT tag FROM record_tag_exclusions').all() as { tag: string }[]).map((r) => r.tag)).toEqual([expect.stringMatching(/^redacted-[0-9a-f]{16}$/)]);

    // Credentials that only ever reached metadata: a revision note and an audit entry.
    db.prepare('UPDATE revisions SET note = ? WHERE record_id = ?').run('fixed {"password":"hunter3"}', id);
    db.prepare("INSERT INTO audit_log (at, actor, action, outcome, detail) VALUES (?, 'p', 'memory.search', 'ok', ?)").run(
      new Date().toISOString(),
      JSON.stringify({ query: '{"token":"hunter4"}' }),
    );
    expect(redactStored(db, config, { apply: true })).toMatchObject({ other: 2 });
    expect(JSON.stringify(db.prepare('SELECT note FROM revisions').all()) + JSON.stringify(db.prepare('SELECT detail FROM audit_log').all())).not.toMatch(/hunter3|hunter4/);

    // A source reference, an original's file name, and two connection names that clean to the
    // same text: all handled in one run, names kept unique.
    db.prepare('UPDATE records SET source_ref = ? WHERE id = ?').run('{"token":123e4}', id);
    db.prepare("UPDATE artifacts SET filename = '{\"token\":42}.jsonl'").run();
    const t = new Date().toISOString();
    db.prepare("INSERT INTO principals (id, kind, name, status, created_at, updated_at) VALUES ('prn_aaaaaaaaaaaaaaaa1', 'agent', ?, 'active', ?, ?)").run('{"token":123e4}', t, t);
    db.prepare("INSERT INTO principals (id, kind, name, status, created_at, updated_at) VALUES ('prn_bbbbbbbbbbbbbbbb2', 'agent', ?, 'active', ?, ?)").run('{"token":456e4}', t, t);
    expect(redactStored(db, config, { apply: true })).toMatchObject({ other: 4 });
    expect(getRecord(db, id)!.source_ref).toMatch(/^redacted-[0-9a-f]{32}$/);
    const names = (db.prepare("SELECT name FROM principals WHERE id LIKE 'prn_%a1' OR id LIKE 'prn_%b2' ORDER BY id").all() as { name: string }[]).map((p) => p.name);
    expect(new Set(names).size).toBe(2);
    expect(JSON.stringify(names) + JSON.stringify(db.prepare('SELECT filename FROM artifacts').all())).not.toMatch(/123e4|456e4|42/);

    // A replaced file whose deletion was interrupted stays queued and is deleted on the next run.
    const orphan = path.join(config.artifactsDir, 'zz', 'orphan');
    fs.mkdirSync(path.dirname(orphan), { recursive: true });
    fs.writeFileSync(orphan, 'old secret bytes');
    db.prepare("INSERT INTO artifact_deletions (storage, created_at) VALUES (?, ?)").run(path.join('zz', 'orphan'), t);
    redactStored(db, config, { apply: true });
    expect(fs.existsSync(orphan)).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM artifact_deletions').get()).toEqual({ n: 0 });
  });

  it('redacts everything nested under a secret field in JSON originals', () => {
    for (const [doc, mime] of [
      ['{"token":{"value":"hunter7"}}', 'application/json'],
      ['{"password":[{"note":"hunter7"}, 42]}\n', 'application/x-ndjson'],
      ['{"auth":{"api_key":[{"v":[7777777]}]}}', 'application/json'],
    ] as const) {
      const out = redactOriginal(Buffer.from(doc), mime);
      expect(out.count, doc).toBeGreaterThan(0);
      expect(out.bytes.toString(), doc).not.toMatch(/hunter7|7777777|"42"|:42/);
    }
  });

  it('remaps every equivalent policy rule, keeps source labels whole, and keeps teams apart', () => {
    const { db, config } = setup();
    const t = new Date().toISOString();
    const key = `sk-${'a'.repeat(20)}`;
    // Project: the record's spelling is detected; the deny rule's uppercase spelling is not, but matches it.
    const p1 = ingestBatch(db, config, item({ source_ref: 'q1', project: 'x' }), 'claude-code')[0]!.record_id!;
    db.prepare('UPDATE records SET project = ? WHERE id = ?').run(key, p1);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout', team: 'research' });
    db.prepare('UPDATE records SET origin_principal_id = ? WHERE id = ?').run(bot.id, p1);
    const policy = { read: { team: true, allow: [], deny: [{ field: 'project', value: key.toUpperCase() }] }, write: { project: 'Agent inbox', perHour: 60 } };
    db.prepare('UPDATE principals SET policy = ? WHERE id = ?').run(JSON.stringify(policy), bot.id);
    expect(readable(db, getPrincipal(db, bot.id)!, p1)).toBe(false);
    // Source: two items of one credential-bearing source (one without a reference) stay one source.
    const s1 = ingestBatch(db, config, item({ source_ref: 's1' }), 'claude-code')[0]!.record_id!;
    const s2 = ingestBatch(db, config, item({ source_ref: 's2' }), 'claude-code')[0]!.record_id!;
    db.prepare("UPDATE records SET source = ?, source_ref = NULL WHERE id IN (?, ?)").run(key, s1, s2);
    // Teams: two different credential-bearing teams stay two teams.
    const a = createPrincipal(db, { kind: 'agent', name: 'A' });
    const b = createPrincipal(db, { kind: 'agent', name: 'B' });
    db.prepare('UPDATE principals SET team = ? WHERE id = ?').run(`sk-${'b'.repeat(20)}`, a.id);
    db.prepare('UPDATE principals SET team = ? WHERE id = ?').run(`sk-${'c'.repeat(20)}`, b.id);
    const out = redactStored(db, config, { apply: true });
    expect(out.disabledBots).toBe(3); // the policy's bot and both team members
    db.prepare("UPDATE principals SET status = 'active'").run();
    expect(readable(db, getPrincipal(db, bot.id)!, p1)).toBe(false); // the deny still holds
    expect(getRecord(db, s1)!.source).toBe(getRecord(db, s2)!.source);
    expect(getPrincipal(db, a.id)!.team).not.toBe(getPrincipal(db, b.id)!.team);
    expect(JSON.stringify(db.prepare('SELECT team, policy FROM principals').all())).not.toMatch(/sk-a{20}|sk-b{20}|sk-c{20}|SK-A{20}/);
    void t;
  });

  it('follows credential-bearing policy rules back to their records, and never reuses an existing name', () => {
    const { db, config } = setup();
    // Reverse case: the record's spelling is not detected, the deny rule's spelling is.
    const upper = `SK-${'A'.repeat(20)}`;
    const rec = ingestBatch(db, config, item({ source_ref: 'r1', project: 'x' }), 'claude-code')[0]!.record_id!;
    db.prepare('UPDATE records SET project = ? WHERE id = ?').run(upper, rec);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout', team: 'research' });
    db.prepare('UPDATE records SET origin_principal_id = ? WHERE id = ?').run(bot.id, rec);
    const policy = { read: { team: true, allow: [], deny: [{ field: 'project', value: upper.toLowerCase() }] }, write: { project: 'Agent inbox', perHour: 60 } };
    db.prepare('UPDATE principals SET policy = ? WHERE id = ?').run(JSON.stringify(policy), bot.id);
    // Team collision: a different, active team already uses the name the stand-in would take.
    const secretTeam = `sk-${'d'.repeat(20)}`;
    const inSecretTeam = createPrincipal(db, { kind: 'agent', name: 'Inside' });
    db.prepare('UPDATE principals SET team = ? WHERE id = ?').run(secretTeam, inSecretTeam.id);
    const teamRecord = saveMemory(db, getPrincipal(db, inSecretTeam.id)!, { title: 'Team note', content_md: 'For the secret team only.' }) as { record_id: string };
    const neighbour = createPrincipal(db, { kind: 'agent', name: 'Neighbour', team: `redacted-team-${sha256hex(secretTeam).slice(0, 16)}` });
    expect(readable(db, neighbour, teamRecord.record_id)).toBe(false);

    redactStored(db, config, { apply: true });
    db.prepare("UPDATE principals SET status = 'active'").run();
    expect(getRecord(db, rec)!.project).not.toBe(upper); // the record follows the rule
    expect(readable(db, getPrincipal(db, bot.id)!, rec)).toBe(false); // so the deny still holds
    expect(getPrincipal(db, inSecretTeam.id)!.team).not.toBe(getPrincipal(db, neighbour.id)!.team);
    expect(readable(db, getPrincipal(db, neighbour.id)!, teamRecord.record_id)).toBe(false); // no merged teams
  });

  it('reports a committed redaction even when compaction throws', () => {
    const { db, config } = setup();
    ingestBatch(db, config, item({ source_ref: 'f1' }), 'claude-code');
    const exec = db.exec.bind(db);
    const spy = vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      if (sql === 'VACUUM') throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      return exec(sql);
    });
    try {
      expect(() => redactStored(db, config, { apply: true })).toThrow(/Redaction committed, but rebuilding the search index or compacting the database failed/);
    } finally {
      spy.mockRestore();
    }
    expect(db.prepare("SELECT outcome FROM audit_log WHERE action = 'maintenance.redact_stored'").get()).toEqual({ outcome: 'error' });
  });

  it('cleans policy labels without widening any bot access, and disables the bot for review', () => {
    const { db, config } = setup();
    const secretProject = 'Ops {"password":["hunter5"]}';
    const denied = ingestBatch(db, config, item({ source_ref: 'p1', project: 'Ops' }), 'claude-code')[0]!.record_id!;
    db.prepare('UPDATE records SET project = ? WHERE id = ?').run(secretProject, denied); // stored before the rule existed
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout', team: 'research' });
    db.prepare('UPDATE records SET origin_principal_id = ? WHERE id = ?').run(bot.id, denied); // readable through team reads...
    const policy = { read: { team: true, allow: [], deny: [{ field: 'project', value: secretProject.toUpperCase() }] }, write: { project: 'Agent inbox', perHour: 60 } };
    db.prepare('UPDATE principals SET policy = ? WHERE id = ?').run(JSON.stringify(policy), bot.id); // ...but denied
    expect(readable(db, getPrincipal(db, bot.id)!, denied)).toBe(false);
    expect(redactStored(db, config, { apply: true })).toMatchObject({ disabledBots: 1 });
    const after = getPrincipal(db, bot.id)!;
    expect(after.status).toBe('disabled');
    expect(after.policy).not.toContain('hunter5');
    expect(getRecord(db, denied)!.project).not.toContain('hunter5');
    // Re-enabled by the owner, the cleaned deny rule still hides the cleaned record.
    db.prepare("UPDATE principals SET status = 'active' WHERE id = ?").run(bot.id);
    expect(readable(db, getPrincipal(db, bot.id)!, denied)).toBe(false);
  });

  it('reports cleanup as incomplete while another connection keeps old pages in the WAL', () => {
    const { config } = setup();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-wal-')), 'tb.db');
    const db = openDb(file);
    ingestBatch(db, config, item({ source_ref: 'w1', body_md: 'Tool said {"password":"hunter6"}' }), 'claude-code');
    db.prepare("UPDATE records SET body_md = 'Tool said {\"password\":\"hunter6\"}' WHERE source_ref = 'w1'").run(); // as stored before the rule
    const reader = openDb(file);
    reader.prepare('BEGIN').run();
    reader.prepare('SELECT COUNT(*) FROM records').get(); // holds a read snapshot
    db.pragma('busy_timeout = 100');
    expect(() => redactStored(db, config, { apply: true })).toThrow(/could not be compacted/);
    reader.prepare('COMMIT').run();
    reader.close();
    expect(redactStored(db, config, { apply: true }).applied).toBe(true); // completes once readers are done
    db.close();
    expect(fs.readFileSync(file).toString('latin1')).not.toContain('hunter6');
  });

  it('does not replace originals while a backup is running', async () => {
    const { db, config } = setup();
    config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lock-'));
    const release = acquireBackupLock(config.backupsDir);
    try {
      expect(() => redactStored(db, config, { apply: true })).toThrow(/backup is running/);
    } finally {
      release();
    }
    expect(redactStored(db, config, { apply: true }).applied).toBe(true);
  });

  it('redacts AWS credential settings in assignments and fields; code naming them is left alone', () => {
    for (const text of [
      'export AWS_SECRET_ACCESS_KEY=abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ',
      'AWS_SESSION_TOKEN="FwoGZXIvYXdzEJrSyntheticSessionTokenValue0123456789abcdef"',
      '[default]\naws_secret_access_key = abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ',
      '$env:AWS_SECRET_ACCESS_KEY = "abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ"',
      'MY_APP_AWS_SESSION_TOKEN=FwoGZXIvYXdzEJrSyntheticSessionTokenValue',
      '{"AWS_SECRET_ACCESS_KEY": "shortval"}',
      '{"Credentials": {"SecretAccessKey": "abcdefghijABCDEFGHIJabcd", "SessionToken": "tokval"}}',
      'const c = { secretAccessKey: "abcdefghijABCDEFGHIJabcdefghij" }',
    ]) {
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThanOrEqual(1);
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      expect(out.text, text).not.toMatch(/abcdefghijABCDEFGHIJ|FwoGZX|shortval|tokval/);
      expect(redactSecrets(out.text), text).toEqual({ text: out.text, count: 0 });
    }
    // Prefixed names in structured data: decoded JSON originals and CSV headers.
    const json = redactOriginal(Buffer.from(JSON.stringify({ env: { MY_AWS_SECRET_ACCESS_KEY: 'plainletterskeyvalue', MY_APP_AWS_SESSION_TOKEN: 'tok' } })), 'application/json');
    expect(json.bytes.toString()).not.toMatch(/plainletterskeyvalue|"tok"/);
    const csv = redactOriginal(Buffer.from('user,MY_APP_AWS_SESSION_TOKEN\nalice,plainletterskeyvalue\n'), 'text/csv');
    expect(csv.bytes.toString()).not.toContain('plainletterskeyvalue');
    for (const text of ['sessionToken: process.env.SESSION', 'const sessionToken: string = getToken();', 'Set AWS_SECRET_ACCESS_KEY=$AWS_SECRET']) {
      expect(redactSecrets(text).count, text).toBe(0);
    }
  });
  it('redacts credential settings with a prefix, in assignments and fields', () => {
    for (const text of [
      'DATABASE_PASSWORD=examplePassword123',
      'export GOOGLE_CLIENT_SECRET=GOCSPX-AbCdEfGh1234567890abcdef',
      'STRIPE_API_KEY: "skExampleValue1234567"',
      '{"dbPassword": "plainvalue"}',
      '{"GOOGLE_CLIENT_SECRET": "plainvalue"}',
      '{"github_token": "plainvalue"}',
    ]) {
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThanOrEqual(1);
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      expect(out.text, text).not.toMatch(/examplePassword123|AbCdEfGh|skExampleValue|plainvalue/);
      expect(redactSecrets(out.text), text).toEqual({ text: out.text, count: 0 });
    }
    for (const text of ['max_tokens: 4096', 'const password = await ask("Password")', '{"tokens_used": 5, "max_tokens": 100}', 'tokenizer = loadTokenizer()']) {
      expect(redactSecrets(text).count, text).toBe(0);
    }
  });
  it('redacts dotted and spaced field names, and cookies in headers, JSON and curl', () => {
    for (const text of [
      '{"spring.datasource.password":"hunter2"}',
      String.raw`{"msg":"{\"spring.datasource.password\":\"hunter2\"}"}`,
      '{"Database Password": "hunter2"}',
      '{"db:password": "hunter2"}',
      'Cookie: session=QC58exampleSessionCredential987654',
      'Set-Cookie: sid=hunter2value; Path=/; HttpOnly',
      `curl -b 'session=hunter2value' https://x.test`,
      'curl --cookie "sid=hunter2value" https://x.test',
      String.raw`{"command":"curl -H \"Cookie: sid=hunter2value\" x"}`,
      '{"headers":{"Cookie":"session=QC58exampleSessionCredential987654"}}',
      // Quoted values and arguments.
      `curl -b 'theme=light; session=hunter2value' https://x.test`,
      'Cookie: sid="hunter2value"; theme=light',
      String.raw`curl -H "Cookie: sid=\"hunter2value\"" x`,
      String.raw`{"c":"curl -b \"a=1; session=hunter2value\" x"}`,
      'curl --cookie="a=1; sid=hunter2value" https://x.test',
      // Pieces the shell joins into one argument, and continued lines.
      'curl -b "theme=dark; ""sid=hunter2value" https://x.test',
      'curl -b "theme=dark; \\\n sid=hunter2value" https://x.test',
      'curl -H "Cookie: a=1; ""sid=hunter2value" https://x.test',
      'Cookie: a=1; \\\n sid=hunter2value',
      'curl.exe -b sid=`\n    hunter2value https://x.test',
      'curl -b ^\n  sid=hunter2value https://x.test',
      "curl -b \\\n   'sid=hunter2value' https://x.test",
      'Cookie: $Version=1; sid=hunter2value',
      'curl -b "$EXTRA; sid=hunter2value" https://x.test',
      'curl.exe -b theme=dark`;` sid=hunter2value https://x.test',
      'curl -b theme=dark;^ sid=hunter2value https://x.test',
      'curl -bsid=hunter2value https://x.test',
      'curl -b"sid=hunter2value" https://x.test',
      'curl -sSb "sid=hunter2value" https://x.test',
      'curl -sSbsid=hunter2value https://x.test',
      'curl -sSpbsid=hunter2value https://x.test',
      'curl -ab "sid=hunter2value" https://x.test',
      'COOKIE: sid=hunter2value',
      'curl -sSb"sid=hunter2value" https://x.test',
      '{"command":"curl -sSb\\"sid=hunter2value\\" https://x.test"}',
      '{"command":"curl -b\\"sid=hunter2value\\" https://x.test"}',
      'curl.exe -b "theme=`"dark`"; sid=hunter2value" https://x.test',
      '{"command":"curl.exe -b \\"theme=`\\"dark mode`\\"; sid=hunter2value\\" https://x.test"}',
      '{"command":"curl.exe -H \\"Cookie: theme=`\\"dark mode`\\"; sid=hunter2value\\" https://x.test"}',
      `curl -H "Cookie: a=${'x'.repeat(3000)}; b=${'y'.repeat(3000)}; c=${'z'.repeat(3000)}; sid=hunter2value" https://x.test`,
    ]) {
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThanOrEqual(1);
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      expect(out.text, text).not.toMatch(/hunter2|QC58example/);
      expect(redactSecrets(out.text), text).toEqual({ text: out.text, count: 0 });
    }
    for (const text of ['cookie: chocolate chip', 'git checkout -b feature-x', 'Set the cookie: banner on', '{"cookie_consent": true}', 'mvn -Dbar=1 -Dmode=fast package', 'git branch -verbose', 'curl -obar=1 https://x.test']) {
      expect(redactSecrets(text).count, text).toBe(0);
    }
  });
  it('redacts passwords in URLs, keeping scheme, user and host', () => {
    for (const text of [
      'postgresql://dbuser:ExamplePass123456@db.example.test:5432/tensorbank',
      'DATABASE_URL="mongodb+srv://admin:hunterpass99@cluster0.example.net/db"',
      'https://user:p%40ssw0rdvalue@host.example/path',
      'redis://:redispassvalue77@cache.example:6379',
      "psql 'postgresql://dbuser:$tr0ngPass123!@db.example.test/app'",
      'postgres://u:$lowercasepass@db.example.test/app',
    ]) {
      const out = redactSecrets(text);
      expect(out.count, text).toBe(1);
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      expect(out.text, text).not.toMatch(/ExamplePass|hunterpass|ssw0rd|redispass|tr0ngPass|lowercasepass/);
      expect(out.text, text).toMatch(/:\/\/[^@]*\[REDACTED:url-password\]@/);
      expect(redactSecrets(out.text), text).toEqual({ text: out.text, count: 0 });
    }
    expect(safeErrorText(new Error('connect failed: postgresql://u:ExamplePass123456@h/db'))).not.toContain('ExamplePass');
    for (const text of ['https://example.com:8080/path?a=b', 'postgres://user:$DB_PASS@host/db', 'git@github.com:org/repo.git', 'see http://a:b c@d']) {
      expect(redactSecrets(text).count, text).toBe(0);
    }
  });
  it('header redaction stays linear on long runs of spaces and text', () => {
    const t0 = Date.now();
    for (const s of [
      `Authorization:${' '.repeat(200_000)}x`,
      `Authorization: Bearer${' '.repeat(200_000)}x`,
      `Authorization: ${'x'.repeat(200_000)}`,
      `Authorization: "${' '.repeat(200_000)}x`,
      'authorization:'.repeat(20_000),
      `Authorization: Digest ${'a'.repeat(200_000)}`,
    ]) {
      findSecrets(s);
      redactSecrets(s);
    }
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('finds secret-field values of any length and form', () => {
    for (const text of [
      `{"password":"can'tguess"}`,
      String.raw`{"password":"back\\slash\"quote"}`,
      `{"password":"${'a'.repeat(501)}"}`,
      '{"token":123e4}',
      String.raw`{\"api_key\":\"abc\\\"def\"}`,
      `{"password": 'mixedquote'}`,
      `{'password': "mixedquote"}`,
      String.raw`{\"password\": 'mixedquote'}`,
      `{"token":${'7'.repeat(450)}}`,
      '{"password":["mixed1"]}',
      '{"Authorization": [ "Basic mixedQ=" ]}',
      String.raw`{\"token\":[[\"mixed2\"], 7777]}`,
      '{"password":[null,"mixed3"]}',
      '{"password":[{"note":"mixed4"}, false, "mixed5"]}',
      '{"token": {"value": "mixed6"}}',
      '{\n  "password": [\n    "mixed7"\n  ]\n}',
      `{"password":${'['.repeat(12)}"mixed8"${']'.repeat(12)}}`,
      '{"password":[1, @@ "mixed9"]}',
      '{"password":[1, @@ "]mixed10", "mixed11"]}',
      `{"password":${'['.repeat(10)}"${']'.repeat(10)}mixed12"${']'.repeat(10)}}`,
      '{"password":["prefix\n]mixed13"]}',
      String.raw`{"password":"mixed14"}`,
      String.raw`{\"api\\u005fkey\":\"mixed15\"}`,
      // A fully \u-escaped name, JSON-encoded inside a string up to three more times.
      ...[1, 2, 3].map((times) => {
        const name = [...'client_secret'].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
        let s = `{"${name}":"mixed16"}`;
        for (let i = 0; i < times; i++) s = JSON.stringify(s);
        return s;
      }),
      // Pretty-printed JSON inside a string: its whitespace is escaped (\n), around the colon too.
      String.raw`{"output":"{\n  \"password\"\n  :\n  \"mixed17\"\n}"}`,
      JSON.stringify(String.raw`{"output":"{\n  \"token\":\n  [\n    \"mixed18\"\n  ]\n}"}`),
      // A value that can't be read (a variable): the rest of its line goes.
      '{"password": mixedvar}',
      // A value that runs on past what looks like a scalar or a string.
      '{"password": null-mixedA}',
      '{"password": true-mixedB}',
      "{'password': false/mixedC}",
      '{"password": 123/mixedD}',
      '{"password": "x"mixedE}',
      String.raw`{\"token\": 77\\mixedF}`,
      // An unquoted marker (from an earlier version) doesn't excuse what follows it.
      '{"password": [REDACTED:field] mixedG}',
      // Unterminated at the end of a line.
      '{"password": "mixedH\nnext line',
      // A quote that isn't the end of the string the JSON sits in: another literal follows.
      String.raw`{"command":"config = {\"password\": '' 'mixedI'}"}`,
      String.raw`{\"password\": '' "mixedJ"}`,
    ]) {
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThanOrEqual(1);
      expect(findSecrets(text).length, text).toBeGreaterThan(0); // so memory saves refuse it too
      expect(out.text, text).not.toMatch(/guess|slash|quote|aaaa|123e4|abc|def|mixed|7777/);
      expect(redactSecrets(out.text), text).toEqual({ text: out.text, count: 0 }); // redacted text stays as it is
    }
    expect(redactSecrets('{"pin":"1234","tokens_used":5}').count).toBe(0);
    // HTTP Authorization headers, raw and inside commands (JSON-escaped too).
    for (const text of [
      'curl -H "Authorization: Basic c3ludGhldGljOnBhc3N3b3Jk" https://example.test',
      'Authorization: Bearer opaqueTokenValue123',
      String.raw`{"command":"curl -H \"Proxy-Authorization: Basic c3ludGhldGlj\" x"}`,
      'authorization:token zzyyxxwwvv',
      // Any scheme, and short values after a known one.
      'Authorization: SSWS ExampleOpaqueCredential48',
      'Authorization: ApiToken ExampleOpaqueCredential48',
      'Authorization: Basic YTp4',
      `curl -H 'Authorization: SSWS ExampleOpaqueCredential48' https://x.test`,
      'headers:\n  authorization: "ApiToken ExampleOpaqueCredential48"',
      'Authorization: YTp4',
      // Shell line continuations inside the value (bash \, PowerShell `, cmd ^).
      'curl -H "Authorization: Bearer \\\n  opaqueTokenValue123" https://x.test',
      'Authorization: Bearer `\r\n  opaqueTokenValue123',
      'Authorization: \\\n  Bearer opaqueTokenValue123',
      'curl -H "Authorization: SSWS ^\n zzyyxxwwvv00"',
      'Authorization: Digest username="review-user", \\\n  response="1234567890abcdef1234567890abcdef"',
      // A continuation inside the scheme or the credential: the shell joins the pieces.
      'curl -H "Authorization: Bearer abc\\\ndef0123456789" https://x.test',
      'curl -H "Authorization: Bea\\\nrer opaqueTokenValue123" x',
      'Authorization: Dig\\\nest username="review-user", response="1234567890abcdef1234567890abcdef"',
      // Shell-escaped spaces join the words into one argument.
      'curl.exe -H Authorization:` Bearer` opaqueTokenValue123 https://example.test',
      'curl -H Authorization:^ Bearer^ opaqueTokenValue123',
      'curl -H Authorization:\\ Bearer\\ opaqueTokenValue123 https://example.test',
      // Quoted pieces joined across a continuation.
      'curl -H "Authorization: Bearer ""opaqueTokenValue123" https://example.test',
      'curl -H "Authorization: Bearer "\\\n"opaqueTokenValue123" https://example.test',
      // Quoted parameterised schemes.
      String.raw`Authorization: \"Digest username=\"review-user\", response=\"1234567890abcdef1234567890abcdef\"\"`,
      String.raw`{\"msg\":\"curl -H authorization: \\\"AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/x, Signature=fe5f80f77d5fa3be\\\" x\"}`,
      String.raw`Authorization: \"Bearer opaqueTokenValue123\"`,
      `Authorization: 'Digest username="review-user", nonce="noncevalue123", response="1234567890abcdef1234567890abcdef"'`,
      'authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261023/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024"',
      // Parameterised schemes: every parameter is credential material.
      'Authorization: Digest username="review-user", nonce="noncevalue123", response="1234567890abcdef1234567890abcdef"',
      String.raw`{"command":"curl -H \"Authorization: Digest username=\\\"c3ludGhl\\\", response=\\\"opaqueToken\\\"\" x"}`,
      `Authorization: Digest username*=UTF-8''review-user, nonce="noncevalue123", response="1234567890abcdef1234567890abcdef"`,
      String.raw`{"command":"curl -H \"Authorization: Digest username*=UTF-8''c3ludGhl, response=\\\"opaqueToken\\\"\" x"}`,
      `{"command":"curl -H 'Proxy-Authorization: Digest , nonce=\\"noncevalue1\\"' x"}`,
      // As JSON fields (decoded, a dictionary, escaped JSON).
      '{"Proxy-Authorization": "Basic c3ludGhldGljOnBhc3N3b3Jk"}',
      "{'proxy_authorization': 'zzyyxx-value'}",
      String.raw`{\"Proxy-Authorization\":\"opaqueTokenValue\"}`,
    ]) {
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThanOrEqual(1);
      expect(findSecrets(text).length, text).toBeGreaterThan(0); // memory saves refuse it
      expect(out.text, text).not.toMatch(/c3ludGhl|opaqueToken|zzyyxx|review-user|noncevalue|1234567890abcdef|ExampleOpaque|YTp4|AKIDEXAMPLE|fe5f80f77d|def0123456789/);
      expect(redactSecrets(out.text), text).toEqual({ text: out.text, count: 0 });
    }
    // Shell variables and already-redacted values are left alone.
    expect(redactSecrets('curl -H "Authorization: Bearer $TOKEN"').count).toBe(0);
    expect(redactSecrets('Authorization: Bearer [REDACTED:jwt]').text).toBe('Authorization: Bearer [REDACTED:jwt]');
    // A scheme alone, and prose, are not credentials.
    for (const text of ['Authorization: Bearer', 'Step 2, authorization: ask Tom first', 'Authorization: Foo [REDACTED:authorization]']) expect(redactSecrets(text).count, text).toBe(0);
    expect(redactSecrets('Authorization: Basic YTp4, then retry').text).toBe('Authorization: Basic [REDACTED:authorization], then retry');
    // What follows a properly ended value is kept.
    for (const [text, kept] of [
      ['{"password": "x", "keep": "kept1"}', 'kept1'],
      ['{"token":5}\nkept2', 'kept2'],
      [String.raw`{\"token\":\"x\"}\n kept3`, 'kept3'],
      [String.raw`"{\"password\": 42}" kept4`, 'kept4'],
    ]) {
      expect(redactSecrets(text!).text, text).toContain(kept);
    }
  });

  it('keeps what follows a failed-closed value through JSON decoding and re-encoding', () => {
    // A tool input redacted as decoded JSON, re-encoded, then redacted again as text (the collector's
    // and the server's passes): the unreadable value's replacement is a string, not a broken array.
    const count = { n: 0 };
    const input = redactJsonValue({ command: 'config = {"password": mixedvar}\nls -la' }, count);
    const body = `${JSON.stringify(input)}\nA later message that stays.`;
    const out = redactSecrets(body);
    expect(count.n).toBe(1);
    expect(out.text).not.toContain('mixedvar');
    expect(out.text).toContain('ls -la');
    expect(out.text).toContain('A later message that stays.');
    expect(out.count).toBe(0);
  });

  it('refuses a collector name that is a credential, before auditing anything', () => {
    const { db, config } = setup();
    expect(() => ingestBatch(db, config, '', `sk-proj-${'ab12'.repeat(8)}`)).toThrow(/collector name/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()).toEqual({ n: 0 });
  });

  it('rejects bad lines on their own and audits the batch', () => {
    const { db, config } = setup();
    const out = ingestBatch(db, config, ['not json', item({ source: 'Bad Source' }), item({ title: '' }), item()].join('\n'), 'claude-code');
    expect(out.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected', 'created']);
    expect(out[0]).toMatchObject({ line: 1, error: 'invalid JSON' });
    const a = db.prepare("SELECT actor, outcome, detail FROM audit_log WHERE action = 'ingest.batch'").get() as { actor: string; outcome: string; detail: string };
    expect(a).toMatchObject({ actor: 'collector:claude-code', outcome: 'rejected' });
    expect(JSON.parse(a.detail)).toMatchObject({ protocol: 1, created: 1, rejected: 3 });
  });
});

describe('stored cleanup: limits and newer tables', () => {
  it('remaps connection limits with the records they deny, and cleans watches, commitments and people', () => {
    const { db, config } = setup();
    const token = `ghp_${'a1'.repeat(18)}`;
    const proj = `Proj ${token}`;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET project = ? WHERE id = ?').run(proj, rec);
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'project', value: proj }]));
    expect(readable(db, getPrincipal(db, chat.id)!, rec)).toBe(false);
    db.prepare("INSERT INTO watches (id, question, project, active, created_at) VALUES ('w1', ?, NULL, 1, 'x')").run(`Anything on curl -sSbsid=hunter2value?`);
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('c1', 'commitment', ?, 'Plan.', ?, 'open', 0, 'f', 'x', 'x')").run(`Rotate ${token}`, rec);
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('e1', 'person', ?, 0, 'x', 'x')").run(`Bot ${token}`);
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', ?, ?, 'e1')").run(`bot ${token}`, `Bot ${token}`);
    redactStored(db, config, { apply: true });
    const limited = getPrincipal(db, chat.id)!;
    expect(readable(db, limited, rec)).toBe(false); // still denied, under the stand-in name
    expect(JSON.parse(limited.read_limits!)[0].value).toBe(getRecord(db, rec)!.project);
    const all = JSON.stringify([db.prepare('SELECT question FROM watches').all(), db.prepare('SELECT text FROM commitments').all(), db.prepare('SELECT name FROM entities').all(), db.prepare('SELECT alias, alias_key FROM entity_aliases').all()]);
    expect(all).not.toMatch(/hunter2value|a1a1a1a1a1/);
  });
});