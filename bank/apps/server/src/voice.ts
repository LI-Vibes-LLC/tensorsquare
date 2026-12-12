// Voice profiles: a person's writing voice, learned from the difference between what bots drafted for them and what
// they actually posted. Bots record their drafts and, later, the posted texts they read back (TensorBank never reads or
// posts anywhere itself); TensorBank matches each post to a draft (a pair, with its edit metrics) or keeps it as an
// original, distils the lot into a versioned style guide through an AI task (voice-distill) for the owner to confirm,
// and gives drafters the current guide, exemplars and similar past edits in one call.
//
// Which connections may record (writers) or read (readers; writers too) is set per profile by the owner. The owner's
// own apps may do both. A paused profile records nothing and isn't distilled; drafters keep the last confirmed guide.
import { foldCase, type DB } from './db/db.js';
import { currentPrincipal, type Principal } from './principals.js';
import { findSecrets, findSecretsAcross, TooManyToCheck } from './secrets.js';
import { newId, nowIso } from './util.js';
import { changedWords, charEditRatio, compareCost, postedText, editClass, jaccard, ownText, similarity, tokenEditRatio, wordDiff, words, type DiffPart } from './voicediff.js';
import { createWorkItem } from './work.js';

export const VOICE_TASK = 'voice-distill';

export const VOICE_LIMITS = {
  nameMax: 60,
  descriptionMax: 500,
  channels: 20,
  channelMax: 40,
  pillarMax: 40,
  keyMax: 80,
  textMax: 25_000,
  urlMax: 500,
  noteMax: 1000,
  batchDrafts: 50,
  batchPosted: 100,
  /** Items one connection may record per hour across its profiles. */
  perHourItems: 1000,
  examplesMax: 10,
  /** Drafts compared in full with a post (the closest by shared words first). */
  candidatesFull: 5,
  /** Open drafts a post is matched against (the channel's or reply target's newest), and how much of each the
   *  shared-words pass reads. */
  candidatesMax: 200,
  prefilterChars: 2000,
  /** Edit-distance cells one call's matching may work through (compareCost); past it, shared words alone decide. */
  matchCells: 30_000_000,
  /** Items given to one distillation, newest first, and how much of each text. */
  distillItems: 150,
  distillTextMax: 2000,
  /** What one distillation's material may come to, as JSON characters (playbook budget 60,000 tokens, ~4 characters
   *  each, with room for the guide it writes). */
  distillChars: 150_000,
  guideMax: 30_000,
  /** The guide and its rules together, as JSON characters: what a distillation must carry before any new item (distillChars). */
  guideTotalMax: 60_000,
  rulesMax: 100,
  ruleMax: 500,
  exemplarsMax: 30,
  reasonMax: 300,
};

export interface VoiceSettings {
  /** Similarity a post needs to match a draft written for the same reply target. */
  reply_match: number;
  /** Similarity a post needs to match a draft by text alone. */
  match: number;
  /** Below match but at least this: kept as an original the owner is asked about (ambiguous). */
  ambiguous: number;
  /** Days a draft may wait for its post; older open drafts count as not used. */
  window_days: number;
  /** New items a scheduled distillation waits for. */
  min_items: number;
  /** Distil weekly (Sundays) when enough new items have come in. */
  auto_distill: boolean;
}

export const DEFAULT_SETTINGS: VoiceSettings = { reply_match: 0.35, match: 0.6, ambiguous: 0.45, window_days: 7, min_items: 5, auto_distill: true };

export class VoiceError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'forbidden' | 'conflict' | 'paused' | 'rate_limited' = 'invalid',
  ) {
    super(message);
  }
}

export interface VoiceProfile {
  id: string;
  name: string;
  description: string | null;
  channels: string[];
  paused: boolean;
  settings: VoiceSettings;
  created_at: string;
  updated_at: string;
}

interface ProfileRow {
  id: string;
  name: string;
  description: string | null;
  channels: string;
  paused: number;
  settings: string;
  created_at: string;
  updated_at: string;
}

