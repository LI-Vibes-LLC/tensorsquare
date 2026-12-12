// Shapes of GET /api/graph and the client-side model built from it.

export type Rel = 'derived_from' | 'cites' | 'relates_to' | 'supersedes' | 'contradicts' | 'similar';

export interface ApiNode {
  id: string;
  title: string;
  kind: 'source' | 'derived';
  type: string;
  project: string | null;
  source: string;
  origin: 'source' | 'owner' | 'ai' | 'agent' | 'system';
  review: 'unreviewed' | 'suggested' | 'confirmed' | 'disputed' | 'rejected';
  stale: 0 | 1;
  pinned: 0 | 1;
  fixture: 0 | 1;
  created: string;
  updated: string;
  chars: number;
  x: number | null;
  y: number | null;
  /** Depth the owner placed it at (null: saved before depth was kept; the layout chooses). */
  z?: number | null;
  fixed: 0 | 1 | null;
}

export interface ApiEdge {
  s: string;
  t: string;
  rel: Rel;
  w: number;
  /** Who asserted an explicit link: owner, source, ai, agent or system (absent for similarity). */
  o?: string;
}

export interface ApiCluster {
  id: string;
  title: string;
  kind: string;
  stale: 0 | 1;
  synthesis_record_id: string | null;
  created_at: string;
  members: string[];
}

export interface GraphData {
  nodes: ApiNode[];
  edges: ApiEdge[];
  clusters: ApiCluster[];
  /** Topics with two or more of these records (clusters holds the newest of them). */
  clusters_total?: number;
  total: number;
  truncated: boolean;
  generated_at: string;
}

export type ThemeName = 'dark' | 'light';

/** Node flag bits, shared with the shaders. */
export const F = {
  ai: 1,
  confirmed: 2,
  hollow: 4,
  stale: 8,
  pinned: 16,
  fixed: 32,
  derived: 64,
} as const;

/** Per-node interaction role bits (state texture, green channel), shared with the shaders. */
export const ROLE = {
  hover: 1,
  selected: 2,
  match: 4,
  lasso: 8,
} as const;

/** Emphasis levels (state texture, red channel). */
export const EMPH = { dim: 0, normal: 1, lit: 2, out: 3 } as const;

export const REL_CODE: Record<Rel, number> = { similar: 0, derived_from: 1, cites: 2, relates_to: 3, supersedes: 4, contradicts: 5 };
export const REL_NAMES: Rel[] = ['similar', 'derived_from', 'cites', 'relates_to', 'supersedes', 'contradicts'];
/** Every relation shown: the default relation mask (bit = REL_CODE). */
export const ALL_RELS = 0b111111;

/**
 * How far an edge can be relied on, shared with the shaders: similarity (none), confirmed (the owner's or TensorBank's
 * own), stated (the record's text) or inferred (AI or a bot).
 */
export const BASIS = { none: 0, confirmed: 1, stated: 2, inferred: 3 } as const;

export function basisCode(origin: string | undefined): number {
  return origin === undefined ? BASIS.none : origin === 'owner' || origin === 'system' ? BASIS.confirmed : origin === 'source' ? BASIS.stated : BASIS.inferred;
}

export interface Neighbor {
  index: number;
  rel: Rel;
  basis: number;
  /** True when this node is the edge's source. */
  out: boolean;
  w: number;
}

export interface ProjectGroup {
  key: string;
  name: string | null;
  count: number;
  members: number[];
}
