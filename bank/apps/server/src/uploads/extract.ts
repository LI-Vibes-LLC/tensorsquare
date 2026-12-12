import path from 'node:path';
import { DelimitedError, redactDelimited } from '../csv.js';
import { decodeEntities } from '../html-entities.js';
import { hasDuplicateKeys, parseJsonLossless, redactJsonValue, redactSecrets } from '../secrets.js';
import { openZipBuffer } from './zip.js';

// Text from an uploaded file, as Markdown: what becomes the record's body (the file itself is kept
// as the record's original). Markdown and plain text as they are; HTML, Word (.docx) and PDF
// converted; CSV and JSON in a code block. Anything else is refused with a reason.

export class UploadError extends Error {}

export interface Extracted {
  title: string;
  body: string;
  mime: string;
  /** What kind of file it was, for the record type and tags. */
  format: 'markdown' | 'text' | 'html' | 'docx' | 'pdf' | 'csv' | 'json';
  /**
   * Everything the file names, decoded, for its citations (records.ts syncCitations): what the body drops
   * (HTML comments and attributes) or redacts (a CSV column or JSON member named like a credential) too.
   */
  cites: string;
}

/** What is read of a PDF at most. */
export const PDF_LIMITS = { pages: 2000, chars: 4_000_000 };

export const EXTRACT_LIMITS = {
  /** Text kept in the record body; the rest stays in the original. */
  bodyChars: 1_900_000,
  /** The largest .docx document part read. */
  docxXmlBytes: 64 << 20,
};

const TEXT_EXT: Record<string, { mime: string; format: Extracted['format'] }> = {
  '.md': { mime: 'text/markdown', format: 'markdown' },
  '.markdown': { mime: 'text/markdown', format: 'markdown' },
  '.mdx': { mime: 'text/markdown', format: 'markdown' },
  '.txt': { mime: 'text/plain', format: 'text' },
  '.text': { mime: 'text/plain', format: 'text' },
  '.log': { mime: 'text/plain', format: 'text' },
  '.html': { mime: 'text/html', format: 'html' },
  '.htm': { mime: 'text/html', format: 'html' },
  '.csv': { mime: 'text/csv', format: 'csv' },
  '.tsv': { mime: 'text/tab-separated-values', format: 'csv' },
  '.json': { mime: 'application/json', format: 'json' },
};

const UNSUPPORTED_HINT: Record<string, string> = {
  '.doc': 'Save it as .docx (Word: File → Save As) and upload that.',
  '.pptx': 'Export it as PDF and upload that.',
  '.ppt': 'Export it as PDF and upload that.',
  '.xlsx': 'Export the sheet as CSV and upload that.',
  '.xls': 'Export the sheet as CSV and upload that.',
  '.rtf': 'Save it as .docx or plain text and upload that.',
  '.zip': 'Unzip it and upload the folder (a ChatGPT data export goes in its own section).',
};

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** Decodes UTF-8, or reports that the bytes aren't text. */
function utf8(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}


export { decodeEntities } from '../html-entities.js';

/** Trailing spaces dropped, at most one blank line in a row (line by line: linear on any input). */
function tidy(s: string): string {
  const out: string[] = [];
  let blank = 0;
  for (const line of s.replace(/\r\n?/g, '\n').split('\n')) {
    const l = line.trimEnd();
    blank = l ? 0 : blank + 1;
    if (blank <= 1) out.push(l);
  }
  return out.join('\n').trim();
}

/** Elements whose content is never text. */
const HTML_SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg']);
/** Elements whose end starts a new paragraph. */
const HTML_BLOCK = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'li', 'ul', 'ol', 'table', 'tr', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * The '>' closing the tag that opens at lt: quoted attribute values (title="a > b") don't end it, as in
 * an HTML parser. A quote left open falls back to the first '>'. Quote ends come from next (a
 * precomputed lookup), so each tag costs its own length: linear over the document.
 */
