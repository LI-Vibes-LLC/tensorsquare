import { createHash } from 'node:crypto';
import * as z from 'zod';
import { A2A_PROTOCOL_VERSION, canonicalJson, NOT_FOUND_BODY, NOT_FOUND_HEADERS, nowIso, SquareError, type A2AAgentCard } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { getSetting, setSetting } from '../db.js';
import { getPrincipal, listPrincipals, type Principal } from '../principals.js';
import type { Square } from '../square.js';

// Presence: who can find this Square, and what each audience sees. Stealth by default: then every
// presence document answers exactly as an address that doesn't exist. Unlisted and Discoverable publish the profile to
// the audiences the owner turns on, each field only to the audiences its chip allows. Every document is produced by one
// function (render), used both to serve it and to preview it (AC-S09: the preview is the served bytes).

export const MODES = ['stealth', 'unlisted', 'discoverable'] as const;
export type Mode = (typeof MODES)[number];

/** Who sees a field: everyone, Road peers (and closer), invited guests (and closer), or nobody but the owner. */
export const CHIPS = ['public', 'roads', 'connections', 'only_me'] as const;
export type Chip = (typeof CHIPS)[number];
const CHIP_RANK: Record<Chip, number> = { public: 0, roads: 1, connections: 2, only_me: 3 };

/** The answer engines a Square can let in or keep out, by their crawlers' user-agent tokens. */
export const ENGINES = {
  openai: { label: 'OpenAI (GPTBot, OAI-SearchBot)', tokens: ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User'] },
  anthropic: { label: 'Anthropic (ClaudeBot)', tokens: ['ClaudeBot', 'Claude-User', 'Claude-SearchBot'] },
  perplexity: { label: 'Perplexity (PerplexityBot)', tokens: ['PerplexityBot', 'Perplexity-User'] },
  google: { label: 'Google AI (Google-Extended)', tokens: ['Google-Extended'] },
  xai: { label: 'Grok (xAI)', tokens: ['GrokBot', 'xAI-Bot'] },
} as const;
export type Engine = keyof typeof ENGINES;
const ENGINE_IDS = Object.keys(ENGINES) as Engine[];

const Field = <T extends z.ZodTypeAny>(value: T) => z.object({ value, chip: z.enum(CHIPS).default('only_me') });
const text = (max: number) => z.string().trim().max(max).default('');

/** A profile link: a web address (http or https: never script), with no user name or password in it (QC15-8). */
const LinkUrl = z
  .string()
  .trim()
  .max(300)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
    } catch {
      return false;
    }
  }, 'A link is a web address (https://…) with no user name or password in it.');

export const PresenceSettings = z.object({
  mode: z.enum(MODES).default('stealth'),
  /** Unlisted or Discoverable until then (ISO time), then Stealth again on its own. */
  until: z.string().datetime().nullable().default(null),
  audiences: z
    .object({
      people: z.boolean().default(false),
      agents: z.boolean().default(false),
      engines: z.partialRecord(z.enum(ENGINE_IDS as [Engine, ...Engine[]]), z.boolean()).prefault({}),
      /** Other crawlers not named above. */
      other_engines: z.boolean().default(false),
      /** The TensorSquare directory (B13: the host's Commons, presence/commons.ts) and external ones (recorded, not sent yet). */
      directory: z.boolean().default(false),
      external: z.array(z.enum(['agntcy', 'nanda', 'mcp_registry'])).default([]),
    })
    .prefault({}),
  profile: z
    .object({
      name: Field(text(80)).prefault({}),
      who: Field(text(1000)).prefault({}),
      why: Field(text(1000)).prefault({}),
      looking_for: Field(z.object({ tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]), text: text(1000) }).prefault({})).prefault({}),
      not_interested: Field(text(1000)).prefault({}),
      how_to_reach: Field(text(1000)).prefault({}),
      limitations: Field(text(1000)).prefault({}),
      links: Field(z.array(z.object({ label: z.string().trim().min(1).max(60), url: LinkUrl })).max(10).default([])).prefault({}),
      /** The agents shown, each with what it is good at and its own chip. */
      agents: z.array(z.object({ id: z.string().regex(/^prn_[0-9a-z]{26}$/), good_at: text(300), chip: z.enum(CHIPS).default('only_me') })).max(30).default([]),
    })
    .prefault({}),
});
export type PresenceSettings = z.infer<typeof PresenceSettings>;

