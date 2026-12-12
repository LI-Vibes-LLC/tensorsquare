import type { DB } from './db/db.js';

// The relation registry: every kind of link between records, what it means and the rules a new one must keep
// (records.ts addEdge checks each against it). Links carry their provenance too: who asserted them (the owner, the
// record's own text, TensorBank's AI, a bot or app, or TensorBank itself), how sure they were if they said, and why,
// so a reader can tell a confirmed link from an inferred one.

export type Relation = 'derived_from' | 'cites' | 'relates_to' | 'supersedes' | 'contradicts';

export interface RelationSpec {
  /** As read from the record holding the link ("derived from" that record). */
  label: string;
  /** As read from the other end; for a symmetric relation the same as label. */
  inverse: string;
  /** The name apps read for the other end (memory.ts fetch links). */
  inverseKey: string;
  /** A link either way means the same; one each way is never stored. */
  symmetric: boolean;
  /** No chain of these links may lead back to where it started. */
  acyclic: boolean;
  /** Who may read a record depends on it (agents.ts withLineage): never dropped once stored. */
  lineage: boolean;
  /** The kinds of record a link may start from (null: any). */
  from: ('source' | 'derived')[] | null;
  description: string;
}

export const RELATIONS: Record<Relation, RelationSpec> = {
  derived_from: {
    label: 'derived from',
    inverse: 'summarized in',
    inverseKey: 'summarized_in',
    symmetric: false,
    acyclic: true,
    lineage: true,
    from: ['derived'],
    description: 'A result written by AI work from this record (a summary, digest, brief, answer).',
  },
  cites: {
    label: 'cites',
    inverse: 'cited by',
    inverseKey: 'cited_by',
    symmetric: false,
    acyclic: false,
    lineage: true,
    from: null,
    description: 'The record names the other by its id; two records may cite each other.',
  },
  relates_to: {
    label: 'related to',
    inverse: 'related to',
    inverseKey: 'related_from',
    symmetric: true,
    acyclic: false,
    lineage: false,
    from: null,
    description: 'The records are about the same thing.',
  },
  supersedes: {
    label: 'supersedes',
    inverse: 'superseded by',
    inverseKey: 'superseded_by',
    symmetric: false,
    acyclic: true,
    lineage: false,
    from: null,
    description: 'The record replaces the other, which is kept as history.',
  },
  contradicts: {
    label: 'contradicts',
    inverse: 'contradicts',
    inverseKey: 'contradicts',
    symmetric: true,
    acyclic: false,
    lineage: false,
    from: null,
    description: 'The records say things that cannot both be true.',
  },
};

export const RELATION_NAMES = Object.keys(RELATIONS) as Relation[];

export function isRelation(rel: string): rel is Relation {
  return Object.hasOwn(RELATIONS, rel);
}

/**
 * Who asserted a link: the owner (made or accepted it), the record's own text or source (a citation in it, an import),
 * TensorBank's AI work or a connected bot or app (inferred), or TensorBank itself (a result made from its inputs, a
 * digest replacing the last one).
 */
export type EdgeOrigin = 'owner' | 'source' | 'ai' | 'agent' | 'system';

export const EDGE_ORIGINS: EdgeOrigin[] = ['owner', 'source', 'ai', 'agent', 'system'];

export interface EdgeBy {
  origin: EdgeOrigin;
  /** The app or bot that stated or proposed it. */
  principalId?: string | null | undefined;
  /** How sure the asserter said it was, 0 to 1 (null: not given). */
  confidence?: number | null | undefined;
  /** Why, in the asserter's words (shown to the owner only). */
  evidence?: string | null | undefined;
}

/** How far a link can be relied on: the owner's or TensorBank's own is confirmed; a record's text states it; AI and bots infer. */
export type EdgeBasis = 'confirmed' | 'stated' | 'inferred';

export function basisOf(origin: string): EdgeBasis {
  return origin === 'owner' || origin === 'system' ? 'confirmed' : origin === 'source' ? 'stated' : 'inferred';
}

export const EDGE_LIMITS = { evidenceMax: 500 };

/**
 * Why a new link from src to dst may not be stored (null if it may; 'exists' if it is already there, either way round
 * for a symmetric relation). Checked inside the caller's transaction.
 */
export function edgeRefusal(db: DB, srcId: string, dstId: string, rel: string): string | null {
  if (!isRelation(rel)) return `"${rel}" is not a kind of link TensorBank knows.`;
  const spec = RELATIONS[rel];
  if (srcId === dstId) return 'A record cannot link to itself.';
  const kinds = db.prepare('SELECT id, kind, lifecycle_state FROM records WHERE id IN (?, ?)').all(srcId, dstId) as { id: string; kind: string; lifecycle_state: string }[];
  const src = kinds.find((k) => k.id === srcId);
  const dst = kinds.find((k) => k.id === dstId);
  if (!src || !dst) return 'Both records must exist.';
  // What a record depends on is never refused for its state (dropping it would widen who may read the record).
  if (!spec.lineage && [src, dst].some((r) => r.lifecycle_state === 'deleted' || r.lifecycle_state === 'deletion_pending')) return 'One of these records is being deleted.';
  if (spec.from && !spec.from.includes(src.kind as 'source' | 'derived')) return `Only ${spec.from.join(' or ')} records can be ${spec.label} another.`;
  const has = db.prepare('SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = ?');
  if (has.get(srcId, dstId, rel) || (spec.symmetric && has.get(dstId, srcId, rel))) return 'exists';
  // A chain back to src: only possible if something already links to src this way.
  if (spec.acyclic && db.prepare('SELECT 1 FROM edges WHERE dst_id = ? AND rel = ? LIMIT 1').get(srcId, rel)) {
    const loop = db
      .prepare(
        `WITH RECURSIVE ahead(id) AS (SELECT ? UNION SELECT e.dst_id FROM edges e JOIN ahead a ON e.src_id = a.id WHERE e.rel = ?)
         SELECT 1 FROM ahead WHERE id = ? LIMIT 1`,
      )
      .get(dstId, rel, srcId);
    if (loop) return `That would make a circle: the other record is already ${spec.label} this one, directly or through others.`;
  }
  return null;
}