function tagClose(html: string, lt: number, next: (q: '"' | "'") => Int32Array): number {
  let afterEquals = false;
  for (let j = lt + 1; j < html.length; j++) {
    const ch = html[j]!;
    if (ch === '>') return j;
    if (ch === '<' && j > lt + 1) return -2; // not a tag after all
    if ((ch === '"' || ch === "'") && afterEquals) {
      const end = next(ch)[j + 1]!;
      if (end >= html.length) return -2;
      j = end;
      afterEquals = false;
      continue;
    }
    if (ch === '=') afterEquals = true;
    else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r' && ch !== '\f') afterEquals = false; // HTML whitespace
  }
  return -1;
}
/** A tag's name ("p" for "<p class=x>", "p" for "</p>"). */
function tagName(raw: string): string {
  const s = raw.startsWith('/') ? raw.slice(1) : raw;
  let end = 0;
  while (end < s.length && !/[\s/>]/.test(s[end]!)) end++;
  return s.slice(0, end).toLowerCase();
}

/**
 * A readable Markdown rendering of an HTML page: headings, paragraphs, lists, links; scripts and
 * styles dropped. One pass over the text (malformed markup can't make it slow).
 */
export function htmlToMarkdown(html: string): { title: string | null; body: string } {
  const memo: Partial<Record<'"' | "'", Int32Array>> = {};
  const nextQuote = (q: '"' | "'"): Int32Array => {
    let arr = memo[q];
    if (!arr) {
      arr = new Int32Array(html.length + 1).fill(html.length);
      for (let k = html.length - 1; k >= 0; k--) arr[k] = html[k] === q ? k : arr[k + 1]!;
      memo[q] = arr;
    }
    return arr;
  };
  // Where an RCDATA element's end tag (</textarea, </title, any case) is at or after a position. Searches
  // only move forward, so the last answer is reused while it still lies ahead (linear overall).
  // (A case-insensitive search on the text itself: lower-casing can change its length.)
  const lastEnd: Record<string, { from: number; at: number }> = {};
  const rcdataEnd = (name: string, from: number): number => {
    const cached = lastEnd[name];
    if (cached && from >= cached.from && (cached.at < 0 || from <= cached.at)) return cached.at;
    // The exact name, then what may end a tag name (</textarea-example> is no end tag).
    // (Explicit HTML whitespace: in a template literal a lone \s would be just s.)
    const re = new RegExp(`</${name}(?=[ \t\n\r\f/>]|$)`, 'gi');
    re.lastIndex = from;
    const at = re.exec(html)?.index ?? -1;
    lastEnd[name] = { from, at };
    return at;
  };
  const out: string[] = [];
  let title = '';
  let skip: string | null = null;
  let link: { href: string | null; text: string } | null = null;
  const emit = (s: string) => (link ? (link.text += s) : out.push(s));
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    const text = html.slice(i, lt < 0 ? html.length : lt);
    if (text && !skip) emit(text);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    // Quote-aware; where that can't tell (an open quote, a stray '<'), the first '>' as before.
    let gt = tagClose(html, lt, nextQuote);
    if (gt === -2) gt = html.indexOf('>', lt);
    if (gt < 0) break;
    const raw = html.slice(lt + 1, gt);
    i = gt + 1;
    const close = raw.startsWith('/');
    const name = tagName(raw);
    if (skip) {
      if (close && name === skip) skip = null;
      continue;
    }
    // textarea and title hold text only (HTML's RCDATA): markup inside is literal, and only their own
    // end tag ends them, so "<script>" written in a textarea can't swallow the document.
    if (!close && (name === 'textarea' || name === 'title')) {
      const end = rcdataEnd(name, i);
      const content = html.slice(i, end < 0 ? html.length : end);
      if (name === 'title') title += content;
      else emit(content);
      if (end < 0) break;
      const gtEnd = html.indexOf('>', end);
      i = gtEnd < 0 ? html.length : gtEnd + 1;
      continue;
    }
    // script and style are raw text (a < inside is not markup): skipped straight to their own end tag.
    if (!close && (name === 'script' || name === 'style') && !raw.endsWith('/')) {
      const end = rcdataEnd(name, i);
      if (end < 0) break;
      const gtEnd = html.indexOf('>', end);
      i = gtEnd < 0 ? html.length : gtEnd + 1;
      continue;
    }
    if (!close && HTML_SKIP.has(name) && !raw.endsWith('/')) skip = name;
    else if (/^h[1-6]$/.test(name)) emit(close ? '\n\n' : `\n\n${'#'.repeat(Number(name[1]))} `);
    else if (name === 'a') {
      if (!close) link = { href: /href\s*=\s*["']([^"']+)["']/i.exec(raw)?.[1] ?? null, text: '' };
      else if (link) {
        const t = link.text.trim();
        const href = link.href;
        link = null;
        emit(href && /^(https?:|mailto:)/i.test(href) && t ? `[${t}](${href})` : t);
      }
    } else if (name === 'li' && !close) emit('\n- ');
    else if ((name === 'br' || name === 'hr') && !close) emit('\n');
    else if (close && HTML_BLOCK.has(name)) emit('\n\n');
    else if (close && (name === 'td' || name === 'th')) emit(' | ');
  }
  if (link) out.push(link.text);
  const t = decodeEntities(title).trim();
  return { title: t || null, body: tidy(decodeEntities(out.join(''))) };
}