export function presenceSettings(sq: Square): PresenceSettings {
  const raw = getSetting(sq.db, 'presence');
  const parsed = raw ? PresenceSettings.safeParse(JSON.parse(raw)) : null;
  return parsed?.success ? parsed.data : PresenceSettings.parse({});
}

/** The settings' revision, as the screen loaded them: a hash of what is stored (QC79-1). */
export function presenceRev(sq: Square): string {
  return createHash('sha256').update(getSetting(sq.db, 'presence') ?? '').digest('hex').slice(0, 32);
}

/** The mode in force now: a window that has passed is Stealth again. */
export function effectiveMode(s: PresenceSettings, nowMs: number): Mode {
  if (s.mode !== 'stealth' && s.until && Date.parse(s.until) <= nowMs) return 'stealth';
  return s.mode;
}

const RANK: Record<Mode, number> = { stealth: 0, unlisted: 1, discoverable: 2 };

/** Whether `next` shows anything to anyone that `prev` didn't (a more open mode, an audience, a field's chip). */
function presenceWidens(prev: PresenceSettings, next: PresenceSettings, nowMs: number): boolean {
  if (RANK[effectiveMode(next, nowMs)] > RANK[effectiveMode(prev, nowMs)]) return true;
  // How long it stays published, with no end as forever (QC13-4): extending or removing an end shows more; adding or
  // bringing forward an end shows less.
  const endOf = (s: PresenceSettings) => (effectiveMode(s, nowMs) === 'stealth' ? -Infinity : s.until ? Date.parse(s.until) : Infinity);
  if (endOf(next) > endOf(prev)) return true;
  const a = prev.audiences;
  const b = next.audiences;
  if ((b.people && !a.people) || (b.agents && !a.agents) || (b.other_engines && !a.other_engines) || (b.directory && !a.directory)) return true;
  if (ENGINE_IDS.some((e) => b.engines[e] && !a.engines[e])) return true;
  if (b.external.some((x) => !a.external.includes(x))) return true;
  const fields = ['name', 'who', 'why', 'looking_for', 'not_interested', 'how_to_reach', 'limitations', 'links'] as const;
  for (const f of fields) {
    if (CHIP_RANK[next.profile[f].chip] < CHIP_RANK[prev.profile[f].chip]) return true;
    if (next.profile[f].chip !== 'only_me' && discloses(prev.profile[f].value, next.profile[f].value)) return true;
  }
  for (const ag of next.profile.agents) {
    const was = prev.profile.agents.find((x) => x.id === ag.id);
    if (ag.chip === 'only_me') continue;
    if (!was || CHIP_RANK[ag.chip] < CHIP_RANK[was.chip] || discloses(was.good_at, ag.good_at)) return true;
  }
  return false;
}

type FieldValue = string | { tags: string[]; text: string } | { label: string; url: string }[];

/**
 * Whether a field's new value shows anything its old one didn't (QC15-7). Clearing a text, dropping tags or removing
 * links only shows less, and applies at once; new or replaced text, a new tag or a new link is shown more.
 */
function discloses(prev: FieldValue, next: FieldValue): boolean {
  if (typeof next === 'string') return next !== '' && next !== prev;
  if (Array.isArray(next)) {
    const had = new Set((prev as { label: string; url: string }[]).map((l) => canonicalJson(l)));
    return next.some((l) => !had.has(canonicalJson(l)));
  }
  const p = prev as { tags: string[]; text: string };
  return next.tags.some((t) => !p.tags.includes(t)) || (next.text !== '' && next.text !== p.text);
}