export interface VoiceItemRow {
  id: string;
  profile_id: string;
  kind: 'draft' | 'pair' | 'original' | 'rejection';
  status: 'open' | 'used' | 'expired' | 'active' | 'ambiguous';
  channel: string;
  pillar: string | null;
  draft_key: string | null;
  batch_key: string | null;
  draft_text: string | null;
  final_text: string | null;
  reply_target: string | null;
  external_id: string | null;
  posted_url: string | null;
  posted_at: string | null;
  draft_item_id: string | null;
  match_method: string | null;
  match_confidence: number | null;
  nearest_item_id: string | null;
  nearest_similarity: number | null;
  edit_class: string | null;
  char_edit_ratio: number | null;
  token_edit_ratio: number | null;
  length_delta: number | null;
  note: string | null;
  learn: number;
  claims_flag: number;
  exemplar: number;
  exemplar_reason: string | null;
  guide_version_used: number | null;
  /** The confirmed guide version it was learned into (null: not yet). */
  distilled_in: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

function toProfile(r: ProfileRow): VoiceProfile {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    channels: JSON.parse(r.channels) as string[],
    paused: r.paused === 1,
    settings: { ...DEFAULT_SETTINGS, ...(JSON.parse(r.settings) as Partial<VoiceSettings>) },
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** A channel's platform: its name up to the first - (x-reply, x-post: x; reddit-comment: reddit). Post ids are unique per platform. */
export const platformOf = (channel: string) => channel.split('-')[0]!;
/** platformOf in SQL, on voice_items.channel (as migration 146's index has it). */
const PLATFORM_SQL = "substr(channel, 1, instr(channel || '-', '-') - 1)";

/** A channel or pillar name: lower-case letters, digits and - (x-reply, reddit-comment, pillar-gov). */
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function cleanChannel(c: unknown, what = 'channel'): string {
  const v = typeof c === 'string' ? c.trim().toLowerCase() : '';
  if (!NAME_RE.test(v)) throw new VoiceError(`${what} must be 1-40 lower-case letters, digits or - (e.g. x-reply).`);
  return v;
}

function refuseSecrets(texts: (string | null | undefined)[], what: string): void {
  const found = findSecrets(texts.filter(Boolean).join('\n'));
  if (found.length) throw new VoiceError(`The ${what} contains ${found.join(' and ')}; voice records never hold credentials.`);
}

/**
 * A guide's text, its rules, its exemplar reasons and its changelog, each with each other (shown and handed to drafters
 * together: QC342-1, QC343-1).
 */
/** A guide's fields its credential check compares (shared with the stored-credential sweep, maintenance.ts). */
export function guideStrings(guideMd: string, rules: { text: string }[], exemplars: { reason?: string | null }[], changelog: string | null, model?: string | null): (string | null | undefined)[] {
  // (The model name too: stored and shown with the guide, QC363-1.)
  return [guideMd, changelog, model, ...rules.map((r) => r.text), ...exemplars.map((e) => e.reason)];
}

function refuseGuideSecrets(guideMd: string, rules: { text: string }[], exemplars: { reason?: string | null }[], changelog: string | null, model: string | null): void {
  let found: string[];
  try {
    found = findSecretsAcross(guideStrings(guideMd, rules, exemplars, changelog, model));
  } catch (err) {
    if (err instanceof TooManyToCheck) throw new VoiceError('This guide has too many rules and reasons to check at once.');
    throw err;
  }
  if (found.length) throw new VoiceError(`Together, the guide, its rules and its exemplar reasons would contain ${found.join(' and ')}; voice records never hold credentials.`);
}

/**
 * A voice item as it will be stored (its draft, post, note and reason, wherever each came from: a draft is copied into
 * the pair or rejection made of it), each field with each other one: a name in one and its value in another is a
 * credential, refused before anything is written or a draft is used up (QC335-2, QC336-1).
 */
function refuseItemSecrets(fields: { draft_text?: string | null; final_text?: string | null; note?: string | null; exemplar_reason?: string | null }, what: string): void {
  const found = findSecretsAcross([fields.draft_text, fields.final_text, fields.note, fields.exemplar_reason]);
  if (found.length) throw new VoiceError(`Together, the ${what} would contain ${found.join(' and ')}; voice records never hold credentials.`);
}

// ---------------------------------------------------------------------------------------------------------------
// Profiles and access

export function listProfiles(db: DB): (VoiceProfile & { counts: Record<string, number>; writers: string[]; readers: string[]; guide_version: number | null })[] {
  const rows = db.prepare('SELECT * FROM voice_profiles ORDER BY name').all() as ProfileRow[];
  return rows.map((r) => {
    const counts: Record<string, number> = { draft: 0, pair: 0, original: 0, rejection: 0, ambiguous: 0 };
    for (const c of db.prepare('SELECT kind, status, COUNT(*) AS n FROM voice_items WHERE profile_id = ? GROUP BY kind, status').all(r.id) as { kind: string; status: string; n: number }[]) {
      counts[c.kind] = (counts[c.kind] ?? 0) + c.n;
      if (c.status === 'ambiguous') counts.ambiguous! += c.n;
    }
    const access = db.prepare('SELECT principal_id, role FROM voice_access WHERE profile_id = ?').all(r.id) as { principal_id: string; role: string }[];
    const g = currentGuide(db, r.id);
    return {
      ...toProfile(r),
      counts,
      writers: access.filter((a) => a.role === 'writer').map((a) => a.principal_id),
      readers: access.filter((a) => a.role === 'reader').map((a) => a.principal_id),
      guide_version: g?.version ?? null,
    };
  });
}

export function getProfile(db: DB, id: string): VoiceProfile {
  const r = db.prepare('SELECT * FROM voice_profiles WHERE id = ?').get(id) as ProfileRow | undefined;
  if (!r) throw new VoiceError('No such voice profile.', 'not_found');
  return toProfile(r);
}

export interface ProfileInput {
  name?: string;
  description?: string | null;
  channels?: string[];
  paused?: boolean;
  settings?: Partial<VoiceSettings>;
}

function cleanSettings(s: Partial<VoiceSettings> | undefined, base: VoiceSettings): VoiceSettings {
  const out = { ...base, ...(s ?? {}) };
  const unit = (v: number, what: string) => {
    if (!(typeof v === 'number' && v >= 0 && v <= 1)) throw new VoiceError(`${what} must be between 0 and 1.`);
  };
  unit(out.reply_match, 'reply_match');
  unit(out.match, 'match');
  unit(out.ambiguous, 'ambiguous');
  if (out.ambiguous > out.match) throw new VoiceError('ambiguous must not be above match.');
  if (!Number.isInteger(out.window_days) || out.window_days < 1 || out.window_days > 60) throw new VoiceError('window_days must be 1-60.');
  if (!Number.isInteger(out.min_items) || out.min_items < 1 || out.min_items > 500) throw new VoiceError('min_items must be 1-500.');
  out.auto_distill = !!out.auto_distill;
  return out;
}

function cleanProfile(input: ProfileInput, base?: VoiceProfile): { name: string; description: string | null; channels: string[]; paused: boolean; settings: VoiceSettings } {
  const name = (input.name ?? base?.name ?? '').trim();
  if (!name || name.length > VOICE_LIMITS.nameMax || /[\x00-\x1f]/.test(name)) throw new VoiceError(`The name must be 1-${VOICE_LIMITS.nameMax} characters.`);
  const description = input.description !== undefined ? input.description?.trim() || null : (base?.description ?? null);
  if (description && description.length > VOICE_LIMITS.descriptionMax) throw new VoiceError(`The description must be at most ${VOICE_LIMITS.descriptionMax} characters.`);
  const channels = input.channels !== undefined ? [...new Set(input.channels.map((c) => cleanChannel(c)))] : (base?.channels ?? []);
  if (channels.length > VOICE_LIMITS.channels) throw new VoiceError(`At most ${VOICE_LIMITS.channels} channels.`);
  refuseSecrets([name, description, ...channels], 'profile');
  return { name, description, channels, paused: input.paused ?? base?.paused ?? false, settings: cleanSettings(input.settings, base?.settings ?? DEFAULT_SETTINGS) };
}

export function createProfile(db: DB, input: ProfileInput): VoiceProfile {
  const p = cleanProfile(input);
  if (db.prepare('SELECT 1 FROM voice_profiles WHERE name = ? COLLATE NOCASE').get(p.name)) throw new VoiceError('A voice profile with that name exists.', 'conflict');
  const id = newId('vp');
  const now = nowIso();
  db.prepare('INSERT INTO voice_profiles (id, name, description, channels, paused, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    p.name,
    p.description,
    JSON.stringify(p.channels),
    p.paused ? 1 : 0,
    JSON.stringify(p.settings),
    now,
    now,
  );
  return getProfile(db, id);
}

export function updateProfile(db: DB, id: string, input: ProfileInput): VoiceProfile {
  return db
    .transaction(() => {
      const base = getProfile(db, id);
      const p = cleanProfile(input, base);
      if (db.prepare('SELECT 1 FROM voice_profiles WHERE name = ? COLLATE NOCASE AND id != ?').get(p.name, id)) throw new VoiceError('A voice profile with that name exists.', 'conflict');
      db.prepare('UPDATE voice_profiles SET name = ?, description = ?, channels = ?, paused = ?, settings = ?, updated_at = ? WHERE id = ?').run(
        p.name,
        p.description,
        JSON.stringify(p.channels),
        p.paused ? 1 : 0,
        JSON.stringify(p.settings),
        nowIso(),
        id,
      );
      // Paused: a queued distillation is withdrawn.
      refreshDistills(db, id);
      return getProfile(db, id);
    })
    .immediate();
}

export function deleteProfile(db: DB, id: string): void {
  db.transaction(() => {
    if (db.prepare('DELETE FROM voice_profiles WHERE id = ?').run(id).changes === 0) throw new VoiceError('No such voice profile.', 'not_found');
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'profile_removed', updated_at = ? WHERE status = 'pending' AND json_extract(params, '$.profile_id') = ?").run(nowIso(), id);
    scrubCopies(db, id);
  })();
}

/**
 * Work (distillations, and evaluations of them, whatever their status) and evaluation cases that copied a profile's
 * material keep none of a deleted profile (only its id, for provenance), or of a deleted item (it leaves their item
 * lists); evaluation outputs written from a deleted profile's material go.
 */
export function scrubCopies(db: DB, profileId: string, itemId?: string): void {
  const now = nowIso();
  // The item leaves the list, and the word signals (counted over every item, it among them) go: they may hold its words.
  const without = (p: Record<string, unknown>) => ({
    ...p,
    items: ((p.items as { item_id?: unknown }[] | undefined) ?? []).filter((x) => x.item_id !== itemId),
    ...('signals' in p ? { signals: { words_removed: [], words_added: [] } } : {}),
  });
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE json_extract(params, '$.profile_id') = ?").all(profileId) as { id: string; params: string }[]) {
    const p = JSON.parse(w.params) as Record<string, unknown>;
    const next = itemId ? without(p) : { profile_id: profileId, withdrawn: 'profile deleted' };
    db.prepare("UPDATE work_items SET params = ?, hold_reason = CASE WHEN hold_reason IS NULL THEN NULL ELSE 'Removed with deleted voice material.' END, updated_at = ? WHERE id = ?").run(JSON.stringify(next), now, w.id);
    if (!itemId) db.prepare("UPDATE eval_outputs SET output = NULL, status = 'withdrawn' WHERE work_id = ?").run(w.id);
  }
  // Workers' notes on their runs (yield.ts) are free text that may quote voice material: every one goes (their runs'
  // counts stay). Notes sent after this are refused while the run that saw it goes on (deletedSince).
  // (Only TensorBank's own placeholders are left as they are: a worker's note may begin with the same words.)
  db.prepare("UPDATE worker_notes SET summary = 'Removed with deleted voice material.' WHERE summary NOT IN ('Removed with deleted voice material.', 'Removed with a deleted record.')").run();
  for (const c of db.prepare("SELECT id, params FROM eval_cases WHERE json_extract(params, '$.profile_id') = ?").all(profileId) as { id: string; params: string }[]) {
    if (!itemId) db.prepare('DELETE FROM eval_cases WHERE id = ?').run(c.id);
    else db.prepare('UPDATE eval_cases SET params = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(without(JSON.parse(c.params) as Record<string, unknown>)), now, c.id);
  }
}

/** How many words in a row of a deleted item's text count as quoting it (a shorter item: all of it, from 3 words). */
const QUOTE_RUN = 6;
const QUOTE_REMOVED = '[removed: deleted voice item]';

/** A word as compared for quoting: lowercase, without the punctuation around it. */
function quoteKey(w: string): string {
  return w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/**
 * The text with every span that repeats one of `sources` (QUOTE_RUN words in a row, or a short source whole, ignoring
 * case, spacing and surrounding punctuation) replaced by a marker.
 */
export function withoutQuoted(text: string, sources: string[]): string {
  const words = [...text.matchAll(/\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, key: quoteKey(m[0]) })).filter((w) => w.key);
  const marked = new Array<boolean>(words.length).fill(false);
  for (const s of sources) {
    const keys = (s.match(/\S+/g) ?? []).map(quoteKey).filter(Boolean);
    const n = Math.min(QUOTE_RUN, keys.length);
    if (n < 3) continue;
    const runs = new Set<string>();
    for (let i = 0; i + n <= keys.length; i++) runs.add(keys.slice(i, i + n).join(' '));
    for (let i = 0; i + n <= words.length; i++) {
      if (runs.has(words.slice(i, i + n).map((w) => w.key).join(' '))) marked.fill(true, i, i + n);
    }
  }
  if (!marked.includes(true)) return text;
  let out = '';
  let at = 0;
  for (let i = 0; i < words.length; i++) {
    if (!marked[i]) continue;
    let j = i;
    while (j + 1 < words.length && marked[j + 1]) j++;
    out += text.slice(at, words[i]!.start) + QUOTE_REMOVED;
    at = words[j]!.end;
    i = j;
  }
  return out + text.slice(at);
}

/** The words a voice item holds (its texts and the owner's note on it), as deleting it must remove them elsewhere. */
export function voiceItemTexts(r: Pick<VoiceItemRow, 'draft_text' | 'final_text' | 'note'>): string[] {
  return [r.draft_text, r.final_text, r.note].filter((t): t is string => !!t);
}

/**
 * The texts of these items as work and evaluation cases were given them (draft, final, stated reason), whatever they
 * say now: an earlier note or text a guide may quote was given to a distillation first (QC350-1). Read before
 * scrubCopies removes those copies.
 */
export function copiedItemTexts(db: DB, profileId: string, itemIds: string[], fields: readonly string[] = ['draft', 'final', 'stated_reason']): string[] {
  if (!itemIds.length) return [];
  const out = new Set<string>();
  const rows = db
    .prepare("SELECT params FROM work_items WHERE json_extract(params, '$.profile_id') = ? UNION ALL SELECT params FROM eval_cases WHERE json_extract(params, '$.profile_id') = ?")
    .all(profileId, profileId) as { params: string | null }[];
  for (const r of rows) {
    let items: unknown;
    try {
      items = r.params ? (JSON.parse(r.params) as { items?: unknown }).items : undefined;
    } catch {
      continue;
    }
    if (!Array.isArray(items)) continue;
    for (const it of items as Record<string, unknown>[]) {
      if (!itemIds.includes(String(it?.item_id))) continue;
      for (const k of fields) if (typeof it[k] === 'string' && it[k]) out.add(it[k] as string);
    }
  }
  return [...out];
}

/** Every string inside a JSON value with quotes of `texts` removed (ids are single words: never matched). */
function deepWithoutQuoted(v: unknown, texts: string[]): unknown {
  if (typeof v === 'string') return withoutQuoted(v, texts);
  if (Array.isArray(v)) return v.map((x) => deepWithoutQuoted(x, texts));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepWithoutQuoted(x, texts)]));
  return v;
}

/**
 * Deleted voice material's words leave everything of the profile that may quote them (QC348-1, QC349-1/2/3): every guide
 * version (its text, rules, exemplar reasons, changelog), the other items' notes and copied exemplar reasons, and every
 * work item's params (a distillation's current guide and item material, whatever its status). A pending distillation
 * whose material changed is withdrawn (it may already be in a worker's hands, written from the words that went: its
 * result is refused); returns whether one was, so the caller queues a fresh one. Ids citing what went stay, as
 * tombstones. Inside the caller's transaction.
 */
export function forgetVoiceTexts(db: DB, profileId: string, texts: string[]): boolean {
  if (!texts.length) return false;
  const now = nowIso();
  const rulesWithout = (rules: GuideRule[]) => rules.map((r) => ({ ...r, text: withoutQuoted(r.text, texts) }));
  for (const g of db.prepare('SELECT id, guide_md, rules, exemplars, changelog_md FROM voice_guides WHERE profile_id = ?').all(profileId) as GuideRow[]) {
    const next = {
      guide_md: withoutQuoted(g.guide_md, texts),
      rules: JSON.stringify(rulesWithout(JSON.parse(g.rules) as GuideRule[])),
      exemplars: JSON.stringify((JSON.parse(g.exemplars) as { item_id: string; reason: string }[]).map((e) => ({ ...e, reason: withoutQuoted(e.reason, texts) }))),
      changelog_md: g.changelog_md === null ? null : withoutQuoted(g.changelog_md, texts),
    };
    if (next.guide_md !== g.guide_md || next.rules !== g.rules || next.exemplars !== g.exemplars || next.changelog_md !== g.changelog_md) {
      db.prepare('UPDATE voice_guides SET guide_md = ?, rules = ?, exemplars = ?, changelog_md = ? WHERE id = ?').run(next.guide_md, next.rules, next.exemplars, next.changelog_md, g.id);
    }
  }
  for (const it of db.prepare('SELECT id, note, exemplar_reason FROM voice_items WHERE profile_id = ? AND (note IS NOT NULL OR exemplar_reason IS NOT NULL)').all(profileId) as {
    id: string;
    note: string | null;
    exemplar_reason: string | null;
  }[]) {
    const note = it.note === null ? null : withoutQuoted(it.note, texts);
    const reason = it.exemplar_reason === null ? null : withoutQuoted(it.exemplar_reason, texts);
    if (note !== it.note || reason !== it.exemplar_reason) db.prepare('UPDATE voice_items SET note = ?, exemplar_reason = ?, updated_at = ? WHERE id = ?').run(note, reason, now, it.id);
  }
  let withdrew = false;
  for (const w of db.prepare("SELECT id, status, params FROM work_items WHERE json_extract(params, '$.profile_id') = ?").all(profileId) as { id: string; status: string; params: string }[]) {
    const s = JSON.stringify(deepWithoutQuoted(JSON.parse(w.params), texts));
    if (s === w.params) continue;
    if (w.status === 'pending') {
      db.prepare("UPDATE work_items SET params = ?, status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ?").run(s, now, w.id);
      withdrew = true;
    } else db.prepare('UPDATE work_items SET params = ?, updated_at = ? WHERE id = ?').run(s, now, w.id);
  }
  return withdrew;
}
/** The bots that may record (writer) or read (reader) a profile. Only bots (agent connections) are listed: the owner's apps always may. */
export function setAccess(db: DB, id: string, access: { principal_id: string; role: 'writer' | 'reader' }[], expected?: { principal_id: string; role: 'writer' | 'reader' }[]): void {
  db.transaction(() => {
    getProfile(db, id);
    // The list as the owner's form loaded it: changed since (another tab revoked or granted), nothing is saved over it.
    if (expected) {
      const key = (l: { principal_id: string; role: string }[]) => JSON.stringify(l.map((a) => `${a.principal_id}:${a.role}`).sort());
      const now = db.prepare('SELECT principal_id, role FROM voice_access WHERE profile_id = ?').all(id) as { principal_id: string; role: string }[];
      if (key(now) !== key(expected)) throw new VoiceError("This profile's access changed since you opened it; reload and make your change again.", 'conflict');
    }
    for (const a of access) {
      const p = db.prepare("SELECT kind, removed_at FROM principals WHERE id = ?").get(a.principal_id) as { kind: string; removed_at: string | null } | undefined;
      // The id isn't echoed: anything can be sent as one, a pasted credential included.
      if (!p || p.removed_at) throw new VoiceError('One of those connections no longer exists; reload and try again.', 'not_found');
      if (p.kind !== 'agent') throw new VoiceError("Only bots are listed: the owner's own apps may always record and read voice profiles.");
    }
    db.prepare('DELETE FROM voice_access WHERE profile_id = ?').run(id);
    const ins = db.prepare('INSERT INTO voice_access (profile_id, principal_id, role) VALUES (?, ?, ?)');
    for (const a of access) ins.run(id, a.principal_id, a.role);
  })();
}

