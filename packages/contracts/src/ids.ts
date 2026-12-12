import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Crockford base32, lowercase. IDs are time-sortable: 10 chars of ms timestamp + 16 random (as in TensorBank).
const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export const ID_BODY = '[0-9a-hjkmnp-tv-z]{26}';

export const ID_PREFIXES = {
  principal: 'prn',
  thread: 'thr',
  message: 'msg',
  version: 'ver',
  request: 'req',
  delivery: 'dlv',
  relationship: 'rel',
  session: 'ses',
  event: 'evt',
  segment: 'seg',
  key: 'key',
  summary: 'sum',
  invite: 'inv',
  challenge: 'chl',
  connect: 'crq',
  road: 'rod',
  outbox: 'obx',
  connection: 'cnx',
  secret: 'vlt',
  secretRequest: 'ser',
  effect: 'efx',
  work: 'wrk',
  result: 'res',
  artifact: 'art',
  artifactVersion: 'arv',
  review: 'rvw',
  proposal: 'prp',
  notice: 'ntc',
  workbench: 'wbs',
  export: 'exp',
  oauthClient: 'ocl',
  oauthRequest: 'oar',
  oauthGrant: 'ogr',
  wakeSubscription: 'wks',
  wakeEvent: 'wke',
  schedule: 'sch',
  scheduleRun: 'srn',
  passkey: 'psk',
  feed: 'fed',
  card: 'crd',
  assistantChange: 'ach',
  helper: 'hlp',
  /** A TensorHall test-budget admission (H0). */
  hallBudget: 'hbg',
  /** TensorHall H3: a floor plan, a loop run, a run a trust ladder counts. */
  hallPlan: 'hpl',
  hallLoopRun: 'hlr',
  hallLadderRun: 'hlu',
  /** TensorHall's bench (H4): a task set, a task, a run, a judging, a grade, a failure, a thread mark, a note. */
  hallSet: 'hts',
  hallTask: 'htk',
  hallRun: 'hrn',
  hallJudging: 'hjd',
  hallGrade: 'hgr',
  hallFailure: 'hfl',
  hallThreadMark: 'hmk',
  hallNote: 'hnt',
  /** TensorHall H5: an A/B comparison, an agent's usage report. */
  hallComparison: 'hcm',
  hallUsage: 'hus',
  /** TensorHall H7: an analyst job, an experiment, a trial, a suggestion draft. */
  hallJob: 'hjb',
  hallExperiment: 'hex',
  hallTrial: 'htr',
  hallDraft: 'hsd',
  /** The site intake (B3, open-source build): an intake, a submission. */
  intake: 'itk',
  intakeSubmission: 'isb',
  /** The ChatGPT plan (B2, open-source build): a sign-in attempt, a model call. */
  planAttempt: 'pla',
  planCall: 'pca',
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

export function newId(kind: IdKind): string {
  let t = Date.now();
  let ts = '';
  for (let i = 0; i < 10; i++) {
    ts = ID_ALPHABET[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  let rnd = '';
  let bits = 0;
  let acc = 0;
  for (const byte of randomBytes(10)) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      rnd += ID_ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return `${ID_PREFIXES[kind]}_${ts}${rnd}`;
}

/** Whether s is an id of this kind (the shape only; it may not exist). */
export function isId(kind: IdKind, s: unknown): s is string {
  return typeof s === 'string' && new RegExp(`^${ID_PREFIXES[kind]}_${ID_BODY}$`).test(s);
}

export function sha256hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** High-entropy bearer secret. Store only its sha256. */
export function randomSecret(prefix: string, bytes = 32): string {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function nowMs(): number {
  return Date.now();
}

/**
 * Canonical JSON (RFC 8785 style for the values this project hashes: objects with sorted keys, no whitespace, no
 * undefined members). Hashes and signatures are always over this form, so key order can't change a digest.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported ${typeof value}`);
}