interface DocxParagraph {
  style: string;
  list: boolean;
  text: string;
}

/** The paragraphs of word/document.xml, in one pass (malformed XML can't make it slow). */
function docxParagraphs(xml: string): DocxParagraph[] {
  const out: DocxParagraph[] = [];
  let cur: DocxParagraph | null = null;
  let inText = false;
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (inText && cur) cur.text += decodeEntities(xml.slice(i, lt));
    const gt = xml.indexOf('>', lt);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);
    i = gt + 1;
    const close = raw.startsWith('/');
    const selfClosing = raw.endsWith('/');
    const name = tagName(raw);
    if (name === 'w:p') {
      if (close) {
        if (cur) out.push(cur);
        cur = null;
      } else {
        if (cur) out.push(cur); // an unclosed paragraph ends where the next begins
        cur = selfClosing ? null : { style: '', list: false, text: '' };
        if (selfClosing) out.push({ style: '', list: false, text: '' });
      }
      inText = false;
    } else if (!cur) continue;
    else if (name === 'w:t') inText = !close && !selfClosing;
    else if (name === 'w:tab' && !close) cur.text += '\t';
    else if ((name === 'w:br' || name === 'w:cr') && !close) cur.text += '\n';
    else if (name === 'w:pstyle') cur.style = /w:val="([^"]*)"/.exec(raw)?.[1] ?? cur.style;
    else if (name === 'w:numpr' && !close) cur.list = true;
  }
  if (cur) out.push(cur);
  return out;
}

/** The text of a Word document: paragraphs in order, headings as Markdown headings, list items as bullets. */
export async function docxToMarkdown(bytes: Buffer): Promise<{ title: string | null; body: string }> {
  let zip;
  try {
    zip = await openZipBuffer(bytes);
  } catch {
    throw new UploadError('This .docx file could not be opened (it may be damaged or password-protected).');
  }
  try {
    const doc = zip.entries.find((e) => e.name === 'word/document.xml');
    if (!doc) throw new UploadError('This .docx file has no document text.');
    let xml: string;
    let coreXml = '';
    try {
      xml = (await zip.read(doc, EXTRACT_LIMITS.docxXmlBytes)).toString('utf8');
      const core = zip.entries.find((e) => e.name === 'docProps/core.xml');
      if (core) coreXml = (await zip.read(core, 1 << 20)).toString('utf8');
    } catch {
      throw new UploadError('This .docx file is damaged or too large to read.');
    }
    const ts = coreXml.indexOf('<dc:title>');
    const te = ts >= 0 ? coreXml.indexOf('</dc:title>', ts) : -1;
    const title = te > ts ? decodeEntities(coreXml.slice(ts + 10, te)).trim() : '';
    const lines: string[] = [];
    for (const p of docxParagraphs(xml)) {
      const text = p.text.trim();
      if (!text) {
        lines.push('');
        continue;
      }
      const heading = /^Heading(\d)$/i.exec(p.style)?.[1];
      if (heading) lines.push(`${'#'.repeat(Math.min(6, Number(heading)))} ${text}`);
      else if (/^Title$/i.test(p.style)) lines.push(`# ${text}`);
      else if (/List/i.test(p.style) || p.list) lines.push(`- ${text}`);
      else lines.push(text);
      lines.push('');
    }
    return { title: title || null, body: tidy(lines.join('\n')) };
  } finally {
    await zip.close();
  }
}

/**
 * The text layer of a PDF, page by page. A scan without text is refused. Bounded as it goes (a
 * small PDF can repeat one large text stream over thousands of pages): at most PDF_LIMITS.pages
 * pages and PDF_LIMITS.chars characters are read, yielding to the server between pages.
 */