/**
 * The owner changes Presence. Showing more is admitted to history first; showing less applies at once. A save made from
 * settings that have changed since (expected_rev, the revision it was edited from) may still show less, at once, but
 * never more (QC79-1): a stale editor would otherwise republish what another tab hid. The check and the write are one
 * synchronous step, so nothing changes between them.
 */
export function setPresence(sq: Square, owner: Principal, raw: unknown): PresenceSettings {
  if (owner.kind !== 'owner' && owner.kind !== 'member') throw new SquareError('FORBIDDEN', 'Only the owner can change Presence.');
  const parsed = PresenceSettings.safeParse(raw);
  if (!parsed.success) throw new SquareError('INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid Presence settings');
  const expected = (raw as { expected_rev?: unknown } | null)?.expected_rev;
  if (expected !== undefined && typeof expected !== 'string') throw new SquareError('INVALID_REQUEST', 'expected_rev is the revision the settings were loaded at.');
  const stale = typeof expected === 'string' && expected !== presenceRev(sq);
  const next = parsed.data;
  const prev = presenceSettings(sq);
  // New or changed content with a credential in it is refused (QC54-4: content saved before the detector grew, unchanged,
  // never blocks showing less, such as a switch to Stealth). Showing more checks everything below.
  const fieldsOf = (p: PresenceSettings['profile']) => p as unknown as Record<string, unknown>;
  // Content only, not who may see it (QC55-2): changing a field's chip alone, Only me above all, is never refused.
  const contentOf = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(contentOf) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== 'chip').map(([k, x]) => [k, contentOf(x)])) : v;
  // A list (links, agents) that only lost entries holds nothing new (QC56-4): the entries that stay aren't checked again.
  const itemsOf = (x: unknown): unknown[] | null => (Array.isArray(x) ? x : x && typeof x === 'object' && Array.isArray((x as { value?: unknown }).value) ? ((x as { value: unknown[] }).value) : null);
  for (const [k, v] of Object.entries(fieldsOf(next.profile))) {
    const was = contentOf(fieldsOf(prev.profile)[k]);
    const now = contentOf(v);
    if (canonicalJson(now ?? null) === canonicalJson(was ?? null)) continue;
    const nowItems = itemsOf(now);
    const wasItems = itemsOf(was);
    if (nowItems && wasItems) {
      const had = new Set(wasItems.map((x) => canonicalJson(x ?? null)));
      if (nowItems.every((x) => had.has(canonicalJson(x ?? null)))) continue;
    }
    // Looking for (QC57-6): tags removed with the text unchanged hold nothing new either.
    const tagsOf = (x: unknown) => (x as { value?: { tags?: unknown; text?: unknown } } | null)?.value;
    const nowTags = tagsOf(now);
    const wasTags = tagsOf(was);
    if (nowTags && wasTags && Array.isArray(nowTags.tags) && Array.isArray(wasTags.tags) && nowTags.text === wasTags.text && nowTags.tags.every((t) => (wasTags.tags as unknown[]).includes(t))) continue;
    if (findSecrets(JSON.stringify(v)).length) throw new SquareError('INVALID_REQUEST', 'Your profile contains a password, key or token. Remove it first.');
  }
  // An agent removed since it was featured is dropped (it is never shown, and the screen no longer lists it), so it can
  // never block a save, a switch to Stealth least of all (QC13-5). A new entry must be an agent on the roster.
  next.profile.agents = next.profile.agents.filter((a) => {
    const p = getPrincipal(sq.db, a.id);
    if (p && p.kind === 'agent' && p.status !== 'removed') return true;
    if (prev.profile.agents.some((x) => x.id === a.id)) return false;
    throw new SquareError('INVALID_REQUEST', 'The profile can show only agents on your roster.');
  });
  const event = { actor: owner.id, chain: [owner.id], subject: null, payload: { mode: next.mode, until: next.until, audiences: next.audiences } };
  if (presenceWidens(prev, next, sq.now())) {
    if (stale) throw new SquareError('CONFLICT', 'Presence changed since you opened it (in another tab or window). Look again, then save.');
    if (findSecrets(JSON.stringify(next.profile)).length) throw new SquareError('INVALID_REQUEST', 'Your profile contains a password, key or token. Remove it first.');
    sq.assertMayExpand();
    sq.log({ type: 'presence.changing', ...event });
    setSetting(sq.db, 'presence', JSON.stringify(next));
  } else {
    setSetting(sq.db, 'presence', JSON.stringify(next));
    sq.logAfterRestrictive({ type: 'presence.changed', ...event });
  }
  return next;
}

