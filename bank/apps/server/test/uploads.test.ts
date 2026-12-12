import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { redactDelimited } from '../src/csv.js';
import { getRecord, getTags } from '../src/records.js';
import { findSecrets, redactSecrets } from '../src/secrets.js';
import { EXPORT_LIMITS, jsonArrayItems, renderConversation, type ExportConversation } from '../src/uploads/chatgpt-export.js';
import { extractDocument, htmlToMarkdown, PDF_LIMITS } from '../src/uploads/extract.js';
import { exportJob, ingestUpload, startExportImport } from '../src/uploads/index.js';
import { openZipBuffer, openZipFile } from '../src/uploads/zip.js';
import { makeDeps } from './helpers.js';

/** Deps whose originals go to a temporary folder. */
function deps() {
  const d = makeDeps();
  d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-upload-art-'));
  return d;
}

/** A ZIP archive (deflated or stored entries), as an archiver writes one. */
function makeZip(entries: { name: string; data: Buffer | string; store?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const comp = e.store ? data : zlib.deflateRawSync(data);
    const name = Buffer.from(e.name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(e.store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(e.store ? 0 : 8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}

/** A one-page PDF whose text layer says `text` (offsets approximate: readers rebuild the table). */
function makePdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const DOCX_XML = `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Pricing &amp; plans</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">We charge </w:t></w:r><w:r><w:t>once.</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr><w:r><w:t>No subscription</w:t></w:r></w:p>
</w:body></w:document>`;

describe('ZIP reader', () => {
  it('lists and reads stored and deflated entries, from memory and from a file', async () => {
    const zip = makeZip([
      { name: 'a.txt', data: 'hello zip', store: true },
      { name: 'dir/b.json', data: '{"x": 1}'.repeat(1000) },
    ]);
    const mem = await openZipBuffer(zip);
    expect(mem.entries.map((e) => e.name)).toEqual(['a.txt', 'dir/b.json']);
    expect((await mem.read(mem.entries[0]!, 100)).toString()).toBe('hello zip');
    expect((await mem.read(mem.entries[1]!, 1 << 20)).toString()).toBe('{"x": 1}'.repeat(1000));
    await expect(mem.read(mem.entries[1]!, 100)).rejects.toThrow(/too large/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-zip-'));
    try {
      fs.writeFileSync(path.join(dir, 'x.zip'), zip);
      const file = await openZipFile(path.join(dir, 'x.zip'));
      expect((await file.read(file.entries[1]!, 1 << 20)).length).toBe(8000);
      await file.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await expect(openZipBuffer(Buffer.from('not a zip at all'))).rejects.toThrow(/Not a ZIP/);
  });
});

describe('document text', () => {
  it('reads Markdown, text, HTML, CSV and JSON', async () => {
    expect(await extractDocument('notes.md', Buffer.from('# Launch plan\n\nWe launch in May.'))).toMatchObject({ title: 'Launch plan', format: 'markdown' });
    expect(await extractDocument('todo_list.txt', Buffer.from('﻿buy milk\r\n'))).toMatchObject({ title: 'todo list', body: 'buy milk', format: 'text' });
    const html = htmlToMarkdown('<html><head><title>Page &amp; title</title><script>alert(1)</script></head><body><h2>Intro</h2><p>See <a href="https://example.test/x">the docs</a>.</p><ul><li>One</li><li>Two</li></ul></body></html>');
    expect(html.title).toBe('Page & title');
    expect(html.body).toContain('## Intro');
    expect(html.body).toContain('[the docs](https://example.test/x)');
    expect(html.body).toContain('- One');
    expect(html.body).not.toContain('alert');
    expect((await extractDocument('t.csv', Buffer.from('a,b\n1,2\n'))).body).toBe('```csv\na,b\n1,2\n```');
    expect((await extractDocument('d.json', Buffer.from('{"a":1}'))).body).toBe('```json\n{\n  "a": 1\n}\n```');
  });

  it('reads Word documents and PDFs', async () => {
    const docx = makeZip([
      { name: 'word/document.xml', data: DOCX_XML },
      { name: 'docProps/core.xml', data: '<cp:coreProperties><dc:title>Pricing memo</dc:title></cp:coreProperties>' },
    ]);
    const d = await extractDocument('memo.docx', docx);
    expect(d).toMatchObject({ title: 'Pricing memo', format: 'docx' });
    expect(d.body).toBe('# Pricing & plans\n\nWe charge once.\n\n- No subscription');
    const p = await extractDocument('report.pdf', makePdf('Hello PDF world'));
    expect(p.format).toBe('pdf');
    expect(p.body).toContain('Hello PDF world');
  });

  it('refuses what it cannot read, saying why', async () => {
    await expect(extractDocument('sheet.xlsx', Buffer.from('PK...'))).rejects.toThrow(/CSV/);
    await expect(extractDocument('photo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]))).rejects.toThrow(/isn't text/);
    await expect(extractDocument('empty.md', Buffer.alloc(0))).rejects.toThrow(/empty/);
    await expect(extractDocument('broken.docx', Buffer.from('nope'))).rejects.toThrow(/could not be opened/);
  });
});

const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`;

describe('hardening', () => {
  it('redacts before cutting titles and bodies to size', async () => {
    const { db, config } = deps();
    const title = `# ${'t'.repeat(190)} ${TOKEN}\n\nbody`;
    const body = `# Short\n\n${'b'.repeat(1_900_000 - 30)} ${TOKEN} end`;
    for (const text of [title, body]) {
      const out = await ingestUpload(db, config, Buffer.from(text), { name: `${Math.random()}.md` });
      expect(out.status).toBe('created');
      const r = getRecord(db, (out as { record_id: string }).record_id)!;
      expect(r.title + r.body_md).not.toMatch(/ghp_[A-Za-z0-9]{4,}/);
    }
  });

  it("keeps a PDF's or Word file's text, not the file; checks tags as typed", async () => {
    const { db, config } = deps();
    const docx = makeZip([{ name: 'word/document.xml', data: DOCX_XML }]);
    const out = await ingestUpload(db, config, docx, { name: 'memo.docx' });
    const r = getRecord(db, (out as { record_id: string }).record_id)!;
    const art = db.prepare('SELECT mime, filename FROM artifacts WHERE sha256 = ?').get(r.original_sha256) as { mime: string; filename: string };
    expect(art).toEqual({ mime: 'text/markdown', filename: 'memo.docx.md' });
    expect(r.body_md).toContain("the file itself isn't kept");
    expect(await ingestUpload(db, config, Buffer.from('x'), { name: 'a.md', tags: ['password="exampleabc123456"'] })).toMatchObject({ status: 'rejected' });
  });

  it("keeps a Word file's whole text as its original, however long the record's body is cut", async () => {
    const { db, config } = deps();
    const long = 'w'.repeat(2_100_000);
    const xml = `<w:document><w:body><w:p><w:r><w:t>${long}</w:t></w:r></w:p><w:p><w:r><w:t>THE-END</w:t></w:r></w:p></w:body></w:document>`;
    const out = await ingestUpload(db, config, makeZip([{ name: 'word/document.xml', data: xml }]), { name: 'long.docx' });
    const r = getRecord(db, (out as { record_id: string }).record_id)!;
    expect(r.body_md).not.toContain('THE-END');
    const art = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(r.original_sha256) as { storage: string };
    expect(fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8')).toContain('THE-END');
  });

  it("keeps a web page's redacted text, not the page (entities can hide a credential from the rules)", async () => {
    const { db, config } = deps();
    const encoded = [...TOKEN].map((ch) => `&#${ch.charCodeAt(0)};`).join('');
    const out = await ingestUpload(db, config, Buffer.from(`<html><body><p>Key: ${encoded}</p></body></html>`), { name: 'page.html' });
    const r = getRecord(db, (out as { record_id: string }).record_id)!;
    expect(r.body_md).not.toContain(TOKEN);
    const art = db.prepare('SELECT mime, storage FROM artifacts WHERE sha256 = ?').get(r.original_sha256) as { mime: string; storage: string };
    expect(art.mime).toBe('text/markdown');
    const kept = fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8');
    expect(kept).not.toContain(TOKEN);
    expect(kept).not.toContain('&#103;');
  });

  it('JSON is redacted value by value whatever its size, numbers kept exactly; invalid JSON is refused', async () => {
    const escaped = `\\u0067${TOKEN.slice(1)}`; // the token with its first letter escaped
    const big = `{"notes":"${escaped}","id":9007199254740993,"filler":"${'x'.repeat(2_100_000)}"}`;
    const d = await extractDocument('data.json', Buffer.from(big));
    expect(d.body).not.toContain(TOKEN.slice(1));
    expect(d.body).toContain('9007199254740993');
    await expect(extractDocument('bad.json', Buffer.from(`{"notes": "${escaped}",`))).rejects.toThrow(/valid JSON/);
  });

  it("keeps each exported conversation's own JSON as its original (numbers exact)", async () => {
    const { db, config } = deps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-export-raw-'));
    try {
      const raw = JSON.stringify([conversation()]).replace('"default_model_slug":"gpt-6"', '"default_model_slug":"gpt-6","big":9007199254740993');
      const file = path.join(dir, 'conversations.json');
      fs.writeFileSync(file, raw);
      const job = startExportImport(db, config, file, 'conversations.json');
      for (let i = 0; i < 500 && exportJob(job.id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
      const rec = db.prepare("SELECT original_sha256 FROM records WHERE source = 'chatgpt-export'").get() as { original_sha256: string };
      const art = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(rec.original_sha256) as { storage: string };
      expect(fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8')).toContain('9007199254740993');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a conversation holding millions of small values is refused before it is parsed', async () => {
    const nodes = EXPORT_LIMITS.conversationNodes;
    EXPORT_LIMITS.conversationNodes = 1000;
    try {
      const text = `[{"a":[${Array.from({ length: 5000 }, () => '0').join(',')}]}]`;
      await expect((async () => {
        for await (const _ of jsonArrayItems(Readable.from([Buffer.from(text)]))) void _;
      })()).rejects.toThrow(/too complex/);
    } finally {
      EXPORT_LIMITS.conversationNodes = nodes;
    }
  });

  it('redacts the cells of credential columns in CSV and TSV, quoted or not; refuses a broken table', async () => {
    const { db, config } = deps();
    const csv = 'username,Password,note\r\nalice,ExampleOnlyPassword47,hi\r\n"bob","Sec""ret,99","multi\nline"\r\n';
    const out = await ingestUpload(db, config, Buffer.from(csv), { name: 'accounts.csv' });
    const r = getRecord(db, (out as { record_id: string }).record_id)!;
    expect(r.body_md).not.toContain('ExampleOnlyPassword47');
    expect(r.body_md).not.toContain('Sec""ret');
    expect(r.body_md).toContain('alice');
    expect(r.body_md).toContain('multi\nline');
    const art = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(r.original_sha256) as { storage: string };
    expect(fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8')).not.toContain('ExampleOnlyPassword47');
    const tsv = await extractDocument('t.tsv', Buffer.from('user\tapi_key\nx\tabcDEF123secret\n'));
    expect(tsv.body).not.toContain('abcDEF123secret');
    await expect(extractDocument('bad.csv', Buffer.from('a,b\n"unclosed,1\n'))).rejects.toThrow(/can't be read/);
  });

  it('credential columns are redacted whatever ends the rows (LF, CRLF, lone CR), quoted fields included', async () => {
    const { db, config } = deps();
    for (const nl of ['\n', '\r\n', '\r']) {
      for (const [name, sep] of [['t.csv', ','], ['t.tsv', '\t']] as const) {
        const text = ['username', 'password'].join(sep) + nl + ['alice', 'ExampleOnlyPassword48'].join(sep) + nl + ['"bob"', '"Quoted99Secret"'].join(sep) + nl;
        expect(redactDelimited(text, sep).count, JSON.stringify([nl, sep])).toBe(2);
        const out = await ingestUpload(db, config, Buffer.from(text), { name: `${JSON.stringify(nl).length}-${name}` });
        const r = getRecord(db, (out as { record_id: string }).record_id)!;
        expect(r.body_md).not.toMatch(/ExampleOnlyPassword48|Quoted99Secret/);
        const art = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(r.original_sha256) as { storage: string };
        const kept = fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8');
        expect(kept).not.toMatch(/ExampleOnlyPassword48|Quoted99Secret/);
        expect(kept).toContain(`alice${sep}`);
      }
    }
  });

  it('a byte-order mark before a quoted credential header still redacts the column (CSV and TSV), and redacting twice changes nothing', async () => {
    const { db, config } = deps();
    for (const [name, text] of [
      ['bom.csv', '﻿"password",user\nExampleOnlyPassword47,alice\n'],
      ['bom.tsv', '﻿"api_key"\tuser\nExampleOnlyPassword47\talice\n'],
    ] as const) {
      const out = await ingestUpload(db, config, Buffer.from(text, 'utf8'), { name });
      const r = getRecord(db, (out as { record_id: string }).record_id)!;
      expect(r.body_md).not.toContain('ExampleOnlyPassword47');
      const art = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(r.original_sha256) as { storage: string };
      const kept = fs.readFileSync(path.join(config.artifactsDir, art.storage), 'utf8');
      expect(kept).not.toContain('ExampleOnlyPassword47');
      expect(kept.startsWith('﻿')).toBe(true); // the rest of the bytes as they were
      expect(redactDelimited(kept, name.endsWith('.csv') ? ',' : '\t')).toEqual({ text: kept, count: 0 });
    }
  });

  it('assignment redaction stays fast on repeated prefixes', () => {
    const t0 = Date.now();
    redactSecrets('password='.repeat(200_000));
    findSecrets('token:'.repeat(200_000));
    // A guard against super-linear blow-ups (which take minutes here), not a benchmark: generous enough for a test machine
    // busy with the rest of the suite.
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(redactSecrets('password = abc123def456ghi').text).toContain('[REDACTED:secret-assignment]');
    expect(redactSecrets('password = await askForIt()').count).toBe(0);
  });

  it('never quotes a file name that is not a plain extension in an error', async () => {
    await expect(extractDocument(`download.${TOKEN}`, Buffer.from([0, 1, 2, 3]))).rejects.toThrow(/isn't text, and/);
  });

  it('a conversation too complex to parse safely is refused', async () => {
    const nodes = EXPORT_LIMITS.conversationNodes;
    EXPORT_LIMITS.conversationNodes = 100;
    try {
      const text = `[{"a":[${Array.from({ length: 200 }, () => '{}').join(',')}]}]`;
      await expect((async () => {
        for await (const _ of jsonArrayItems(Readable.from([Buffer.from(text)]))) void _;
      })()).rejects.toThrow(/too complex/);
    } finally {
      EXPORT_LIMITS.conversationNodes = nodes;
    }
  });

  it('reads at most PDF_LIMITS of a PDF', async () => {
    const chars = PDF_LIMITS.chars;
    PDF_LIMITS.chars = 5;
    try {
      const d = await extractDocument('r.pdf', makePdf('Hello PDF world'));
      expect(d.body).toContain('more than TensorBank reads');
    } finally {
      PDF_LIMITS.chars = chars;
    }
  });

  it('parses malformed Word XML and HTML in one pass', async () => {
    const t0 = Date.now();
    const xml = `<w:document><w:body>${'<w:p><w:r><w:t>x'.repeat(200_000)}</w:body></w:document>`;
    const d = await extractDocument('big.docx', makeZip([{ name: 'word/document.xml', data: xml }]));
    expect(d.body.length).toBeGreaterThan(0);
    const h = htmlToMarkdown(`<p>ok</p>${'<script>'.repeat(200_000)}`);
    expect(h.body).toBe('ok');
    expect(htmlToMarkdown(`${'<h1>'.repeat(100_000)}a`).body.length).toBeGreaterThan(0);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('refuses damaged ZIP entries and absurd directories', async () => {
    const zip = makeZip([{ name: 'a.txt', data: 'hello zip', store: true }]);
    const bad = Buffer.from(zip);
    bad[35] = bad[35]! ^ 0x01; // one byte of the stored data (after the 30-byte header and the name)
    const z = await openZipBuffer(bad);
    await expect(z.read(z.entries[0]!, 100)).rejects.toThrow(/damaged/);
    const huge = Buffer.from(zip);
    huge.writeUInt32LE(0x7fffffff, huge.length - 22 + 12); // directory size
    await expect(openZipBuffer(huge)).rejects.toThrow(/directory|Truncated/);
  });

  it('never quotes export content in errors, and stops at the import budget', async () => {
    const { db, config } = deps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-export-bad-'));
    try {
      const file = path.join(dir, 'conversations.json');
      fs.writeFileSync(file, '[{"title":"x","password":hunter2secretvalue}]');
      const job = startExportImport(db, config, file, 'conversations.json');
      for (let i = 0; i < 500 && exportJob(job.id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
      expect(exportJob(job.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('not valid JSON') });
      expect(exportJob(job.id)!.error).not.toContain('hunter2');
      // Several parts are read in turn, under one budget.
      const conv = JSON.stringify([conversation()]);
      const many = makeZip(Array.from({ length: 3 }, (_, i) => ({ name: `conversations-00${i}.json`, data: conv })));
      const zf = path.join(dir, 'many.zip');
      fs.writeFileSync(zf, many);
      const j2 = startExportImport(db, config, zf, 'many.zip');
      for (let i = 0; i < 100 && exportJob(j2.id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
      expect(exportJob(j2.id)).toMatchObject({ state: 'done', conversations: 3, created: 1, unchanged: 2 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('uploads', () => {
  it('stores a file once, redacted, with its original; the same file again is a duplicate', async () => {
    const { db, config } = deps();
    const body = Buffer.from('# Deploy notes\n\nThe key is sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd and we deploy Fridays.');
    const out = await ingestUpload(db, config, body, { name: 'deploy.md', relPath: 'ops/deploy.md', project: 'Orbit', tags: ['ops'], confirmed: true });
    expect(out.status).toBe('created');
    const id = (out as { record_id: string }).record_id;
    const r = getRecord(db, id)!;
    expect(r).toMatchObject({ title: 'Deploy notes', project: 'Orbit', source: 'upload', type: 'document', review_state: 'confirmed', origin_kind: 'source' });
    expect(r.body_md).toContain('Uploaded from `ops/deploy.md`');
    expect(r.body_md).not.toContain('sk-proj-AbCd');
    expect(r.original_sha256).toBeTruthy();
    expect(getTags(db, id).map((t) => t.tag).sort()).toEqual(['markdown', 'ops', 'upload']);
    expect((await ingestUpload(db, config, body, { name: 'copy.md' })).status).toBe('duplicate');
    const unconfirmed = await ingestUpload(db, config, Buffer.from('Other text.'), { name: 'other.txt' });
    expect(getRecord(db, (unconfirmed as { record_id: string }).record_id)!.review_state).toBe('unreviewed');
  });

  it('refuses a credential in the name or tags, and unreadable files', async () => {
    const { db, config } = deps();
    expect(await ingestUpload(db, config, Buffer.from('x'), { name: 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd.md' })).toMatchObject({ status: 'rejected' });
    expect(await ingestUpload(db, config, Buffer.from([0, 1, 2]), { name: 'blob.bin' })).toMatchObject({ status: 'rejected', error: expect.stringContaining("isn't text") });
  });
});

const conversation = (over: Partial<ExportConversation> = {}): ExportConversation => ({
  conversation_id: 'conv-1',
  title: 'Trip planning',
  create_time: 1_790_000_000,
  update_time: 1_790_003_600,
  current_node: 'a2',
  default_model_slug: 'gpt-6',
  mapping: {
    root: { id: 'root', parent: null, children: ['sys'], message: null },
    sys: { id: 'sys', parent: 'root', children: ['ctx'], message: { author: { role: 'system' }, content: { content_type: 'text', parts: ['You are ChatGPT'] } } },
    ctx: { id: 'ctx', parent: 'sys', children: ['u1'], message: { author: { role: 'user' }, content: { content_type: 'user_editable_context', parts: [] }, metadata: { is_visually_hidden_from_conversation: true } } },
    u1: { id: 'u1', parent: 'ctx', children: ['a1', 'old'], message: { author: { role: 'user' }, create_time: 1_790_000_010, content: { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer' }, 'Plan a trip to Lisbon [x]'] } } },
    old: { id: 'old', parent: 'u1', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['An abandoned answer'] } } },
    a1: { id: 'a1', parent: 'u1', children: ['t1'], message: { author: { role: 'assistant' }, recipient: 'web.run', content: { content_type: 'code', text: 'search("Lisbon in May")' } } },
    t1: { id: 't1', parent: 'a1', children: ['a2'], message: { author: { role: 'tool', name: 'web.run' }, content: { content_type: 'text', parts: ['Results: sunny, 24C'] } } },
    a2: { id: 'a2', parent: 't1', children: [], message: { author: { role: 'assistant' }, create_time: 1_790_000_020, content: { content_type: 'text', parts: ['Go in May: it is sunny.'] } } },
  },
  ...over,
});

describe('ChatGPT data export', () => {
  it('splits the conversation list as it streams, whatever the chunk boundaries', async () => {
    const items = [{ a: 'x]}"{' }, { b: [1, { c: 'q\\"]' }] }, { d: 'é ü 漢字' }];
    const text = Buffer.from(`﻿ [ ${items.map((i) => JSON.stringify(i)).join(' ,\n')} ] \n`, 'utf8');
    for (const size of [1, 2, 3, 7, 64]) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < text.length; i += size) chunks.push(text.subarray(i, i + size));
      const got: unknown[] = [];
      for await (const it of jsonArrayItems(Readable.from(chunks))) got.push(it);
      expect(got, `chunk ${size}`).toEqual(items);
    }
    const cut = async (s: string) => {
      for await (const _ of jsonArrayItems(Readable.from([Buffer.from(s)]))) void _;
    };
    await expect(cut('[{"a":1},{"b"')).rejects.toThrow(/cut short/);
    await expect(cut('{"not":"a list"}')).rejects.toThrow(/not a list/);
  });

  it("renders a conversation's current branch: hidden, system and other branches left out, tools shortened", () => {
    const r = renderConversation(conversation())!;
    expect(r).toMatchObject({ id: 'conv-1', title: 'Trip planning', messages: 2, created: new Date(1_790_000_000_000).toISOString() });
    expect(r.body).toContain('### You · ');
    expect(r.body).toContain('*[image]*');
    expect(r.body).toContain('Plan a trip to Lisbon');
    expect(r.body).toContain('**Tool: web.run**');
    expect(r.body).toContain('> Result (web.run): Results: sunny');
    expect(r.body).toContain('Go in May');
    expect(r.body).not.toContain('You are ChatGPT');
    expect(r.body).not.toContain('abandoned');
    expect(renderConversation(conversation({ title: '', mapping: { u: { id: 'u', parent: null, message: { author: { role: 'system' }, content: { parts: ['x'] } } } }, current_node: 'u' }))).toBeNull();
  });

  it('imports an export ZIP in the background; importing it again changes nothing', async () => {
    const { db, config } = deps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-export-test-'));
    const convs = [conversation(), conversation({ conversation_id: 'conv-2', title: 'Secret test', current_node: 'a2' })];
    convs[1]!.mapping!.a2!.message!.content!.parts = ['The token is ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 ok'];
    const zip = makeZip([
      { name: 'chat.html', data: '<html></html>' },
      { name: 'conversations.json', data: JSON.stringify(convs) },
    ]);
    const run = async () => {
      const file = path.join(dir, `${Math.random()}.zip`);
      fs.writeFileSync(file, zip);
      const job = startExportImport(db, config, file, 'export.zip');
      for (let i = 0; i < 500 && exportJob(job.id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
      expect(fs.existsSync(file)).toBe(false); // removed when done
      return exportJob(job.id)!;
    };
    try {
      const first = await run();
      expect(first).toMatchObject({ state: 'done', conversations: 2, created: 2, failed: 0 });
      expect(first.redactions).toBeGreaterThan(0);
      const rec = db.prepare("SELECT * FROM records WHERE source = 'chatgpt-export' AND source_ref = 'conv-2'").get() as { body_md: string; review_state: string; type: string };
      expect(rec).toMatchObject({ review_state: 'unreviewed', type: 'conversation' });
      expect(rec.body_md).not.toContain('ghp_aBcD');
      expect(await run()).toMatchObject({ state: 'done', created: 0, unchanged: 2 });
      // A ZIP without conversations fails with a reason.
      const bad = path.join(dir, 'bad.zip');
      fs.writeFileSync(bad, makeZip([{ name: 'chat.html', data: 'x' }]));
      const job = startExportImport(db, config, bad, 'bad.zip');
      for (let i = 0; i < 500 && exportJob(job.id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
      expect(exportJob(job.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('no conversations.json') });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Claude.ai export', () => {
  const claudeConv = (over: Record<string, unknown> = {}) => ({
    uuid: 'c1a2b3c4-0000-4000-8000-000000000001',
    name: 'Lisbon trip',
    created_at: '2026-09-01T10:00:00.000000Z',
    updated_at: '2026-09-01T10:05:00.000000Z',
    account: { uuid: 'acct' },
    chat_messages: [
      { uuid: 'm1', sender: 'human', text: 'Plan a trip to Lisbon', content: [{ type: 'text', text: 'Plan a trip to Lisbon' }], created_at: '2026-09-01T10:00:00Z', attachments: [{ file_name: 'notes.txt', extracted_content: 'Budget 2000 EUR' }], files: [] },
      {
        uuid: 'm2',
        sender: 'assistant',
        text: '',
        content: [
          { type: 'thinking', thinking: 'secret reasoning here' },
          { type: 'tool_use', name: 'web_search', input: { query: 'Lisbon weather May' } },
          { type: 'tool_result', name: 'web_search', content: [{ type: 'text', text: 'Sunny, 24C' }] },
          { type: 'text', text: 'Go in May. The key sk-ant-api03-aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPq-xyzAA was pasted.' },
        ],
        created_at: '2026-09-01T10:01:00Z',
      },
    ],
    ...over,
  });

  it('renders a Claude.ai conversation and imports it from the same upload, as its own source', async () => {
    const { isClaudeConversation, renderClaudeConversation } = await import('../src/uploads/claude-export.js');
    const c = claudeConv();
    expect(isClaudeConversation(c)).toBe(true);
    const r = renderClaudeConversation(c)!;
    expect(r).toMatchObject({ id: 'c1a2b3c4-0000-4000-8000-000000000001', title: 'Lisbon trip', messages: 2 });
    expect(r.body).toContain('### You');
    expect(r.body).toContain('### Claude');
    expect(r.body).toContain('*[attachment: notes.txt]*');
    expect(r.body).toContain('**Tool: web_search**');
    expect(r.body).toContain('> Result (web_search): Sunny, 24C');
    expect(r.body).not.toContain('secret reasoning');
    expect(r.body).not.toContain('sk-ant-api03-aBcD');
    expect(renderClaudeConversation(claudeConv({ chat_messages: [] }))).toBeNull();

    const { db, config } = deps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-claude-export-'));
    try {
      const file = path.join(dir, 'claude.zip');
      fs.writeFileSync(file, makeZip([{ name: 'users.json', data: '[]' }, { name: 'conversations.json', data: JSON.stringify([c]) }]));
      const job = startExportImport(db, config, file, 'claude.zip');
      for (let i = 0; i < 500 && exportJob(job.id)!.state === 'running'; i++) await new Promise((res) => setTimeout(res, 20));
      expect(exportJob(job.id)).toMatchObject({ state: 'done', created: 1, failed: 0 });
      const rec = db.prepare("SELECT id, source, source_ref FROM records WHERE source = 'claude-export'").get() as { id: string; source_ref: string };
      expect(rec.source_ref).toBe(c.uuid);
      expect(getTags(db, rec.id).map((t) => t.tag)).toContain('claude-export');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows the newest branch when messages name their parents', async () => {
    const { renderClaudeConversation } = await import('../src/uploads/claude-export.js');
    const msgs = [
      { uuid: 'a', parent_message_uuid: null, sender: 'human', text: 'Question one', created_at: '2026-09-01T10:00:00Z' },
      { uuid: 'b', parent_message_uuid: 'a', sender: 'assistant', text: 'Abandoned answer', created_at: '2026-09-01T10:01:00Z' },
      { uuid: 'c', parent_message_uuid: 'a', sender: 'assistant', text: 'Kept answer', created_at: '2026-09-01T10:02:00Z' },
    ];
    const r = renderClaudeConversation(claudeConv({ chat_messages: msgs }))!;
    expect(r.body).toContain('Kept answer');
    expect(r.body).not.toContain('Abandoned answer');
  });
});