/**
 * Whether a connection, as it is now, may read (or record to) a profile: never one disabled or removed, or one the owner
 * limited (nor a dot named through one: a person's own writing is bounded by no record its limits could be checked
 * against, as the voice-distill work isn't handed to it); the owner's other apps always; a bot when listed (a writer may
 * read).
 */
function allowed(db: DB, principal: Principal, profileId: string, need: 'read' | 'write'): boolean {
  const who = currentPrincipal(db, principal);
  const barred = (p: Principal): boolean => p.status !== 'active' || !!p.removed_at || !!p.read_limits || (!!p.ceiling && barred(p.ceiling));
  if (barred(who)) return false;
  // A bot when listed, and a sub-bot only when its primary bot is listed too (it acts within its primary's limits).
  const listed = (p: Principal): boolean => {
    if (p.kind !== 'agent') return true;
    const role = (db.prepare('SELECT role FROM voice_access WHERE profile_id = ? AND principal_id = ?').get(profileId, p.id) as { role: string } | undefined)?.role;
    return (role === 'writer' || (need === 'read' && role === 'reader')) && (!p.ceiling || listed(p.ceiling));
  };
  return listed(who);
}

/** The profiles a connection may read (or record to). */
export function profilesFor(db: DB, principal: Principal, need: 'read' | 'write'): VoiceProfile[] {
  const rows = db.prepare('SELECT * FROM voice_profiles ORDER BY name').all() as ProfileRow[];
  return rows.map(toProfile).filter((p) => allowed(db, principal, p.id, need));
}

/** The profile a tool call names (by name, case-insensitive), or the only one the connection may use. */
export function resolveProfile(db: DB, principal: Principal, name: string | undefined, need: 'read' | 'write'): VoiceProfile {
  const mine = profilesFor(db, principal, need);
  if (name?.trim()) {
    const p = mine.find((x) => foldCase(x.name) === foldCase(name.trim()));
    const shown = findSecrets(name).length ? 'that name' : `named "${name.trim().slice(0, 60)}"`;
    if (!p) throw new VoiceError(`No voice profile ${shown} this connection may ${need === 'write' ? 'record to' : 'read'}.${mine.length ? ` Yours: ${mine.map((x) => x.name).join(', ')}.` : ''}`, 'not_found');
    return p;
  }
  if (mine.length === 1) return mine[0]!;
  if (!mine.length) throw new VoiceError(`This connection may not ${need === 'write' ? 'record to' : 'read'} any voice profile. The owner grants it in TensorBank (Voice).`, 'forbidden');
  throw new VoiceError(`Name the profile: ${mine.map((x) => x.name).join(', ')}.`);
}

// ---------------------------------------------------------------------------------------------------------------
// Recording drafts and posted texts

export interface DraftInput {
  draft_key: string;
  channel: string;
  pillar?: string;
  text: string;
  reply_target?: string;
}

export interface PostedInput {
  external_id?: string;
  posted_url?: string;
  posted_at?: string;
  channel: string;
  pillar?: string;
  text: string;
  reply_target?: string;
  draft_key?: string;
  note?: string;
  learn?: boolean;
}

export interface ItemOutcome {
  ref: string;
  status: 'recorded' | 'duplicate' | 'error';
  item_id?: string;
  kind?: VoiceItemRow['kind'];
  matched_draft_key?: string | null;
  match_method?: string | null;
  match_confidence?: number | null;
  edit_class?: string | null;
  char_edit_ratio?: number | null;
  ambiguous?: boolean;
  error?: string;
}

/** How an outcome names an item: by its key when that is safe to echo (a short one with no credential in it), else by position. */
function refOf(key: unknown, fallback: string): string {
  return typeof key === 'string' && key.length <= VOICE_LIMITS.keyMax && !/[\x00-\x1f]/.test(key) && !findSecrets(key).length ? key : fallback;
}

/** Every string a caller supplied for an item, screened for credentials before any is checked, stored or echoed. */
function refuseSuppliedSecrets(fields: unknown[], what: string): void {
  refuseSecrets(fields.map((v) => (typeof v === 'string' ? v : '')), what);
}

function checkKey(v: string | undefined, what: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (!s || s.length > VOICE_LIMITS.keyMax || /[\x00-\x1f]/.test(s)) throw new VoiceError(`${what} must be 1-${VOICE_LIMITS.keyMax} characters.`);
  return s;
}

