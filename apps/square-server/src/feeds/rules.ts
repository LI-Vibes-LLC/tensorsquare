import { createRequire } from 'node:module';
import { findSecrets } from '@tensorsquare/policy';

// Ajv and the CommonMark parser are CommonJS packages.
const require = createRequire(import.meta.url);

// Public Feeds (S0): what a version of a record must pass before its json block is served to anyone. The
// rules run in the spec's order and the first that fails names itself; a version that fails is never served (the
// earlier one stays, feeds.ts). Nothing here reads the network or the database.

export const FEED_LIMITS = {
  /** The json block (rule 3). */
  blockBytes: 256 * 1024,
  /** A feed's schema as the owner gives it. */
  schemaBytes: 64 * 1024,
  /** Deeper than this is refused rather than walked (the duplicate-key scan recurses). */
  depth: 64,
  linkHosts: 50,
  feeds: 20,
  /** Matching records looked at per sync (one item a day is the expected volume). */
  records: 500,
} as const;

/** Tags that are never a feed's source; a published record that gains one has its item removed (rule 2). */
export const NEVER_PUBLISHED_TAGS = ['sensitive', 'owner-only'] as const;

export type RuleResult = { ok: true; data: unknown } | { ok: false; rule: number; reason: string };

// ---- Rule 3: exactly one fenced json block

interface CmNode {
  type: string;
  /** A fenced block's info string; null for an indented one (which can't be marked json). */
  info: string | null;
  literal: string | null;
}
const commonmark = require('commonmark') as { Parser: new () => { parse(md: string): { walker(): { next(): { entering: boolean; node: CmNode } | null } } } };

/**
 * The fenced code blocks marked json in a Markdown text, read by a CommonMark parser (QC3-5): at any depth (in a quote or
 * a list too), and never inside an HTML block or another code block, where CommonMark sees no block at all.
 */
export function jsonBlocks(md: string): string[] {
  const out: string[] = [];
  const walker = new commonmark.Parser().parse(md).walker();
  for (let ev = walker.next(); ev; ev = walker.next()) {
    const n = ev.node;
    if (ev.entering && n.type === 'code_block' && (n.info ?? '').trim().split(/\s+/)[0]!.toLowerCase() === 'json') out.push((n.literal ?? '').replace(/\n$/, ''));
  }
  return out;
}

/**
 * How many lines open a json fence anywhere: at the top level, or after block-quote markers and list markers (QC2-5).
 * Counted the cautious way: a json fence shown inside another fence counts too, so such a record is refused rather
 * than read as something it might not be.
 */
export function jsonFenceOpeners(md: string): number {
  let n = 0;
  for (const line of md.split(/\r\n|\n|\r/)) if (/^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+[ \t>]*)*(?:`{3,}|~{3,})[ \t]*json(?![^\s])/i.test(line)) n++;
  return n;
}

/** A decimal number's value as significant digits and an exponent (zero is ""), or null if it isn't a JSON number. */
function decimalValue(tok: string): { digits: string; exp: number } | null {
  const m = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(tok);
  if (!m) return null;
  const all = `${m[1]}${m[2] ?? ''}`;
  const lead = all.length - all.replace(/^0+/, '').length;
  const digits = all.replace(/^0+/, '').replace(/0+$/, '');
  if (!digits) return { digits: '', exp: 0 };
  // The value is 0.<all> x 10^(intLen + e); taking off the leading zeros moves the point.
  return { digits, exp: m[1]!.length + Number(m[3] ?? 0) - lead };
}

/** Whether JSON.parse keeps a number token's exact value (QC1-9): finite, and the same digits once serialized. */
export function exactNumber(tok: string): boolean {
  const n = Number(tok);
  if (!Number.isFinite(n)) return false;
  const a = decimalValue(tok);
  const b = decimalValue(JSON.stringify(n).replace('e+', 'e'));
  return !!a && !!b && a.digits === b.digits && (a.digits === '' || a.exp === b.exp);
}

/**
 * Why JSON text that JSON.parse accepted can't be served as it means (or null): a key twice in one object (JSON.parse
 * keeps the last, so the served data would not be the block), a number JSON.parse would change (too many digits, too
 * large or too small, in any notation), or nesting deeper than FEED_LIMITS.depth.
 */
export function inexactJson(text: string): string | null {
  let i = 0;
  const ws = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (depth: number): string | null => {
    if (depth > FEED_LIMITS.depth) return 'it is nested too deeply';
    ws();
    const c = text[i];
    if (c === '{' || c === '[') {
      const isObject = c === '{';
      const keys = new Set<string>();
      i++;
      ws();
      if (text[i] === (isObject ? '}' : ']')) {
        i++;
        return null;
      }
      for (;;) {
        ws();
        if (isObject) {
          const k = str();
          if (keys.has(k)) return 'a key appears twice in one object';
          keys.add(k);
          ws();
          i++; // the colon
        }
        const inner = value(depth + 1);
        if (inner) return inner;
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // the closing bracket
        return null;
      }
    }
    if (c === '"') {
      str();
      return null;
    }
    const start = i;
    while (i < text.length && !',]} \t\n\r'.includes(text[i]!)) i++;
    const tok = text.slice(start, i);
    if (tok !== 'true' && tok !== 'false' && tok !== 'null' && !exactNumber(tok)) return `the number ${tok.slice(0, 30)} can't be kept exactly`;
    return null;
  };
  return value(0);
}