export async function pdfToMarkdown(bytes: Buffer): Promise<{ title: string | null; body: string }> {
  const { getDocumentProxy, getMeta } = await import('unpdf');
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes));
  } catch {
    throw new UploadError('This PDF could not be opened (it may be damaged or password-protected).');
  }
  try {
    const totalPages = pdf.numPages;
    const pages: string[] = [];
    let chars = 0;
    let cut = totalPages > PDF_LIMITS.pages;
    for (let i = 1; i <= Math.min(totalPages, PDF_LIMITS.pages); i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      let t = '';
      for (const it of content.items) if ('str' in it) t += it.str + (it.hasEOL ? '\n' : '');
      page.cleanup();
      t = tidy(t);
      if (chars + t.length > PDF_LIMITS.chars) {
        pages.push(t.slice(0, Math.max(0, PDF_LIMITS.chars - chars)));
        cut = true;
        break;
      }
      chars += t.length;
      pages.push(t);
      await new Promise((r) => setImmediate(r)); // other requests are answered between pages
    }
    if (!pages.some((t) => t.length > 0)) throw new UploadError('This PDF has no text layer (it is probably a scan), so there is nothing to read yet.');
    const note = cut ? `\n\n*[… this PDF has more than TensorBank reads (${PDF_LIMITS.pages} pages, ${PDF_LIMITS.chars.toLocaleString('en')} characters) …]*` : '';
    let title: string | null = null;
    try {
      const meta = await getMeta(pdf);
      const t = (meta.info as { Title?: unknown } | undefined)?.Title;
      if (typeof t === 'string' && t.trim()) title = t.trim();
    } catch {
      // no metadata
    }
    const body = (pages.length > 1 ? pages.map((t, i) => `## Page ${i + 1}\n\n${t}`).join('\n\n') : pages[0]!) + note;
    return { title, body };
  } finally {
    // Frees the document and its worker-side state (the loading task owns them).
    await pdf.loadingTask.destroy().catch(() => {});
  }
}

/** The first level 1-3 heading's text (line by line). */
function firstHeading(md: string): string | null {
  for (const line of md.split('\n', 2000)) {
    const m = /^#{1,3}[ \t]/.exec(line);
    if (!m) continue;
    let end = line.length;
    while (end > m[0].length && ' \t#'.includes(line[end - 1]!)) end--; // closing #s
    const t = line.slice(m[0].length, end).trim();
    if (t) return t;
  }
  return null;
}

function fileTitle(name: string): string {
  const base = path.basename(name).replace(/\.[^.]+$/, '');
  return base.replace(/[_]+/g, ' ').trim() || 'Untitled document';
}

function fenced(lang: string, text: string): string {
  const fence = text.includes('```') ? '~~~~' : '```';
  return `${fence}${lang}\n${text}\n${fence}`;
}

/** A CSV or TSV upload's text with the cells of credential-named columns redacted (csv.ts). */
function csvBody(text: string, sep: ',' | '\t'): string {
  try {
    return redactDelimited(text, sep).text;
  } catch (err) {
    if (err instanceof DelimitedError) throw new UploadError(`This table can't be read (${err.message.toLowerCase()}). Fix it and upload it again.`);
    throw err;
  }
}

/** Values (objects, arrays, members, items) a JSON upload may hold: what parsing it builds is bounded. */
const JSON_NODES_MAX = 2_000_000;

/** Counts a JSON text's values from its separators (outside strings), stopping past `max`. */
function jsonNodes(text: string, max: number): number {
  let n = 1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c) i++;
      else if (ch === 0x22) inString = false;
    } else if (ch === 0x22) inString = true;
    else if ((ch === 0x7b || ch === 0x5b || ch === 0x2c || ch === 0x3a) && ++n > max) return n;
  }
  return n;
}

/**
 * A JSON upload's body: decoded and redacted value by value (a credential with an escaped
 * character is only recognisable decoded), numbers kept exactly as written, then pretty-printed.
 * Invalid JSON, or JSON too complex to decode within bounds, is refused: kept as text, its escapes
 * would hide what the rules look for. So is JSON repeating a member name in one object: parsing
 * keeps only the last, so what the others hold (a credential, a record it names) would go unseen.
 * decoded: the whole value unredacted, for the file's citations (record ids aren't secrets).
 */