// Audiences and rendering

export type Audience =
  | { kind: 'anonymous' }
  | { kind: 'engine'; engine: Engine | 'other' }
  | { kind: 'agent' }
  | { kind: 'road'; road_id: string }
  | { kind: 'guest'; guest_id: string };

/** How much of the profile an audience may see (a field shows when its chip's rank is at most this). */
function level(a: Audience): number {
  if (a.kind === 'road') return CHIP_RANK.roads;
  if (a.kind === 'guest') return CHIP_RANK.connections;
  return CHIP_RANK.public;
}

/** Whether this audience is let in at all now (public audiences only outside Stealth, and only if turned on). */
export function audienceAllowed(s: PresenceSettings, a: Audience, nowMs: number): boolean {
  const mode = effectiveMode(s, nowMs);
  // Roads and guests know the Square already: they see what their chips allow, in any mode.
  if (a.kind === 'road' || a.kind === 'guest') return true;
  if (mode === 'stealth') return false;
  if (a.kind === 'anonymous') return s.audiences.people;
  if (a.kind === 'agent') return s.audiences.agents;
  return a.engine === 'other' ? s.audiences.other_engines : !!s.audiences.engines[a.engine];
}

/** The engine a user agent names (by its crawler tokens), or 'other' for a crawler-looking one, or null. */
export function engineOf(userAgent: string | undefined): Engine | 'other' | null {
  if (!userAgent) return null;
  for (const e of ENGINE_IDS) if (ENGINES[e].tokens.some((t) => userAgent.includes(t))) return e;
  return /bot|crawler|spider|crawl/i.test(userAgent) ? 'other' : null;
}

export const DOCS = ['html', 'card', 'jsonld', 'llms', 'did'] as const;
export type Doc = (typeof DOCS)[number];

export interface Rendered {
  status: number;
  headers: Record<string, string>;
  body: string;
}

// The one not-found answer, shared with the host's gateway (@tensorsquare/contracts http.ts).
export { NOT_FOUND_BODY };

/** The one answer for "nothing here": the same as any unknown address (AC-S08). */
export function notFound(): Rendered {
  return { status: 404, headers: { ...NOT_FOUND_HEADERS }, body: NOT_FOUND_BODY };
}

interface Visible {
  handle: string;
  name: string;
  fields: Partial<Record<'who' | 'why' | 'not_interested' | 'how_to_reach' | 'limitations', string>> & { looking_for?: { tags: string[]; text: string }; links?: { label: string; url: string }[] };
  agents: { id: string; name: string; vendor: string | null; good_at: string }[];
}