// ---- Rule 4: the feed's schema (JSON Schema draft 2020-12, Ajv)

type Validate = ((data: unknown) => boolean) & { errors?: { instancePath?: string; message?: string }[] | null };
interface AjvLike {
  compile(schema: object): Validate;
}
const ajvModule = require('ajv/dist/2020') as { default?: new (opts: object) => AjvLike } & (new (opts: object) => AjvLike);
const Ajv2020 = ajvModule.default ?? ajvModule;
const formatsModule = require('ajv-formats') as { default?: (ajv: AjvLike) => void } & ((ajv: AjvLike) => void);
const addFormats = formatsModule.default ?? formatsModule;

const DRAFT_2020 = 'https://json-schema.org/draft/2020-12/schema';

export class SchemaError extends Error {}

/**
 * A feed's schema, checked and compiled: an object, draft 2020-12 (or no $schema), at most FEED_LIMITS.schemaBytes, with
 * no reference outside itself (Ajv fetches nothing and refuses one it can't resolve) and no unknown keyword (strict).
 */
export function compileSchema(text: string): Validate {
  if (Buffer.byteLength(text) > FEED_LIMITS.schemaBytes) throw new SchemaError(`The schema is over ${FEED_LIMITS.schemaBytes / 1024} KB.`);
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch {
    throw new SchemaError('The schema is not valid JSON.');
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new SchemaError('The schema must be a JSON object.');
  const declared = (schema as Record<string, unknown>).$schema;
  if (declared !== undefined && declared !== DRAFT_2020 && declared !== `${DRAFT_2020}#`) throw new SchemaError('The schema must be JSON Schema draft 2020-12.');
  // A schema checked asynchronously answers with a promise, not yes or no (QC3-3): never one here.
  if (/"\$async"\s*:/.test(text)) throw new SchemaError('The schema can’t be asynchronous ($async).');
  // Its own instance each time: an $id in one feed's schema never meets another's.
  const ajv = new Ajv2020({ strict: true, strictTypes: false, strictTuples: false, allErrors: false, validateFormats: true, addUsedSchema: false });
  addFormats(ajv);
  let validate: Validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    throw new SchemaError(`The schema can't be used: ${e instanceof Error ? e.message.slice(0, 200) : 'it did not compile'}.`);
  }
  if ((validate as { $async?: unknown }).$async) throw new SchemaError('The schema can’t be asynchronous ($async).');
  return validate;
}

// ---- Rules 5 to 7: links, control characters, credentials

/**
 * Whether a string is a web address to be checked (rule 5): trimmed, it starts with a scheme and //, with // or \\ (an
 * address relative to the scheme), or with a scheme that is never text (javascript:, data:, mailto: and the like).
 */
export function looksLikeUrl(s: string): boolean {
  const t = s.trim();
  if (/^[a-z][a-z0-9+.-]*:[\\/]{2}/i.test(t) || /^[\\/]{2}/.test(t) || /^(?:https?|ftp|wss?|javascript|vbscript|data|mailto|file|blob|about|tel|sms):/i.test(t)) return true;
  // One token that parses as an absolute address, whatever its scheme (QC1-10: ipfs:…, urn:…). Prose with a colon in it
  // ("My call: …") has spaces, so it isn't one.
  if (/\s/.test(t) || !/^[a-z][a-z0-9+.-]*:/i.test(t)) return false;
  try {
    new URL(t);
    return true;
  } catch {
    return false;
  }
}