function jsonBody(text: string): { body: string; decoded: string } {
  if (jsonNodes(text, JSON_NODES_MAX) > JSON_NODES_MAX) throw new UploadError('This JSON file is too large or complex to read. Split it into smaller files.');
  let value: unknown;
  try {
    value = parseJsonLossless(text.trim());
  } catch {
    throw new UploadError("This file isn't valid JSON. Fix it, or save it as .txt to keep it as plain text.");
  }
  if (hasDuplicateKeys(text)) throw new UploadError('This JSON file repeats a name within one object, so part of it would be lost. Fix it and upload it again.');
  try {
    return { body: JSON.stringify(redactJsonValue(value, { n: 0 }), null, 2), decoded: JSON.stringify(value) };
  } catch {
    throw new UploadError('This JSON file is nested too deeply to read.');
  }
}

/** Keeps the body within the record limit (call on redacted text, and redact the result again). */
function bounded(body: string): string {
  if (body.length <= EXTRACT_LIMITS.bodyChars) return body;
  const kept = body.slice(0, EXTRACT_LIMITS.bodyChars);
  return `${kept}\n\n*[… ${body.length - kept.length} more characters were not kept …]*`;
}

/**
 * A document's title and body ready to store: credentials redacted in the full text first (a cut
 * through a credential would leave a fragment no rule recognises), then shortened to the limits,
 * then redacted again (closing anything the cut opened).
 */
export function storable(doc: Pick<Extracted, 'title' | 'body'>): { title: string; body: string; full: string; redactions: number } {
  let n = 0;
  const red = (s: string) => {
    const r = redactSecrets(s);
    n += r.count;
    return r.text;
  };
  const title = red(red(doc.title).slice(0, 200)).trim() || 'Untitled document';
  // full: the whole text, redacted (what a PDF or Word file is kept as); body: what the record shows.
  const full = red(doc.body);
  const body = red(bounded(full));
  return { title, body, full, redactions: n };
}

/**
 * Whether a format's original file is kept as its redacted text rather than as the file: PDF and
 * Word files are binary, and HTML can spell text in entities (&#115;k-…) that the credential rules
 * only recognise once decoded, as the extracted text is.
 */
export function binaryFormat(format: Extracted['format']): boolean {
  return format === 'pdf' || format === 'docx' || format === 'html';
}

/** Text and title of one uploaded file, in full (see storable). */
export async function extractDocument(name: string, bytes: Buffer): Promise<Extracted> {
  const ext = path.extname(name).toLowerCase();
  if (bytes.length === 0) throw new UploadError('The file is empty.');
  let out: { title: string | null; body: string; mime: string; format: Extracted['format']; cites?: string };
  if (ext === '.docx') {
    out = { ...(await docxToMarkdown(bytes)), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', format: 'docx' };
  } else if (ext === '.pdf' || bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    out = { ...(await pdfToMarkdown(bytes)), mime: 'application/pdf', format: 'pdf' };
  } else {
    if (UNSUPPORTED_HINT[ext]) throw new UploadError(`${ext} files can't be read yet. ${UNSUPPORTED_HINT[ext]}`);
    const text = utf8(bytes);
    // The extension is quoted only when it looks like one (a name can hold anything, a credential included).
    const shownExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ` (${ext})` : '';
    if (text === null) throw new UploadError(`This file isn't text${shownExt}, and its format isn't one TensorBank reads (Markdown, text, HTML, Word .docx, PDF, CSV, JSON).`);
    const kind = TEXT_EXT[ext] ?? { mime: 'text/plain', format: 'text' as const };
    // cites: the whole text as sent (and, for HTML, with its entities decoded), not only what the body keeps.
    if (kind.format === 'html') out = { ...htmlToMarkdown(text), mime: kind.mime, format: 'html', cites: `${text}\n${decodeEntities(text)}` };
    else if (kind.format === 'csv') out = { title: null, body: fenced(ext === '.tsv' ? 'tsv' : 'csv', csvBody(text, ext === '.tsv' ? '\t' : ',').trimEnd()), mime: kind.mime, format: 'csv', cites: text };
    else if (kind.format === 'json') {
      const j = jsonBody(text);
      out = { title: null, body: fenced('json', j.body), mime: kind.mime, format: 'json', cites: `${text}\n${j.decoded}` };
    } else out = { title: null, body: tidy(text), mime: kind.mime, format: kind.format, cites: text };
  }
  if (!out.body.trim()) throw new UploadError('No text was found in this file.');
  const title = out.title ?? (out.format === 'markdown' ? firstHeading(out.body) : null) ?? fileTitle(name);
  return { title, body: out.body, mime: out.mime, format: out.format, cites: out.cites ? `${out.cites}\n${out.body}` : out.body };
}