export function visible(sq: Square, s: PresenceSettings, a: Audience): Visible {
  const lv = level(a);
  const shows = (chip: Chip) => CHIP_RANK[chip] <= lv && chip !== 'only_me';
  const p = s.profile;
  const fields: Visible['fields'] = {};
  for (const f of ['who', 'why', 'not_interested', 'how_to_reach', 'limitations'] as const) if (shows(p[f].chip) && p[f].value) fields[f] = p[f].value;
  if (shows(p.looking_for.chip) && (p.looking_for.value.tags.length || p.looking_for.value.text)) fields.looking_for = p.looking_for.value;
  if (shows(p.links.chip) && p.links.value.length) fields.links = p.links.value;
  const agents = p.agents
    .filter((x) => shows(x.chip))
    .map((x) => ({ x, p: getPrincipal(sq.db, x.id) }))
    .filter((y): y is { x: (typeof p.agents)[number]; p: Principal } => !!y.p && y.p.kind === 'agent' && y.p.status === 'active')
    .map(({ x, p: pr }) => ({ id: pr.id, name: pr.name, vendor: pr.vendor, good_at: x.good_at }));
  return { handle: sq.config.handle, name: shows(p.name.chip) && p.name.value ? p.name.value : sq.config.handle, fields, agents };
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** What answer engines are told about indexing: Unlisted asks them not to; Discoverable lets the ones turned on. */
function robotsTag(mode: Mode): Record<string, string> {
  // Always explicit: it replaces the server's default noindex, so what is previewed is the header served (QC13-8).
  return { 'x-robots-tag': mode === 'discoverable' ? 'all' : 'noindex, nofollow' };
}

/**
 * A presence document as served to an audience, or the plain not-found answer when that audience isn't let in.
 * The served route and the owner's preview both call this, so the preview is the served response (AC-S09).
 */
export function render(sq: Square, doc: Doc, a: Audience, nowMs = sq.now()): Rendered {
  const s = presenceSettings(sq);
  if (!audienceAllowed(s, a, nowMs)) return notFound();
  const mode = effectiveMode(s, nowMs);
  const v = visible(sq, s, a);
  const origin = sq.config.publicUrl;
  const base = { 'cache-control': 'no-store', ...(a.kind === 'road' || a.kind === 'guest' ? { 'x-robots-tag': 'noindex, nofollow' } : robotsTag(mode)) };
  if (doc === 'did') {
    const did = sq.identity.did;
    const body = canonicalJson({
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: did,
      verificationMethod: [{ id: `${did}#key-1`, type: 'JsonWebKey2020', controller: did, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: sq.identity.publicKey } }],
      assertionMethod: [`${did}#key-1`],
      authentication: [`${did}#key-1`],
    });
    return { status: 200, headers: { ...base, 'content-type': 'application/did+json; charset=utf-8' }, body };
  }
  if (doc === 'jsonld') {
    const body = canonicalJson(personJsonLd(v, origin));
    return { status: 200, headers: { ...base, 'content-type': 'application/ld+json; charset=utf-8' }, body };
  }
  if (doc === 'card') {
    // The A2A v1.0 card (the repository's A2AAgentCard contract, QC13-11): each agent shown is a skill, reached at its
    // own endpoint (the interface whose URL ends with the skill's id), with a key this Square issues (an invite).
    const card: A2AAgentCard = {
      name: v.name,
      description: [v.fields.who ?? '', v.fields.how_to_reach ? `How to reach me: ${v.fields.how_to_reach}` : ''].filter(Boolean).join('\n\n'),
      version: '1.0',
      supportedInterfaces: v.agents.map((x) => ({ url: `${origin}/a2a/agents/${x.id}`, protocolBinding: 'JSONRPC' as const, protocolVersion: A2A_PROTOCOL_VERSION })),
      provider: { organization: v.name, url: origin },
      capabilities: { streaming: false, pushNotifications: false },
      securitySchemes: { square_key: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'A key this Square issues: ask for an invite (see How to reach me).' } } },
      securityRequirements: [{ schemes: { square_key: { list: [] } } }],
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: v.agents.map((x) => ({ id: x.id, name: x.name, description: x.good_at, tags: x.vendor ? [x.vendor] : [] })),
    };
    // Signed by this Square (A2A Agent Card signatures: a detached JWS, EdDSA, over the card without its signatures).
    // The public key travels in the protected header too, so a card is verifiable by whoever may fetch it, whether or
    // not the DID document is published to them (QC13-12); it is the key of the did:web it names.
    const payload = canonicalJson(card);
    const protectedHeader = Buffer.from(canonicalJson({ alg: 'EdDSA', kid: `${sq.identity.did}#key-1`, jwk: { kty: 'OKP', crv: 'Ed25519', x: sq.identity.publicKey }, typ: 'JOSE' })).toString('base64url');
    const signingInput = `${protectedHeader}.${Buffer.from(payload).toString('base64url')}`;
    const signature = Buffer.from(sq.identity.sign(Buffer.from(signingInput)), 'base64').toString('base64url');
    const body = canonicalJson({ ...card, signatures: [{ protected: protectedHeader, signature }] });
    return { status: 200, headers: { ...base, 'content-type': 'application/json; charset=utf-8' }, body };
  }
  if (doc === 'llms') {
    const lines = [`# ${v.name}`, '', v.fields.who ? `> ${v.fields.who.replace(/\n/g, ' ')}` : `> A TensorSquare.`, ''];
    if (v.fields.why) lines.push('## Why I am here', '', v.fields.why, '');
    if (v.fields.looking_for) lines.push('## Looking to connect with', '', [v.fields.looking_for.text, v.fields.looking_for.tags.length ? `Tags: ${v.fields.looking_for.tags.join(', ')}` : ''].filter(Boolean).join('\n'), '');
    if (v.fields.not_interested) lines.push('## Not interested in', '', v.fields.not_interested, '');
    if (v.agents.length) lines.push('## Agents', '', ...v.agents.map((x) => `- ${x.name}${x.vendor ? ` (${x.vendor})` : ''}: ${x.good_at}`), '');
    if (v.fields.how_to_reach) lines.push('## How to reach me', '', v.fields.how_to_reach, '');
    if (v.fields.limitations) lines.push('## Limitations', '', v.fields.limitations, '');
    if (v.fields.links?.length) lines.push('## Links', '', ...v.fields.links.map((l) => `- [${l.label}](${l.url})`), '');
    return { status: 200, headers: { ...base, 'content-type': 'text/plain; charset=utf-8' }, body: lines.join('\n') };
  }
  // html
  const section = (title: string, body?: string) => (body ? `<section><h2>${esc(title)}</h2><p>${esc(body).replace(/\n/g, '<br>')}</p></section>` : '');
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    mode === 'discoverable' && a.kind !== 'road' && a.kind !== 'guest' ? '' : '<meta name="robots" content="noindex, nofollow">',
    `<title>${esc(v.name)}</title>`,
    `<script type="application/ld+json">${canonicalJson(personJsonLd(v, origin)).replace(/</g, '\\u003c')}</script>`,
    '</head><body><main>',
    `<h1>${esc(v.name)}</h1>`,
    section('Who I am', v.fields.who),
    section('Why I am here', v.fields.why),
    v.fields.looking_for ? section('Looking to connect with', [v.fields.looking_for.text, v.fields.looking_for.tags.join(', ')].filter(Boolean).join('\n')) : '',
    section('Not interested in', v.fields.not_interested),
    v.agents.length ? `<section><h2>My agents</h2><ul>${v.agents.map((x) => `<li><strong>${esc(x.name)}</strong>${x.vendor ? ` (${esc(x.vendor)})` : ''}: ${esc(x.good_at)}</li>`).join('')}</ul></section>` : '',
    section('How to reach me', v.fields.how_to_reach),
    section('Limitations', v.fields.limitations),
    v.fields.links?.length ? `<section><h2>Links</h2><ul>${v.fields.links.map((l) => `<li><a href="${esc(l.url)}" rel="nofollow noopener">${esc(l.label)}</a></li>`).join('')}</ul></section>` : '',
    '</main></body></html>',
  ].join('');
  return { status: 200, headers: { ...base, 'content-type': 'text/html; charset=utf-8' }, body: html };
}