function checkUrl(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  if (s.length > VOICE_LIMITS.urlMax || !/^https?:\/\/\S+$/i.test(s)) throw new VoiceError('posted_url must be an http(s) address.');
  // A user name or password in the address (https://user:pass@host/…) is never kept.
  if (/^https?:\/\/[^/?#]*@/i.test(s)) throw new VoiceError('posted_url must not hold a user name or password.');
  return s;
}

function checkTime(v: string | undefined): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new VoiceError('posted_at must be an ISO date and time.');
  return new Date(t).toISOString();
}

function checkChannel(p: VoiceProfile, c: string): string {
  const ch = cleanChannel(c);
  if (p.channels.length && !p.channels.includes(ch)) throw new VoiceError(`"${ch}" isn't one of ${p.name}'s channels (${p.channels.join(', ')}).`);
  return ch;
}

function checkText(t: unknown, what: string): string {
  if (typeof t !== 'string' || !t.trim()) throw new VoiceError(`${what} is required.`);
  if (t.length > VOICE_LIMITS.textMax) throw new VoiceError(`${what} must be at most ${VOICE_LIMITS.textMax} characters.`);
  return t;
}

/** The connection a call came in on: a named dot's or sub-bot's (its ceiling, all the way up), or the caller's own. */
function connectionOf(p: Principal): Principal {
  return p.ceiling ? connectionOf(p.ceiling) : p;
}

function writable(db: DB, principal: Principal, p: VoiceProfile, count: number): void {
  if (!allowed(db, principal, p.id, 'write')) throw new VoiceError(`This connection may not record to ${p.name}'s voice.`, 'forbidden');
  if (p.paused) throw new VoiceError(`${p.name}'s voice learning is paused; nothing is recorded until the owner resumes it.`, 'paused');
  const since = new Date(Date.now() - 3600_000).toISOString();
  // Per connection: whoever it names (a dot, a sub-bot) shares its allowance (items recorded before via was kept count
  // for whoever made them).
  const n = (db.prepare('SELECT COUNT(*) AS n FROM voice_items WHERE COALESCE(via, created_by) = ? AND created_at > ?').get(connectionOf(principal).id, since) as { n: number }).n;
  if (n + count > VOICE_LIMITS.perHourItems) throw new VoiceError(`At most ${VOICE_LIMITS.perHourItems} voice items an hour per connection; try again later.`, 'rate_limited');
}

/** Open drafts older than the profile's window are marked expired (not used). */
function expireDrafts(db: DB, p: VoiceProfile): void {
  const before = new Date(Date.now() - p.settings.window_days * 86400_000).toISOString();
  db.prepare("UPDATE voice_items SET status = 'expired', updated_at = ? WHERE profile_id = ? AND kind = 'draft' AND status = 'open' AND created_at < ?").run(nowIso(), p.id, before);
}

/** A batch of drafts a bot wrote (one call per drafting run). A draft_key already recorded with the same text is a duplicate. */
export function recordDrafts(db: DB, principal: Principal, profile: VoiceProfile, input: { batch_key?: string; guide_version_used?: number; drafts: DraftInput[] }): ItemOutcome[] {
  if (!Array.isArray(input.drafts) || !input.drafts.length || input.drafts.length > VOICE_LIMITS.batchDrafts) throw new VoiceError(`Give 1-${VOICE_LIMITS.batchDrafts} drafts.`);
  refuseSuppliedSecrets([input.batch_key], 'batch_key');
  const batch = checkKey(input.batch_key, 'batch_key');
  const guideVersion = input.guide_version_used !== undefined && Number.isInteger(input.guide_version_used) ? input.guide_version_used : null;
  return db
    .transaction(() => {
      const p = getProfile(db, profile.id);
      writable(db, principal, p, input.drafts.length);
      const now = nowIso();
      return input.drafts.map((d, i): ItemOutcome => {
        const ref = refOf(d?.draft_key, `drafts[${i}]`);
        try {
          refuseSuppliedSecrets([d.draft_key, d.channel, d.pillar, d.text, d.reply_target], 'draft');
          const key = checkKey(d.draft_key, 'draft_key');
          if (!key) throw new VoiceError('draft_key is required.');
          const channel = checkChannel(p, d.channel);
          const pillar = d.pillar ? cleanChannel(d.pillar, 'pillar') : null;
          const text = checkText(d.text, 'text');
          const target = checkKey(d.reply_target, 'reply_target');
          // And as compared with what is posted (postedText: links and leading mentions dropped, shown in the diff).
          refuseSecrets([text, postedText(text)], 'draft');
          const old = db.prepare("SELECT id, draft_text FROM voice_items WHERE profile_id = ? AND kind = 'draft' AND draft_key = ?").get(p.id, key) as { id: string; draft_text: string } | undefined;
          if (old) {
            if (old.draft_text === text) return { ref, status: 'duplicate', item_id: old.id, kind: 'draft' };
            throw new VoiceError(`draft_key ${key} was already recorded with other text; give each draft its own key.`, 'conflict');
          }
          const id = newId('vi');
          db.prepare(
            `INSERT INTO voice_items (id, profile_id, kind, status, channel, pillar, draft_key, batch_key, draft_text, reply_target, guide_version_used, created_by, via, created_at, updated_at)
             VALUES (?, ?, 'draft', 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(id, p.id, channel, pillar, key, batch, text, target, guideVersion, principal.id, connectionOf(principal).id, now, now);
          return { ref, status: 'recorded', item_id: id, kind: 'draft' };
        } catch (err) {
          if (err instanceof VoiceError) return { ref, status: 'error', error: err.message };
          throw err;
        }
      });
    })
    .immediate();
}

interface Candidate {
  row: VoiceItemRow;
  sim: number;
}

/**
 * The best open draft for a post: a cheap shared-words pass (over the start of each) picks the closest few, which are
 * then compared in full while the call's budget lasts (past it, by shared words alone): one call is bounded however long
 * and many its texts.
 */
function bestDraft(rows: VoiceItemRow[], text: string, budget: { cells: number }): Candidate | null {
  const head = (t: string) => t.slice(0, VOICE_LIMITS.prefilterChars);
  const pre = rows
    .map((row) => ({ row, j: jaccard(head(row.draft_text ?? ''), head(text)) }))
    .sort((a, b) => b.j - a.j)
    .slice(0, VOICE_LIMITS.candidatesFull);
  let best: Candidate | null = null;
  for (const c of pre) {
    const cost = compareCost(c.row.draft_text ?? '', text);
    const full = cost <= budget.cells;
    if (full) budget.cells -= cost;
    const sim = full ? similarity(c.row.draft_text ?? '', text) : jaccard(c.row.draft_text ?? '', text);
    if (!best || sim > best.sim) best = { row: c.row, sim };
  }
  return best;
}

/** A draft and its posted text compared: the edit metrics stored with a pair. */
export function pairMetrics(draft: string, final: string): { char_edit_ratio: number; token_edit_ratio: number; length_delta: number; edit_class: string } {
  const a = ownText(draft);
  const b = ownText(final);
  // Classified on the exact ratio; stored to three places, but never as 0 when something changed (one word in a
  // long post).
  const exact = charEditRatio(a, b);
  const ratio = exact > 0 ? Math.max(0.001, Math.round(exact * 1000) / 1000) : 0;
  const cls = editClass(exact);
  return { char_edit_ratio: ratio, token_edit_ratio: Math.round(tokenEditRatio(a, b) * 1000) / 1000, length_delta: b.length - a.length, edit_class: cls };
}

/**
 * Posted texts a bot read back (what the person actually published), each matched to an open draft in order: by its
 * draft_key (handed back: exact); by the post it replies to plus similarity (reply_match); by similarity alone among
 * the channel's open drafts of the last window_days (match). A near miss (ambiguous) is kept as an original the owner
 * is asked about; anything else is an original. Also: drafts turned down (rejected) and posts since deleted (learn off).
 */
export function recordPosted(
  db: DB,
  principal: Principal,
  profile: VoiceProfile,
  input: { items?: PostedInput[]; rejected?: { draft_key: string; note?: string }[]; deleted?: (string | { channel?: string; external_id: string })[] },
): { items: ItemOutcome[]; rejected: ItemOutcome[]; deleted: number } {
  const items = input.items ?? [];
  const rejected = input.rejected ?? [];
  const deleted = input.deleted ?? [];
  if (items.length + rejected.length > VOICE_LIMITS.batchPosted || deleted.length > VOICE_LIMITS.batchPosted) throw new VoiceError(`At most ${VOICE_LIMITS.batchPosted} items a call.`);
  if (!items.length && !rejected.length && !deleted.length) throw new VoiceError('Give items, rejected or deleted.');
  return db
    .transaction(() => {
      const p = getProfile(db, profile.id);
      writable(db, principal, p, items.length + rejected.length);
      expireDrafts(db, p);
      const now = nowIso();
      const budget = { cells: VOICE_LIMITS.matchCells };
      const openDraft = db.prepare("SELECT * FROM voice_items WHERE profile_id = ? AND kind = 'draft' AND draft_key = ?");
      const useDraft = db.prepare("UPDATE voice_items SET status = 'used', updated_at = ? WHERE id = ?");
      const insert = db.prepare(
        `INSERT INTO voice_items (id, profile_id, kind, status, channel, pillar, draft_key, draft_text, final_text, reply_target, external_id, posted_url, posted_at,
           draft_item_id, match_method, match_confidence, nearest_item_id, nearest_similarity, edit_class, char_edit_ratio, token_edit_ratio, length_delta, note, learn,
           guide_version_used, created_by, via, created_at, updated_at)
         VALUES (@id, @profile_id, @kind, @status, @channel, @pillar, @draft_key, @draft_text, @final_text, @reply_target, @external_id, @posted_url, @posted_at,
           @draft_item_id, @match_method, @match_confidence, @nearest_item_id, @nearest_similarity, @edit_class, @char_edit_ratio, @token_edit_ratio, @length_delta, @note, @learn,
           @guide_version_used, @created_by, @via, @created_at, @updated_at)`,
      );
      const base = {
        profile_id: p.id,
        pillar: null as string | null,
        draft_key: null as string | null,
        draft_text: null as string | null,
        final_text: null as string | null,
        reply_target: null as string | null,
        external_id: null as string | null,
        posted_url: null as string | null,
        posted_at: null as string | null,
        draft_item_id: null as string | null,
        match_method: null as string | null,
        match_confidence: null as number | null,
        nearest_item_id: null as string | null,
        nearest_similarity: null as number | null,
        edit_class: null as string | null,
        char_edit_ratio: null as number | null,
        token_edit_ratio: null as number | null,
        length_delta: null as number | null,
        note: null as string | null,
        learn: 1,
        guide_version_used: null as number | null,
        created_by: principal.id,
        via: connectionOf(principal).id,
        created_at: now,
        updated_at: now,
      };

      const itemOutcomes = items.map((it, i): ItemOutcome => {
        const ref = refOf(it?.external_id, `items[${i}]`);
        try {
          refuseSuppliedSecrets([it.external_id, it.posted_url, it.posted_at, it.channel, it.pillar, it.text, it.reply_target, it.draft_key, it.note], 'posted text');
          const channel = checkChannel(p, it.channel);
          const pillar = it.pillar ? cleanChannel(it.pillar, 'pillar') : null;
          const text = checkText(it.text, 'text');
          // Kept as written (paragraphs and line breaks are part of a voice), without the leading @mentions and the links;
          // comparisons fold whitespace themselves.
          const final = postedText(text);
          if (!ownText(final)) throw new VoiceError("text has none of the person's own words (only mentions or links).");
          const externalId = checkKey(it.external_id, 'external_id');
          const url = checkUrl(it.posted_url);
          const postedAt = checkTime(it.posted_at) ?? now;
          const target = checkKey(it.reply_target, 'reply_target');
          const key = checkKey(it.draft_key, 'draft_key');
          const note = it.note?.trim() ? it.note.trim().slice(0, VOICE_LIMITS.noteMax) : null;
          // As stored too: dropping a link or mention may join a credential that was cut by it (ghp_…https://…).
          refuseSecrets([text, final, note], 'posted text');
          if (externalId) {
            const dup = db.prepare(`SELECT id, kind FROM voice_items WHERE profile_id = ? AND ${PLATFORM_SQL} = ? AND external_id = ?`).get(p.id, platformOf(channel), externalId) as { id: string; kind: VoiceItemRow['kind'] } | undefined;
            if (dup) return { ref, status: 'duplicate', item_id: dup.id, kind: dup.kind };
          }
          const learn = it.learn === false ? 0 : 1;
          const row = { ...base, id: newId('vi'), channel, pillar, final_text: final, reply_target: target, external_id: externalId, posted_url: url, posted_at: postedAt, note, learn };
          // 1. The draft named by its key (handed back): exact.
          let match: { draft: VoiceItemRow; method: string; confidence: number } | null = null;
          if (key) {
            const d = openDraft.get(p.id, key) as VoiceItemRow | undefined;
            if (!d) throw new VoiceError(`No draft with draft_key ${key}.`, 'not_found');
            if (d.status === 'used') throw new VoiceError(`Draft ${key} was already matched to a post.`, 'conflict');
            match = { draft: d, method: 'draft-key', confidence: 1 };
          }
          const windowStart = new Date(Date.parse(postedAt) - p.settings.window_days * 86400_000).toISOString();
          let nearest: Candidate | null = null;
          // 2. A draft written for the same reply target.
          if (!match && target) {
            const rows = db
              .prepare("SELECT * FROM voice_items WHERE profile_id = ? AND kind = 'draft' AND status IN ('open', 'expired') AND reply_target = ? AND " + PLATFORM_SQL + " = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC LIMIT ?")
              .all(p.id, target, platformOf(channel), windowStart, postedAt, VOICE_LIMITS.candidatesMax) as VoiceItemRow[];
            const best = bestDraft(rows, final, budget);
            if (best && best.sim >= p.settings.reply_match) match = { draft: best.row, method: 'reply-target', confidence: Math.round(best.sim * 1000) / 1000 };
            else if (best) nearest = best;
          }
          // 3. The closest of the channel's unused drafts. (Drafts expired since, collected late: still matched when the post
          // falls in their window, which the query's times decide; only a draft already used or turned down is out.)
          if (!match) {
            const rows = db
              .prepare("SELECT * FROM voice_items WHERE profile_id = ? AND kind = 'draft' AND status IN ('open', 'expired') AND channel = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC LIMIT ?")
              .all(p.id, channel, windowStart, postedAt, VOICE_LIMITS.candidatesMax) as VoiceItemRow[];
            const best = bestDraft(rows, final, budget);
            if (best && best.sim >= p.settings.match) match = { draft: best.row, method: 'similarity', confidence: Math.round(best.sim * 1000) / 1000 };
            else if (best && (!nearest || best.sim > nearest.sim)) nearest = best;
          }
          if (match) {
            refuseItemSecrets({ draft_text: match.draft.draft_text, final_text: final, note }, 'post, its note and the draft it was matched to');
            const m = pairMetrics(match.draft.draft_text ?? '', final);
            insert.run({
              ...row,
              kind: 'pair',
              status: 'active',
              pillar: pillar ?? match.draft.pillar,
              draft_key: match.draft.draft_key,
              draft_text: match.draft.draft_text,
              reply_target: target ?? match.draft.reply_target,
              draft_item_id: match.draft.id,
              match_method: match.method,
              match_confidence: match.confidence,
              guide_version_used: match.draft.guide_version_used,
              ...m,
            });
            useDraft.run(now, match.draft.id);
            return { ref, status: 'recorded', item_id: row.id, kind: 'pair', matched_draft_key: match.draft.draft_key, match_method: match.method, match_confidence: match.confidence, edit_class: m.edit_class, char_edit_ratio: m.char_edit_ratio };
          }
          const ambiguous = !!nearest && nearest.sim >= p.settings.ambiguous;
          refuseItemSecrets({ final_text: final, note }, 'post and its note');
          insert.run({
            ...row,
            kind: 'original',
            status: ambiguous ? 'ambiguous' : 'active',
            nearest_item_id: nearest?.row.id ?? null,
            nearest_similarity: nearest ? Math.round(nearest.sim * 1000) / 1000 : null,
          });
          return { ref, status: 'recorded', item_id: row.id, kind: 'original', ambiguous, matched_draft_key: null };
        } catch (err) {
          if (err instanceof VoiceError) return { ref, status: 'error', error: err.message };
          throw err;
        }
      });

      const rejectedOutcomes = rejected.map((r, i): ItemOutcome => {
        const ref = refOf(r?.draft_key, `rejected[${i}]`);
        try {
          refuseSuppliedSecrets([r.draft_key, r.note], 'rejection');
          const key = checkKey(r.draft_key, 'draft_key');
          if (!key) throw new VoiceError('draft_key is required.');
          const d = openDraft.get(p.id, key) as VoiceItemRow | undefined;
          if (!d) throw new VoiceError(`No draft with draft_key ${key}.`, 'not_found');
          if (d.status === 'used') return { ref, status: 'duplicate', item_id: d.id, kind: 'draft' };
          const note = r.note?.trim() ? r.note.trim().slice(0, VOICE_LIMITS.noteMax) : null;
          refuseSecrets([note], 'note');
          refuseItemSecrets({ draft_text: d.draft_text, note }, 'draft and the note turning it down');
          const id = newId('vi');
          insert.run({
            ...base,
            id,
            kind: 'rejection',
            status: 'active',
            channel: d.channel,
            pillar: d.pillar,
            draft_key: key,
            draft_text: d.draft_text,
            reply_target: d.reply_target,
            draft_item_id: d.id,
            edit_class: 'rejected',
            note,
            guide_version_used: d.guide_version_used,
          });
          useDraft.run(now, d.id);
          return { ref, status: 'recorded', item_id: id, kind: 'rejection' };
        } catch (err) {
          if (err instanceof VoiceError) return { ref, status: 'error', error: err.message };
          throw err;
        }
      });

      // A deleted post by its platform's id: with its channel ({ channel, external_id }) it is that platform's; an id alone
      // counts only when one platform has it (an id two platforms share is left as it is).
      let gone = 0;
      const forget = db.prepare(`UPDATE voice_items SET learn = 0, exemplar = 0, updated_at = ? WHERE profile_id = ? AND ${PLATFORM_SQL} = ? AND external_id = ?`);
      for (const d of deleted) {
        // Normalized as recording normalizes them (a channel no longer configured still names its platform).
        const raw = typeof d === 'string' ? d : d?.external_id;
        const ext = typeof raw === 'string' ? raw.trim() : '';
        if (!ext || ext.length > VOICE_LIMITS.keyMax) continue;
        let platform: string | undefined;
        if (typeof d === 'object' && typeof d.channel === 'string' && d.channel.trim()) platform = platformOf(d.channel.trim().toLowerCase());
        else {
          const found = db.prepare(`SELECT DISTINCT ${PLATFORM_SQL} AS p FROM voice_items WHERE profile_id = ? AND external_id = ?`).all(p.id, ext) as { p: string }[];
          if (found.length === 1) platform = found[0]!.p;
        }
        if (platform !== undefined) gone += forget.run(now, p.id, platform, ext).changes;
      }
      return { items: itemOutcomes, rejected: rejectedOutcomes, deleted: gone };
    })
    .immediate();
}

// ---------------------------------------------------------------------------------------------------------------
// The owner's review

export function getItem(db: DB, id: string): VoiceItemRow {
  const r = db.prepare('SELECT * FROM voice_items WHERE id = ?').get(id) as VoiceItemRow | undefined;
  if (!r) throw new VoiceError('No such voice item.', 'not_found');
  return r;
}

/** An item as the GUI shows it: with the word diff for a pair. */
export function itemView(r: VoiceItemRow): VoiceItemRow & { diff: DiffPart[] | null } {
  return { ...r, diff: r.kind === 'pair' && r.draft_text && r.final_text ? wordDiff(postedText(r.draft_text), r.final_text) : null };
}

/**
 * A page of a profile's items, newest first, and the cursor for the next (null at the end). The cursor is the last
 * item's time and id: items recorded in one call share a time, and none of them is skipped or shown twice.
 */
export function listItems(db: DB, profileId: string, opts: { kind?: string; status?: string; limit?: number; before?: string } = {}): { items: VoiceItemRow[]; next: string | null } {
  const where = ['profile_id = ?'];
  const args: unknown[] = [profileId];
  if (opts.kind) (where.push('kind = ?'), args.push(opts.kind));
  if (opts.status) (where.push('status = ?'), args.push(opts.status));
  if (opts.before) {
    const [at, id] = opts.before.split('|');
    if (!at || !id) throw new VoiceError('before must be a cursor from an earlier page.');
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    args.push(at, at, id);
  }
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const rows = db.prepare(`SELECT * FROM voice_items WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args, limit + 1) as VoiceItemRow[];
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, next: rows.length > limit && last ? `${last.created_at}|${last.id}` : null };
}

/**
 * An ambiguous original settled by the owner: it was the draft named (made a pair with it, if that draft is still open
 * or is the one it was closest to), or it wasn't a team draft (stays an original).
 */
export function resolveAmbiguous(db: DB, itemId: string, draftItemId: string | null): VoiceItemRow {
  return db
    .transaction(() => {
      const it = getItem(db, itemId);
      if (it.kind !== 'original' || it.status !== 'ambiguous') throw new VoiceError('This item is not waiting for a decision.', 'conflict');
      const now = nowIso();
      if (!draftItemId) {
        db.prepare("UPDATE voice_items SET status = 'active', updated_at = ? WHERE id = ?").run(now, it.id);
        return getItem(db, it.id);
      }
      const d = getItem(db, draftItemId);
      if (d.kind !== 'draft' || d.profile_id !== it.profile_id) throw new VoiceError('That is not a draft of this profile.');
      if (d.status === 'used') throw new VoiceError('That draft was already matched to another post.', 'conflict');
      refuseItemSecrets({ draft_text: d.draft_text, final_text: it.final_text, note: it.note, exemplar_reason: it.exemplar_reason }, 'post and that draft');
      const m = pairMetrics(d.draft_text ?? '', it.final_text ?? '');
      db.prepare(
        `UPDATE voice_items SET kind = 'pair', status = 'active', draft_item_id = ?, draft_key = ?, draft_text = ?, match_method = 'owner', match_confidence = 1,
           edit_class = ?, char_edit_ratio = ?, token_edit_ratio = ?, length_delta = ?, pillar = COALESCE(pillar, ?), guide_version_used = ?, updated_at = ? WHERE id = ?`,
      ).run(d.id, d.draft_key, d.draft_text, m.edit_class, m.char_edit_ratio, m.token_edit_ratio, m.length_delta, d.pillar, d.guide_version_used, now, it.id);
      db.prepare("UPDATE voice_items SET status = 'used', updated_at = ? WHERE id = ?").run(now, d.id);
      return getItem(db, it.id);
    })
    .immediate();
}

/** The owner's marks on an item: learn from it or not, the person's stated reason, a claims flag, exemplar or not. */
export function updateItem(db: DB, id: string, patch: { learn?: boolean; note?: string | null; claims_flag?: boolean; exemplar?: boolean; exemplar_reason?: string | null }): VoiceItemRow {
  const it = getItem(db, id);
  const note = patch.note !== undefined ? patch.note?.trim().slice(0, VOICE_LIMITS.noteMax) || null : it.note;
  const reason = patch.exemplar_reason !== undefined ? patch.exemplar_reason?.trim().slice(0, VOICE_LIMITS.reasonMax) || null : it.exemplar_reason;
  refuseSecrets([note, reason], 'note');
  // The item as it will be stored, returned and handed to a distillation: the note and reason with the post and draft
  // it keeps, each field with each other (a name in the post and its value in the note is a credential: QC335-2).
  if (note !== it.note || reason !== it.exemplar_reason) refuseItemSecrets({ draft_text: it.draft_text, final_text: it.final_text, note, exemplar_reason: reason }, 'post and its note');
  const learn = patch.learn !== undefined ? (patch.learn ? 1 : 0) : it.learn;
  const claims = patch.claims_flag !== undefined ? (patch.claims_flag ? 1 : 0) : it.claims_flag;
  let exemplar = patch.exemplar !== undefined ? (patch.exemplar ? 1 : 0) : it.exemplar;
  // An exemplar is the person's own posted words, learnable and free of claims trouble.
  if (exemplar && (!(it.kind === 'original' || it.kind === 'pair') || !learn || claims)) {
    if (patch.exemplar) throw new VoiceError('Only a posted text that is learned from and not claims-flagged can be an exemplar.');
    exemplar = 0;
  }
  // What a distillation learns from it changed (the stated reason corrected, or learnable again): to be learned afresh,
  // even if a confirmed guide already took the earlier version.
  const relearn = note !== it.note || (learn && !it.learn) || (!claims && it.claims_flag);
  db.transaction(() => {
    db.prepare('UPDATE voice_items SET learn = ?, note = ?, claims_flag = ?, exemplar = ?, exemplar_reason = ?, distilled_in = CASE WHEN ? THEN NULL ELSE distilled_in END, updated_at = ? WHERE id = ?').run(
      learn,
      note,
      claims,
      exemplar,
      reason,
      relearn ? 1 : 0,
      nowIso(),
      id,
    );
    // Not to learn from, or flagged: a queued distillation holding it is given the material as it is now.
    refreshDistills(db, it.profile_id);
  })();
  return getItem(db, id);
}

export function deleteItem(db: DB, id: string): void {
  db.transaction(() => {
    const it = getItem(db, id);
    // A draft's text is copied into what came of it: a rejection is that draft turned down (it goes too); a pair keeps
    // the person's post as an original, without the draft or anything measured against it (learned afresh).
    const dependents = it.kind === 'draft' ? (db.prepare("SELECT id, kind FROM voice_items WHERE draft_item_id = ? AND kind IN ('pair', 'rejection')").all(id) as { id: string; kind: string }[]) : [];
    // The words that go with it (its texts and note, a pair's draft, a rejection's texts and note), as guides, other
    // items' notes and copies may quote them (QC348-1, QC349-2). A pair keeping the person's post keeps that post and its
    // own note.
    const goneTexts = (
      db.prepare(`SELECT kind, draft_text, final_text, note FROM voice_items WHERE id = ? OR (draft_item_id = ? AND kind IN ('pair', 'rejection'))`).all(id, id) as (Pick<
        VoiceItemRow,
        'draft_text' | 'final_text' | 'note'
      > & { kind: string })[]
    ).flatMap((r) => (r.kind === 'pair' && it.kind === 'draft' ? voiceItemTexts({ draft_text: r.draft_text, final_text: null, note: null }) : voiceItemTexts(r)));
    const now = nowIso();
    for (const d of dependents) {
      if (d.kind === 'rejection') db.prepare('DELETE FROM voice_items WHERE id = ?').run(d.id);
      else {
        db.prepare(
          `UPDATE voice_items SET kind = 'original', status = 'active', draft_item_id = NULL, draft_key = NULL, draft_text = NULL, match_method = NULL, match_confidence = NULL,
             edit_class = NULL, char_edit_ratio = NULL, token_edit_ratio = NULL, length_delta = NULL, distilled_in = NULL, updated_at = ? WHERE id = ?`,
        ).run(now, d.id);
      }
    }
    db.prepare('DELETE FROM voice_items WHERE id = ?').run(id);
    const gone = [id, ...dependents.map((d) => d.id)];
    // And what distillations were given of them before (an earlier note or text a guide may quote): all of the item and
    // its rejections, only the draft of a pair that stays (its post is kept) (QC350-1). Read before scrubCopies below.
    goneTexts.push(
      ...copiedItemTexts(db, it.profile_id, [id, ...dependents.filter((d) => d.kind === 'rejection').map((d) => d.id)]),
      ...copiedItemTexts(db, it.profile_id, dependents.filter((d) => d.kind === 'pair').map((d) => d.id), ['draft']),
    );
    // A queued distillation holding any of them is withdrawn first (its copy scrubbed), then work done and evaluation
    // cases keep nothing of them, nor do guides or anything else quoting their words (a distillation given a guide that
    // quoted them is withdrawn too), and only then is a distillation queued afresh from the items as they are now (so
    // the scrubbing can't touch the new one).
    const held = withdrawDistillsHolding(db, it.profile_id, gone) > 0;
    for (const g of gone) scrubCopies(db, it.profile_id, g);
    const withdrawn = forgetVoiceTexts(db, it.profile_id, goneTexts) || held;
    refreshDistills(db, it.profile_id);
    if (withdrawn && db.prepare('SELECT 1 FROM voice_profiles WHERE id = ? AND paused = 0').get(it.profile_id)) queueDistill(db, it.profile_id);
  })();
}

// ---------------------------------------------------------------------------------------------------------------
// Metrics

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round(((s[m - 1]! + s[m]!) / 2) * 1000) / 1000;
}

/** The Monday (UTC) of an ISO time's week. */
function weekOf(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export interface VoiceMetrics {
  channel: string | null;
  pairs: number;
  originals: number;
  rejections: number;
  expired: number;
  ambiguous: number;
  open_drafts: number;
  median_edit_ratio: number | null;
  light_or_unchanged_share: number | null;
  rewrite_rate: number | null;
  rejection_rate: number | null;
  original_share: number | null;
}

/** An item as the metrics read it: no texts. */
type MetricRow = Pick<VoiceItemRow, 'kind' | 'status' | 'learn' | 'channel' | 'edit_class' | 'char_edit_ratio' | 'posted_at' | 'created_at'>;

function metricsOf(rows: MetricRow[], channel: string | null): VoiceMetrics {
  const pairs = rows.filter((r) => r.kind === 'pair' && r.learn === 1);
  const originals = rows.filter((r) => r.kind === 'original' && r.learn === 1 && r.status === 'active');
  const rejections = rows.filter((r) => r.kind === 'rejection');
  const expired = rows.filter((r) => r.kind === 'draft' && r.status === 'expired');
  const ratios = pairs.map((r) => r.char_edit_ratio ?? 0);
  const share = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 1000 : null);
  const unused = rejections.length + expired.length;
  return {
    channel,
    pairs: pairs.length,
    originals: originals.length,
    rejections: rejections.length,
    expired: expired.length,
    ambiguous: rows.filter((r) => r.status === 'ambiguous').length,
    open_drafts: rows.filter((r) => r.kind === 'draft' && r.status === 'open').length,
    median_edit_ratio: median(ratios),
    light_or_unchanged_share: share(pairs.filter((r) => r.edit_class === 'unchanged' || r.edit_class === 'light').length, pairs.length),
    rewrite_rate: share(pairs.filter((r) => r.edit_class === 'rewrite').length, pairs.length),
    rejection_rate: share(unused, pairs.length + unused),
    original_share: share(originals.length, originals.length + pairs.length),
  };
}

/**
 * A profile's metrics over the last `weeks` weeks: overall, per channel, and the weekly series (median edit ratio). Only the
 * columns metrics need are read (never the texts); overallOnly skips the per-channel and weekly breakdowns.
 */
export function voiceMetrics(
  db: DB,
  profileId: string,
  weeks = 8,
  opts: { overallOnly?: boolean } = {},
): { overall: VoiceMetrics; by_channel: VoiceMetrics[]; weekly: { week: string; pairs: number; median_edit_ratio: number | null; originals: number; rejections: number }[] } {
  const p = getProfile(db, profileId);
  expireDrafts(db, p);
  const since = new Date(Date.now() - weeks * 7 * 86400_000).toISOString();
  const rows = db
    .prepare('SELECT kind, status, learn, channel, edit_class, char_edit_ratio, posted_at, created_at FROM voice_items WHERE profile_id = ? AND created_at >= ?')
    .all(p.id, since) as MetricRow[];
  if (opts.overallOnly) return { overall: metricsOf(rows, null), by_channel: [], weekly: [] };
  const channels = [...new Set(rows.map((r) => r.channel))].sort();
  const byWeek = new Map<string, MetricRow[]>();
  for (const r of rows) {
    if (r.kind === 'draft') continue;
    const w = weekOf(r.posted_at ?? r.created_at);
    const bucket = byWeek.get(w);
    if (bucket) bucket.push(r);
    else byWeek.set(w, [r]);
  }
  const weekly = [...byWeek.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, rs]) => {
      const m = metricsOf(rs, null);
      return { week, pairs: m.pairs, median_edit_ratio: m.median_edit_ratio, originals: m.originals, rejections: m.rejections };
    });
  return { overall: metricsOf(rows, null), by_channel: channels.map((c) => metricsOf(rows.filter((r) => r.channel === c), c)), weekly };
}

// ---------------------------------------------------------------------------------------------------------------
// Guides

export interface GuideRule {
  id: string;
  text: string;
  kind: 'do' | 'avoid';
  status: 'confirmed' | 'tentative';
  channel?: string | null;
  evidence: string[];
}

export interface GuideRow {
  id: string;
  profile_id: string;
  version: number;
  status: 'proposed' | 'confirmed' | 'rejected' | 'superseded';
  guide_md: string;
  rules: string;
  exemplars: string;
  changelog_md: string | null;
  items_considered: string;
  work_id: string | null;
  model: string | null;
  created_by: string | null;
  created_at: string;
  decided_at: string | null;
}

export function guideView(g: GuideRow) {
  return {
    ...g,
    rules: JSON.parse(g.rules) as GuideRule[],
    exemplars: JSON.parse(g.exemplars) as { item_id: string; reason: string }[],
    items_considered: (JSON.parse(g.items_considered) as string[]).length,
  };
}

/** The guide drafters use: the newest confirmed one. */
export function currentGuide(db: DB, profileId: string): GuideRow | undefined {
  return db.prepare("SELECT * FROM voice_guides WHERE profile_id = ? AND status = 'confirmed' ORDER BY version DESC LIMIT 1").get(profileId) as GuideRow | undefined;
}

export function listGuides(db: DB, profileId: string): GuideRow[] {
  return db.prepare('SELECT * FROM voice_guides WHERE profile_id = ? ORDER BY version DESC LIMIT 50').all(profileId) as GuideRow[];
}

export function getGuide(db: DB, id: string): GuideRow {
  const g = db.prepare('SELECT * FROM voice_guides WHERE id = ?').get(id) as GuideRow | undefined;
  if (!g) throw new VoiceError('No such guide.', 'not_found');
  return g;
}

/**
 * A guide and its rules together within guideTotalMax: every later distillation carries them before any new item, so a
 * larger one would leave no room to learn anything more.
 */
function checkGuideSize(guideMd: string, rules: GuideRule[]): void {
  // Measured as a distillation carries it (JSON, escapes included), the same way distillParams budgets it.
  const size = JSON.stringify(guideMd).length + JSON.stringify(rules).length;
  if (size > VOICE_LIMITS.guideTotalMax) {
    throw new VoiceError(`The guide and its rules come to ${size.toLocaleString('en-US')} characters; at most ${VOICE_LIMITS.guideTotalMax.toLocaleString('en-US')} leave room for the next distillation to learn. Shorten it or cite less evidence per rule.`);
  }
}

/** Rules as given (by the owner's edit or the AI task), checked; ids R01… given to those without. */
function cleanRules(input: unknown, evidenceIds: Set<string> | null): GuideRule[] {
  if (!Array.isArray(input)) throw new VoiceError('rules must be a list.');
  if (input.length > VOICE_LIMITS.rulesMax) throw new VoiceError(`At most ${VOICE_LIMITS.rulesMax} rules.`);
  const used = new Set<string>();
  const out: GuideRule[] = [];
  for (const [i, r] of input.entries()) {
    const x = r as Record<string, unknown>;
    // Every string a rule holds, before it is checked, normalized or stored (its channel and id too).
    refuseSuppliedSecrets([x?.text, x?.channel, x?.id, x?.kind, x?.status], `rules[${i}]`);
    const text = typeof x?.text === 'string' ? x.text.trim() : '';
    if (!text || text.length > VOICE_LIMITS.ruleMax) throw new VoiceError(`rules[${i}].text must be 1-${VOICE_LIMITS.ruleMax} characters.`);
    const kind = x.kind === 'avoid' ? 'avoid' : 'do';
    const status = x.status === 'confirmed' ? 'confirmed' : 'tentative';
    const channel = x.channel ? cleanChannel(x.channel, `rules[${i}].channel`) : null;
    const evidence = Array.isArray(x.evidence) ? [...new Set(x.evidence.filter((e): e is string => typeof e === 'string'))] : [];
    if (evidence.length > 50) throw new VoiceError(`rules[${i}] cites more than 50 items.`);
    if (evidenceIds) evidence.forEach((e, j) => {
      if (!evidenceIds.has(e)) throw new VoiceError(`rules[${i}].evidence[${j}] isn't one of the items given.`);
    });
    let id = typeof x.id === 'string' && /^[A-Z]{1,3}\d{1,3}$/.test(x.id) ? x.id : '';
    if (!id || used.has(id)) for (let n = 1; !id || used.has(id); n++) id = `R${String(n).padStart(2, '0')}`;
    used.add(id);
    out.push({ id, text, kind, status, channel, evidence });
  }
  return out;
}

/** An item as a distillation is given it: what it is, its texts (cut to distillTextMax) and the person's stated reason. */
function itemMaterial(r: VoiceItemRow) {
  const trunc = (t: string | null) => (t ? (t.length > VOICE_LIMITS.distillTextMax ? `${t.slice(0, VOICE_LIMITS.distillTextMax)}…` : t) : null);
  return {
    item_id: r.id,
    kind: r.kind,
    channel: r.channel,
    pillar: r.pillar,
    exemplar: r.exemplar === 1,
    edit_class: r.edit_class,
    char_edit_ratio: r.char_edit_ratio,
    draft: r.kind === 'original' ? null : trunc(r.draft_text),
    final: trunc(r.final_text),
    stated_reason: r.note,
    posted_at: r.posted_at,
  };
}

/**
 * Material for a distillation: the profile, its current guide, and the learnable items no confirmed guide has learned yet
 * (distilled_in), newest first, whenever they arrived or became learnable: what doesn't fit this time comes next time.
 */
export function distillParams(db: DB, profileId: string): { params: Record<string, unknown>; newItems: number; given: number } {
  const p = getProfile(db, profileId);
  const guide = currentGuide(db, p.id);
  const rows = db
    .prepare(
      `SELECT * FROM voice_items WHERE profile_id = ? AND learn = 1 AND claims_flag = 0 AND kind IN ('pair', 'original', 'rejection') AND status = 'active' AND distilled_in IS NULL
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(p.id, VOICE_LIMITS.distillItems) as VoiceItemRow[];
  // Exemplars kept so far are given again (the newest exemplarsMax), so the new guide can keep or retire them.
  const exemplars = db
    .prepare("SELECT * FROM voice_items WHERE profile_id = ? AND exemplar = 1 AND learn = 1 AND kind IN ('pair', 'original') ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(p.id, VOICE_LIMITS.exemplarsMax) as VoiceItemRow[];
  // Within the payload budget (distillChars, the playbook's budget as the queue counts it, with room for the answer):
  // the current guide and its rules first, then the exemplars, then the new items newest first while they fit. What
  // doesn't fit stays unlearned, for the next distillation.
  // The signals (at most 40 words of at most 40 characters each way) and the frame around the items are set aside first.
  let room = VOICE_LIMITS.distillChars - 6000 - JSON.stringify([p.name, p.description, p.channels, guide?.guide_md ?? null, guide?.rules ?? null]).length;
  const fits = (r: VoiceItemRow) => {
    const size = JSON.stringify(itemMaterial(r)).length;
    if (size > room) return false;
    room -= size;
    return true;
  };
  // The newest new item first, so kept exemplars can never crowd out every new one (no distillation without one).
  const given: VoiceItemRow[] = rows[0] && fits(rows[0]) ? [rows[0]] : [];
  const keptExemplars = exemplars.filter((e) => given.some((g) => g.id === e.id) || fits(e));
  for (const r of rows.slice(given.length ? 1 : rows.length)) {
    if (keptExemplars.some((e) => e.id === r.id)) given.push(r);
    else if (fits(r)) given.push(r);
    else break;
  }
  const all = [...given, ...keptExemplars.filter((e) => !given.some((r) => r.id === e.id))];
  const removed = new Map<string, number>();
  const added = new Map<string, number>();
  // From the texts as given (cut as the items are), so the signals hold nothing the items don't.
  const cut = (s: string | null) => (s ?? '').slice(0, VOICE_LIMITS.distillTextMax);
  for (const r of given.filter((x) => x.kind === 'pair' && x.edit_class !== 'unchanged')) {
    const c = changedWords(cut(r.draft_text), cut(r.final_text));
    for (const w of c.removed) if (w.length <= 40) removed.set(w, (removed.get(w) ?? 0) + 1);
    for (const w of c.added) if (w.length <= 40) added.set(w, (added.get(w) ?? 0) + 1);
  }
  const top = (m: Map<string, number>) => [...m.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 40);
  return {
    // Every learnable item not yet learned, not only those that fit this time (a scheduled run waits for min_items of them).
    newItems: (
      db
        .prepare("SELECT COUNT(*) AS n FROM voice_items WHERE profile_id = ? AND learn = 1 AND claims_flag = 0 AND kind IN ('pair', 'original', 'rejection') AND status = 'active' AND distilled_in IS NULL")
        .get(p.id) as { n: number }
    ).n,
    // New items this distillation is given (0: the current guide leaves no room for one).
    given: given.length,
    params: {
      profile_id: p.id,
      profile: p.name,
      description: p.description,
      channels: p.channels,
      base_version: guide?.version ?? 0,
      next_version: (db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM voice_guides WHERE profile_id = ?').get(p.id) as { v: number }).v,
      current_guide_md: guide?.guide_md ?? null,
      current_rules: guide ? (JSON.parse(guide.rules) as GuideRule[]) : [],
      items: all.map(itemMaterial),
      signals: { words_removed: top(removed), words_added: top(added) },
    },
  };
}

/** Queues a distillation for a profile (one pending at a time), unless paused or (scheduled) too few new items. */
export function queueDistill(db: DB, profileId: string, opts: { scheduled?: boolean } = {}): { work_id: string | null; reason?: string } {
  return db
    .transaction(() => {
      const p = getProfile(db, profileId);
      if (p.paused) return { work_id: null, reason: 'paused' };
      const pending = db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.profile_id') = ?").get(VOICE_TASK, p.id) as { id: string } | undefined;
      if (pending) return { work_id: pending.id, reason: 'already queued' };
      const { params, newItems, given } = distillParams(db, p.id);
      if (!newItems) return { work_id: null, reason: 'no new items since the current guide' };
      if (!given) return { work_id: null, reason: 'the current guide leaves no room for new items; shorten it before distilling again' };
      if (opts.scheduled && newItems < p.settings.min_items) return { work_id: null, reason: `fewer than ${p.settings.min_items} new items` };
      return { work_id: createWorkItem(db, VOICE_TASK, [], false, params) };
    })
    .immediate();
}

/**
 * Whether a queued distillation's material is still what it would be given: the profile there, not paused and described
 * as it was, its guide the one the material was built on, and every item it holds still learnable (not deleted, not set
 * not to learn from or flagged for claims) and given as it is now (its texts, kind, stated reason, exemplar mark). Items
 * arriving since don't matter: the next distillation takes them.
 */
export function distillCurrent(db: DB, params: Record<string, unknown>): boolean {
  const profileId = String(params.profile_id ?? '');
  const p = db.prepare('SELECT * FROM voice_profiles WHERE id = ?').get(profileId) as ProfileRow | undefined;
  if (!p || p.paused) return false;
  const profile = toProfile(p);
  if (profile.name !== params.profile || profile.description !== (params.description ?? null) || JSON.stringify(profile.channels) !== JSON.stringify(params.channels ?? [])) return false;
  if ((currentGuide(db, profileId)?.version ?? 0) !== Number(params.base_version ?? 0)) return false;
  const row = db.prepare("SELECT * FROM voice_items WHERE id = ? AND profile_id = ? AND learn = 1 AND claims_flag = 0 AND (status = 'active' OR exemplar = 1)");
  return ((params.items as { item_id?: unknown }[] | undefined) ?? []).every((x) => {
    const r = row.get(String(x.item_id), profileId) as VoiceItemRow | undefined;
    return !!r && JSON.stringify(itemMaterial(r)) === JSON.stringify(x);
  });
}

/**
 * A profile's pending distillations whose material isn't current any more (an item deleted or not to learn from, the
 * profile paused, a guide confirmed): each is withdrawn, its copy of the texts with it, and one queued afresh with the
 * material as it is now (unless paused or there is none). Returns how many were withdrawn.
 */
export function refreshDistills(db: DB, profileId: string): number {
  let n = 0;
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.profile_id') = ?").all(VOICE_TASK, profileId) as { id: string; params: string }[]) {
    if (distillCurrent(db, JSON.parse(w.params) as Record<string, unknown>)) continue;
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', params = ?, hold_reason = NULL, updated_at = ? WHERE id = ?").run(JSON.stringify({ profile_id: profileId, withdrawn: 'material changed' }), nowIso(), w.id);
    n++;
  }
  if (n && db.prepare('SELECT 1 FROM voice_profiles WHERE id = ? AND paused = 0').get(profileId)) queueDistill(db, profileId);
  return n;
}

/** A profile's pending distillations holding any of these items, withdrawn with their copies (none queued). Returns how many. */
function withdrawDistillsHolding(db: DB, profileId: string, itemIds: string[]): number {
  let n = 0;
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.profile_id') = ?").all(VOICE_TASK, profileId) as { id: string; params: string }[]) {
    const held = ((JSON.parse(w.params) as { items?: { item_id?: unknown }[] }).items ?? []).some((x) => itemIds.includes(String(x.item_id)));
    if (!held) continue;
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', params = ?, hold_reason = NULL, updated_at = ? WHERE id = ?").run(JSON.stringify({ profile_id: profileId, withdrawn: 'material changed' }), nowIso(), w.id);
    n++;
  }
  return n;
}

/** Every pending distillation brought up to date (before work is handed out). */
export function refreshAllDistills(db: DB): void {
  for (const { p } of db.prepare("SELECT DISTINCT json_extract(params, '$.profile_id') AS p FROM work_items WHERE task = ? AND status = 'pending'").all(VOICE_TASK) as { p: string | null }[]) {
    if (p) refreshDistills(db, p);
  }
}

/** Weekly (Sundays, UTC): a distillation for each active profile that asks for it and has enough new items. */
export function scheduleVoiceDistills(db: DB, now = new Date()): string[] {
  if (now.getUTCDay() !== 0) return [];
  const queued: string[] = [];
  for (const r of db.prepare('SELECT id FROM voice_profiles WHERE paused = 0').all() as { id: string }[]) {
    const p = getProfile(db, r.id);
    if (!p.settings.auto_distill) continue;
    // Once a day at most: a guide or distillation from today stands.
    const today = now.toISOString().slice(0, 10);
    if (db.prepare("SELECT 1 FROM work_items WHERE task = ? AND json_extract(params, '$.profile_id') = ? AND created_at >= ?").get(VOICE_TASK, p.id, today)) continue;
    const q = queueDistill(db, p.id, { scheduled: true });
    if (q.work_id && !q.reason) queued.push(q.work_id);
  }
  return queued;
}

export interface DistillResult {
  guide_md?: unknown;
  rules?: unknown;
  exemplars?: unknown;
}

/**
 * A distillation's result, stored as a proposed guide for the owner to confirm (inside the work submission's
 * transaction). Every rule's evidence and every exemplar must be one of the items the work item gave; a confirmed rule
 * must be one the current guide already has confirmed (only the owner confirms). Throws VoiceError with what to fix.
 */
export function applyDistill(db: DB, params: Record<string, unknown>, input: DistillResult, meta: { work_id: string; model: string; summary_md: string; principal_id: string }): { guide_id: string; version: number; profile: string } {
  const profileId = String(params.profile_id ?? '');
  const p = getProfile(db, profileId);
  const guideMd = typeof input.guide_md === 'string' ? input.guide_md.trim() : '';
  if (!guideMd || guideMd.length > VOICE_LIMITS.guideMax) throw new VoiceError(`guide_md must be 1-${VOICE_LIMITS.guideMax} characters.`);
  // What the worker was given (all it may learn from, and all a confirmation marks learned), and what a rule may cite:
  // those, and the evidence the current guide's rules already carry (validated when they were proposed).
  const supplied = new Set(((params.items as { item_id: string }[] | undefined) ?? []).map((x) => x.item_id));
  const citable = new Set(supplied);
  const base = currentGuide(db, p.id);
  if ((base?.version ?? 0) !== Number(params.base_version ?? 0)) throw new VoiceError(`${p.name}'s guide changed after this was queued; it was asked for again.`, 'conflict');
  const baseRules = base ? (JSON.parse(base.rules) as GuideRule[]) : [];
  for (const r of baseRules) for (const e of r.evidence) citable.add(e);
  const rules = cleanRules(input.rules ?? [], citable);
  // A rule keeps the owner's confirmation only as that very rule: its id, text, kind and channel. Changed in any way
  // (reversed, broadened to every channel, reworded), it is tentative again.
  const confirmed = baseRules.filter((r) => r.status === 'confirmed');
  const same = (a: GuideRule, b: GuideRule) => a.id === b.id && a.text.trim() === b.text.trim() && a.kind === b.kind && (a.channel ?? null) === (b.channel ?? null);
  for (const r of rules) if (r.status === 'confirmed' && !confirmed.some((b) => same(b, r))) r.status = 'tentative';
  if (!Array.isArray(input.exemplars ?? [])) throw new VoiceError('exemplars must be a list.');
  const exemplars = ((input.exemplars as unknown[]) ?? []).map((e, i) => {
    const x = e as Record<string, unknown>;
    const id = typeof x?.item_id === 'string' ? x.item_id : '';
    if (!supplied.has(id)) throw new VoiceError(`exemplars[${i}].item_id isn't one of the items given.`);
    const it = db.prepare('SELECT kind, learn, claims_flag, draft_text, final_text, note FROM voice_items WHERE id = ? AND profile_id = ?').get(id, p.id) as
      | { kind: string; learn: number; claims_flag: number; draft_text: string | null; final_text: string | null; note: string | null }
      | undefined;
    if (!it || !(it.kind === 'original' || it.kind === 'pair') || !it.learn || it.claims_flag) throw new VoiceError(`exemplars[${i}] must be a posted text that is learned from.`);
    const reason = typeof x.reason === 'string' ? x.reason.trim().slice(0, VOICE_LIMITS.reasonMax) : '';
    // The reason is stored on its item when the guide is confirmed: read with the item it will join (QC337-1).
    refuseItemSecrets({ draft_text: it.draft_text, final_text: it.final_text, note: it.note, exemplar_reason: reason }, `exemplars[${i}] reason and its post`);
    return { item_id: id, reason };
  });
  if (exemplars.length > VOICE_LIMITS.exemplarsMax) throw new VoiceError(`At most ${VOICE_LIMITS.exemplarsMax} exemplars.`);
  refuseSecrets([guideMd, ...rules.map((r) => r.text), ...exemplars.map((e) => e.reason)], 'guide');
  refuseGuideSecrets(guideMd, rules, exemplars, meta.summary_md, meta.model);
  checkGuideSize(guideMd, rules);
  // A newer proposal replaces one not yet decided.
  db.prepare("UPDATE voice_guides SET status = 'superseded', decided_at = ? WHERE profile_id = ? AND status = 'proposed'").run(nowIso(), p.id);
  const version = (db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM voice_guides WHERE profile_id = ?').get(p.id) as { v: number }).v;
  const id = newId('vg');
  db.prepare(
    `INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, changelog_md, items_considered, work_id, model, created_by, created_at)
     VALUES (?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, p.id, version, guideMd, JSON.stringify(rules), JSON.stringify(exemplars), meta.summary_md, JSON.stringify([...supplied]), meta.work_id, meta.model, meta.principal_id, nowIso());
  return { guide_id: id, version, profile: p.name };
}

/**
 * The owner's decision on a proposed guide: confirm (optionally edited: the text, and rules with the ones the owner
 * marks confirmed) makes it the guide drafters use (the previous confirmed one superseded; exemplars set to the
 * guide's), or reject it (drafters keep the previous one).
 */
export function decideGuide(db: DB, id: string, action: 'confirm' | 'reject', edits: { guide_md?: string; rules?: unknown } = {}): GuideRow {
  return db
    .transaction(() => {
      const g = getGuide(db, id);
      if (g.status !== 'proposed') throw new VoiceError('This guide was already decided.', 'conflict');
      const now = nowIso();
      if (action === 'reject') {
        db.prepare("UPDATE voice_guides SET status = 'rejected', decided_at = ? WHERE id = ?").run(now, id);
        return getGuide(db, id);
      }
      const guideMd = edits.guide_md !== undefined ? edits.guide_md.trim() : g.guide_md;
      if (!guideMd || guideMd.length > VOICE_LIMITS.guideMax) throw new VoiceError(`The guide must be 1-${VOICE_LIMITS.guideMax} characters.`);
      // The owner may confirm rules and cite anything of this profile, and keep the evidence the proposal's rules already
      // carry (validated when proposed: an item deleted since stays cited, not refused).
      const own = new Set((db.prepare('SELECT id FROM voice_items WHERE profile_id = ?').all(g.profile_id) as { id: string }[]).map((r) => r.id));
      for (const r of JSON.parse(g.rules) as GuideRule[]) for (const e of r.evidence) own.add(e);
      const rules = edits.rules !== undefined ? cleanRules(edits.rules, own) : (JSON.parse(g.rules) as GuideRule[]);
      refuseSecrets([guideMd, ...rules.map((r) => r.text)], 'guide');
      // The guide as confirmed (the owner's edits included) with the exemplar reasons it keeps, each field with each
      // other: shown and handed to drafters together (QC342-1).
      refuseGuideSecrets(guideMd, rules, JSON.parse(g.exemplars) as { reason: string }[], g.changelog_md, g.model);
      checkGuideSize(guideMd, rules);
      db.prepare("UPDATE voice_guides SET status = 'superseded', decided_at = COALESCE(decided_at, ?) WHERE profile_id = ? AND status = 'confirmed'").run(now, g.profile_id);
      db.prepare("UPDATE voice_guides SET status = 'confirmed', guide_md = ?, rules = ?, decided_at = ? WHERE id = ?").run(guideMd, JSON.stringify(rules), now, id);
      // What it considered is learned: the next distillation takes only what it didn't.
      // Not one changed after the guide was written (its stated reason corrected, say): that version wasn't considered.
      db.prepare('UPDATE voice_items SET distilled_in = ? WHERE profile_id = ? AND distilled_in IS NULL AND updated_at <= ? AND id IN (SELECT value FROM json_each(?))').run(g.version, g.profile_id, g.created_at, g.items_considered);
      const ex = JSON.parse(g.exemplars) as { item_id: string; reason: string }[];
      // Each reason with its item as the item is now (edited since the proposal, perhaps), before anything changes: a
      // credential across them refuses the confirmation (QC337-1).
      const current = db.prepare('SELECT draft_text, final_text, note FROM voice_items WHERE id = ? AND profile_id = ?');
      for (const e of ex) {
        const it = current.get(e.item_id, g.profile_id) as { draft_text: string | null; final_text: string | null; note: string | null } | undefined;
        if (it && e.reason) refuseItemSecrets({ ...it, exemplar_reason: e.reason }, "guide's reason for an exemplar and its post");
      }
      db.prepare('UPDATE voice_items SET exemplar = 0, updated_at = ? WHERE profile_id = ? AND exemplar = 1').run(now, g.profile_id);
      const mark = db.prepare("UPDATE voice_items SET exemplar = 1, exemplar_reason = ?, updated_at = ? WHERE id = ? AND profile_id = ? AND learn = 1 AND claims_flag = 0 AND kind IN ('pair', 'original')");
      for (const e of ex) mark.run(e.reason || null, now, e.item_id, g.profile_id);
      // A distillation queued on the guide before this one is built afresh on this one.
      refreshDistills(db, g.profile_id);
      return getGuide(db, id);
    })
    .immediate();
}

// ---------------------------------------------------------------------------------------------------------------
// What a drafter reads: one call

export interface VoiceContext {
  profile: string;
  description: string | null;
  channels: string[];
  paused: boolean;
  guide: { version: number; status: string; guide_md: string; rules: GuideRule[]; confirmed_at: string | null } | null;
  exemplars: { item_id: string; channel: string; pillar: string | null; text: string; why: string | null; posted_url: string | null }[];
  examples: { item_id: string; channel: string; pillar: string | null; edit_class: string | null; draft: string; posted: string; stated_reason: string | null }[];
  originals: { item_id: string; channel: string; pillar: string | null; text: string }[];
  metrics: { median_edit_ratio: number | null; light_or_unchanged_share: number | null; rejection_rate: number | null; pairs: number };
  note: string;
}

/**
 * Everything a drafter needs for one drafting run, in one call: the current confirmed guide (with its rules, confirmed
 * ones first), the exemplars closest to the channel, pillar and topic, past edits that show what the person changes
 * (rewrites and moderate edits first), and their own posts on the topic.
 */
export function voiceContext(db: DB, profile: VoiceProfile, opts: { channel?: string; pillar?: string; topic?: string; max_examples?: number } = {}): VoiceContext {
  const k = Math.max(1, Math.min(VOICE_LIMITS.examplesMax, opts.max_examples ?? 5));
  const channel = opts.channel ? cleanChannel(opts.channel) : null;
  const pillar = opts.pillar ? cleanChannel(opts.pillar, 'pillar') : null;
  const topic = (opts.topic ?? '').slice(0, 500);
  const g = currentGuide(db, profile.id);
  const rows = db
    .prepare("SELECT * FROM voice_items WHERE profile_id = ? AND learn = 1 AND claims_flag = 0 AND kind IN ('pair', 'original') AND status = 'active' ORDER BY created_at DESC LIMIT 500")
    .all(profile.id) as VoiceItemRow[];
  // The exemplars the owner or the guide chose, however old: read on their own (the newest 200), then ranked.
  const chosen = db
    .prepare("SELECT * FROM voice_items WHERE profile_id = ? AND exemplar = 1 AND learn = 1 AND claims_flag = 0 AND kind IN ('pair', 'original') AND status = 'active' ORDER BY created_at DESC LIMIT 200")
    .all(profile.id) as VoiceItemRow[];
  const topicWords = words(topic);
  const score = (r: VoiceItemRow, i: number) =>
    (channel && r.channel === channel ? 4 : 0) + (pillar && r.pillar === pillar ? 2 : 0) + (topicWords.length ? 3 * jaccard(topic, r.final_text ?? '') : 0) + 1 / (1 + i / 50);
  const ranked = (xs: VoiceItemRow[]) => xs.map((r, i) => ({ r, s: score(r, i) })).sort((a, b) => b.s - a.s).map((x) => x.r);
  const exemplars = ranked(chosen).slice(0, k);
  const editWeight: Record<string, number> = { rewrite: 3, moderate: 3, light: 1, unchanged: 0 };
  const examples = rows
    .filter((r) => r.kind === 'pair' && r.exemplar !== 1 && (editWeight[r.edit_class ?? ''] ?? 0) > 0)
    .map((r, i) => ({ r, s: score(r, i) + (editWeight[r.edit_class ?? ''] ?? 0) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.r);
  const originals = ranked(rows.filter((r) => r.kind === 'original' && r.exemplar !== 1)).slice(0, k);
  const m = voiceMetrics(db, profile.id, 4, { overallOnly: true }).overall;
  const rules = g ? (JSON.parse(g.rules) as GuideRule[]).sort((a, b) => (a.status === b.status ? 0 : a.status === 'confirmed' ? -1 : 1)) : [];
  return {
    profile: profile.name,
    description: profile.description,
    channels: profile.channels,
    paused: profile.paused,
    guide: g ? { version: g.version, status: g.status, guide_md: g.guide_md, rules, confirmed_at: g.decided_at } : null,
    exemplars: exemplars.map((r) => ({ item_id: r.id, channel: r.channel, pillar: r.pillar, text: r.final_text ?? '', why: r.exemplar_reason, posted_url: r.posted_url })),
    examples: examples.map((r) => ({ item_id: r.id, channel: r.channel, pillar: r.pillar, edit_class: r.edit_class, draft: r.draft_text ?? '', posted: r.final_text ?? '', stated_reason: r.note })),
    originals: originals.map((r) => ({ item_id: r.id, channel: r.channel, pillar: r.pillar, text: r.final_text ?? '' })),
    metrics: { median_edit_ratio: m.median_edit_ratio, light_or_unchanged_share: m.light_or_unchanged_share, rejection_rate: m.rejection_rate, pairs: m.pairs },
    note: `Voice only: how ${profile.name} writes, never what may be claimed. Confirmed rules outrank tentative ones; exemplars and past edits show style, not facts to reuse. Record your drafts with tensorbank_voice_drafts (each with its own draft_key) and give guide version ${g?.version ?? 0} as guide_version_used.`,
  };
}

/**
 * The voice context as text, all of it: an app that reads only a tool's text (and not its structured content) drafts
 * from this, so nothing the structured copy holds is left out of it.
 */
export function voiceText(ctx: VoiceContext): string {
  const where = (x: { channel: string; pillar: string | null }) => (x.pillar ? `${x.channel}, ${x.pillar}` : x.channel);
  const out: string[] = [];
  const head = ctx.guide ? `${ctx.profile}'s voice guide v${ctx.guide.version}` : `${ctx.profile} has no confirmed voice guide yet`;
  out.push(`# ${head}`, '', `${ctx.exemplars.length} exemplars, ${ctx.examples.length} past edits, ${ctx.originals.length} own posts.${ctx.paused ? ' Voice learning is paused.' : ''}`);
  if (ctx.description) out.push('', ctx.description);
  if (ctx.channels.length) out.push('', `Channels: ${ctx.channels.join(', ')}`);
  out.push('', ctx.note);
  if (ctx.guide) {
    out.push('', `## Guide (v${ctx.guide.version}${ctx.guide.confirmed_at ? `, confirmed ${ctx.guide.confirmed_at.slice(0, 10)}` : ''})`, '', ctx.guide.guide_md);
    if (ctx.guide.rules.length) {
      out.push('', '## Rules (confirmed first)', '');
      for (const r of ctx.guide.rules) out.push(`- [${r.status}] ${r.kind === 'avoid' ? 'Avoid' : 'Do'}${r.channel ? ` (${r.channel})` : ''}: ${r.text} (${r.id})`);
    }
  }
  if (ctx.exemplars.length) {
    out.push('', '## Exemplars');
    for (const e of ctx.exemplars) {
      out.push('', `### ${e.item_id} (${where(e)})`, '', e.text);
      if (e.why) out.push('', `Why: ${e.why}`);
      if (e.posted_url) out.push(`Posted: ${e.posted_url}`);
    }
  }
  if (ctx.examples.length) {
    out.push('', '## Past edits (draft, then what was posted)');
    for (const e of ctx.examples) {
      out.push('', `### ${e.item_id} (${where(e)}${e.edit_class ? `; ${e.edit_class}` : ''})`, '', 'Draft:', '', e.draft, '', 'Posted:', '', e.posted);
      if (e.stated_reason) out.push('', `Reason given: ${e.stated_reason}`);
    }
  }
  if (ctx.originals.length) {
    out.push('', '## Own posts');
    for (const o of ctx.originals) out.push('', `### ${o.item_id} (${where(o)})`, '', o.text);
  }
  const m = ctx.metrics;
  const pct = (x: number | null) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);
  out.push('', `## Metrics`, '', `${m.pairs} draft/post pairs; median edit ratio ${m.median_edit_ratio === null ? 'n/a' : m.median_edit_ratio.toFixed(2)}; light or unchanged ${pct(m.light_or_unchanged_share)}; rejected ${pct(m.rejection_rate)}.`);
  return out.join('\n');
}