/** Why an address is refused, or null: https only, no user or password, no port, and a listed host or one under it. */
export function linkProblem(s: string, hosts: readonly string[]): string | null {
  let u: URL;
  try {
    u = new URL(s.trim());
  } catch {
    return 'it is not a complete web address';
  }
  if (u.protocol !== 'https:') return 'it is not https';
  if (u.username || u.password) return 'it carries a user name or password';
  if (u.port) return 'it names a port';
  const host = u.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) return findSecrets(host).length ? "its host is not on the feed's list of link hosts" : `${host.slice(0, 80)} is not on the feed's list of link hosts`;
  return null;
}

// C0 and C1 control characters, other than a line break (\n, \r).
const CONTROL = /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

/**
 * A key as it may appear in a reason the owner reads (QC3-4): a short plain name, never anything shaped like a
 * credential (a key can be one) or long enough to carry one; anything else is "…".
 */
const safeKey = (k: string) => (/^[A-Za-z0-9_.-]{1,40}$/.test(k) && !findSecrets(k).length ? k : '…');

function strings(v: unknown, path: string, out: { path: string; s: string; key: boolean }[]): void {
  if (typeof v === 'string') out.push({ path, s: v, key: false });
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, `${path}/${i}`, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.push({ path: `${path}/${safeKey(k)}`, s: k, key: true });
      strings(x, `${path}/${safeKey(k)}`, out);
    }
  }
}

const shortPath = (p: string) => (p || '/').slice(0, 80);
/** Ajv's JSON Pointer to the failing place, each key made safe as above. */
const pointerPath = (p: string) => shortPath(p.split('/').map((c, i) => (i === 0 ? c : /^\d+$/.test(c) ? c : safeKey(c.replace(/~1/g, '/').replace(/~0/g, '~')))).join('/'));

/**
 * Rules 3 to 7 for one record's Markdown: the json block, the schema, links, control characters, credentials. (Rules 1,
 * 2 and 8, scope, tags and review, need the record and the owner, and are feeds.ts's.)
 */
export function checkBody(md: string, validate: Validate, linkHosts: readonly string[]): RuleResult {
  const blocks = jsonBlocks(md);
  if (blocks.length !== 1) return { ok: false, rule: 3, reason: blocks.length ? `The record has ${blocks.length} json blocks; it needs exactly one.` : 'The record has no json block.' };
  // A json fence in a quote or a list is a block too (QC2-5): counted anywhere, it must be the one.
  if (jsonFenceOpeners(md) > 1) return { ok: false, rule: 3, reason: 'The record has more than one json block (one is in a quote or a list); it needs exactly one.' };
  const text = blocks[0]!;
  if (Buffer.byteLength(text) > FEED_LIMITS.blockBytes) return { ok: false, rule: 3, reason: 'The json block is over 256 KB.' };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, rule: 3, reason: 'The json block does not parse.' };
  }
  const inexact = inexactJson(text);
  if (inexact) return { ok: false, rule: 3, reason: `The json block can't be served exactly: ${inexact}.` };
  return checkData(data, validate, linkHosts);
}

/** Rules 4 to 7 for data already parsed (a served item, checked again when the feed's rules change: QC1-5). */
export function checkData(data: unknown, validate: Validate, linkHosts: readonly string[]): RuleResult {
  const valid = validate(data) as unknown;
  // Only a plain yes or no counts (QC3-3): anything else is a schema that can't be used, and nothing passes it.
  if (typeof valid !== 'boolean') return { ok: false, rule: 4, reason: 'The feed’s schema can’t be checked here.' };
  if (!valid) {
    const e = validate.errors?.[0];
    return { ok: false, rule: 4, reason: `It does not match the feed's schema: ${pointerPath(e?.instancePath ?? '')} ${(e?.message ?? 'is not valid').slice(0, 160)}.` };
  }
  const all: { path: string; s: string; key: boolean }[] = [];
  strings(data, '', all);
  for (const x of all) {
    if (!x.key && looksLikeUrl(x.s)) {
      const p = linkProblem(x.s, linkHosts);
      if (p) return { ok: false, rule: 5, reason: `The link at ${shortPath(x.path)} is refused: ${p}.` };
    }
  }
  for (const x of all) if (CONTROL.test(x.s)) return { ok: false, rule: 6, reason: `The ${x.key ? 'key' : 'text'} at ${shortPath(x.path)} contains a control character.` };
  for (const x of all) {
    const kinds = findSecrets(x.s);
    if (kinds.length) return { ok: false, rule: 7, reason: `The ${x.key ? 'key' : 'text'} at ${shortPath(x.path)} looks like a credential (${kinds[0]}).` };
  }
  return { ok: true, data };
}