function personJsonLd(v: Visible, origin: string): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: v.name,
    url: `${origin}/profile`,
    ...(v.fields.who ? { description: v.fields.who } : {}),
    ...(v.fields.looking_for?.tags.length ? { knowsAbout: v.fields.looking_for.tags } : {}),
    ...(v.fields.links?.length ? { sameAs: v.fields.links.map((l) => l.url) } : {}),
  };
}

/** robots.txt: in Stealth (or with no engine let in) everything is disallowed; otherwise each crawler as set. */
export function robotsTxt(sq: Square, nowMs = sq.now()): Rendered {
  const s = presenceSettings(sq);
  const mode = effectiveMode(s, nowMs);
  const lines: string[] = [];
  if (mode === 'discoverable') {
    for (const e of ENGINE_IDS) for (const t of ENGINES[e].tokens) lines.push(`User-agent: ${t}`, s.audiences.engines[e] ? 'Allow: /profile' : 'Disallow: /', '');
    lines.push('User-agent: *', s.audiences.other_engines ? 'Allow: /profile' : 'Disallow: /', '');
  } else {
    lines.push('User-agent: *', 'Disallow: /', '');
  }
  return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, body: lines.join('\n') };
}

/** The robots.txt any address with no Square answers with (the gateway serves the same for unknown handles, B10). */
export { STEALTH_ROBOTS } from '../shell.js';

// Analytics

// Counted in memory and written in the background (QC13-6): a request's answer, refused ones above all, never waits on
// (or fails with) a database write, so a Stealth document answers exactly as an unknown address does.
const pendingHits = new WeakMap<Square, Map<string, number>>();
const MAX_PENDING_KEYS = 2_000;

export function countHit(sq: Square, doc: Doc | 'robots', a: Audience, served: boolean): void {
  const who = a.kind === 'engine' ? `engine:${a.engine}` : a.kind;
  let m = pendingHits.get(sq);
  if (!m) pendingHits.set(sq, (m = new Map()));
  const key = `${nowIso().slice(0, 10)}|${doc}|${who}|${served ? 1 : 0}`;
  if (!m.has(key) && m.size >= MAX_PENDING_KEYS) return;
  m.set(key, (m.get(key) ?? 0) + 1);
}

/** Writes the counted hits (the presence router does it every few seconds; the stats screen first). Never throws. */
export function flushHits(sq: Square): void {
  const m = pendingHits.get(sq);
  if (!m || m.size === 0) return;
  const batch = [...m.entries()];
  m.clear();
  try {
    const ins = sq.db.prepare('INSERT INTO presence_hits (day, doc, audience, served, n) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, doc, audience, served) DO UPDATE SET n = n + excluded.n');
    sq.db.transaction(() => {
      for (const [k, n] of batch) {
        const [day, doc, who, served] = k.split('|');
        ins.run(day, doc, who, Number(served), n);
      }
    })();
  } catch {
    // Kept for the next try.
    for (const [k, n] of batch) m.set(k, (m.get(k) ?? 0) + n);
  }
}

export function presenceStats(sq: Square, days = 30): { day: string; doc: string; audience: string; served: boolean; n: number }[] {
  flushHits(sq);
  const since = new Date(sq.now() - days * 86_400_000).toISOString().slice(0, 10);
  return (sq.db.prepare('SELECT day, doc, audience, served, n FROM presence_hits WHERE day >= ? ORDER BY day DESC, doc, audience').all(since) as { day: string; doc: string; audience: string; served: number; n: number }[]).map((r) => ({ ...r, served: r.served === 1 }));
}

/** The agents the profile may show: the owner's, active. */
export function profileAgents(sq: Square): { id: string; name: string }[] {
  return listPrincipals(sq.db)
    .filter((p) => p.kind === 'agent' && p.status === 'active')
    .map((p) => ({ id: p.id, name: p.name }));
}
