import { openDb, type DB } from '../db/db.js';
import { insertRecord } from '../records.js';
import type { Embedder } from '../vectors/embedder.js';
import { VectorIndex } from '../vectors/index.js';
import { indexLabel, nearestRecords } from '../vectors/store.js';
import { searchLikeApps, type SearchTuning } from './search.js';

// Search quality evaluation. A small fictional corpus (nothing from the owner's data) is indexed in
// a throwaway database with the real embedding model, then queried four ways:
// - paraphrase: says what a record is about in other words, no keyword in common: meaning must find it;
// - keyword: uses the record's own words: it must come first;
// - nonsense: a made-up token (like a connection-check marker): nothing should come back;
// - unrelated: a real topic the corpus doesn't cover: nothing, or very little, should come back.
// Each tuning in a grid is scored; the recommendation is the one that finds the most paraphrases
// with no nonsense results and almost no unrelated ones.

interface Doc {
  key: string;
  title: string;
  project: string;
  body: string;
}

export const EVAL_CORPUS: Doc[] = [
  { key: 'bakery-prices', title: 'Bakery price list for spring', project: 'Crumb & Co', body: 'Sourdough loaves rise to 6.50 from April. Croissants stay at 2.20. Wholesale cafes get 15 percent off orders over forty items.' },
  { key: 'bakery-oven', title: 'Deck oven repair', project: 'Crumb & Co', body: 'The deck oven element failed on Tuesday. The engineer replaced it and recalibrated the thermostat; bake times are back to normal.' },
  { key: 'bakery-hiring', title: 'Weekend counter staff', project: 'Crumb & Co', body: 'We need two people for Saturday and Sunday mornings to serve customers and run the till. Interviews next Friday.' },
  { key: 'bakery-supplier', title: 'Flour supplier switch', project: 'Crumb & Co', body: 'Moving to a stone-ground mill in the valley: better protein content for bread, delivered every Monday on pallets.' },
  { key: 'cycling-route', title: 'Sunday club ride route', project: 'Hill Riders', body: 'Sixty kilometres through the lanes, two climbs, cafe stop at the halfway village. Meet at the station at eight.' },
  { key: 'cycling-kit', title: 'New club jerseys', project: 'Hill Riders', body: 'Jersey order closes on the 20th. Sizes run small; members should order one size up. Bib shorts are optional.' },
  { key: 'cycling-safety', title: 'Group riding etiquette', project: 'Hill Riders', body: 'Call out potholes, ride two abreast only on quiet lanes, and regroup at the top of every climb.' },
  { key: 'solar-quote', title: 'Rooftop solar quotes', project: 'Home', body: 'Three installers quoted for twelve panels and a battery. The cheapest has a ten year warranty; the best reviewed costs a fifth more.' },
  { key: 'solar-permit', title: 'Planning permission for panels', project: 'Home', body: 'The council confirmed panels on the rear roof need no planning permission because the house is not listed.' },
  { key: 'solar-output', title: 'First month of generation', project: 'Home', body: 'The array produced 410 kWh in its first month; the battery covered the evening peak on most days.' },
  { key: 'podcast-launch', title: 'Podcast launch plan', project: 'Night Owls', body: 'Three episodes recorded before launch, one release every Thursday, trailer two weeks ahead on all the usual apps.' },
  { key: 'podcast-mic', title: 'Recording setup', project: 'Night Owls', body: 'Dynamic microphones on boom arms, a small mixer, and foam panels behind the desk to cut the echo in the spare room.' },
  { key: 'podcast-guests', title: 'Guest booking', project: 'Night Owls', body: 'Guests get a calendar link, a one-page brief and a pre-call check of their audio a day before recording.' },
  { key: 'podcast-sponsor', title: 'First sponsor deal', project: 'Night Owls', body: 'A coffee roaster will sponsor ten episodes with a sixty second read at the start; payment monthly in arrears.' },
];

interface Query {
  q: string;
  kind: 'paraphrase' | 'keyword' | 'nonsense' | 'unrelated';
  expect?: string;
}

export const EVAL_QUERIES: Query[] = [
  { q: 'how much will a loaf cost after the change', kind: 'paraphrase', expect: 'bakery-prices' },
  { q: 'the broken heating unit got fixed', kind: 'paraphrase', expect: 'bakery-oven' },
  { q: 'looking for part-time shop assistants', kind: 'paraphrase', expect: 'bakery-hiring' },
  { q: 'buying grain from a different miller', kind: 'paraphrase', expect: 'bakery-supplier' },
  { q: 'where are we pedalling at the weekend', kind: 'paraphrase', expect: 'cycling-route' },
  { q: 'buy the bigger size of shirt', kind: 'paraphrase', expect: 'cycling-kit' },
  { q: 'warn the others about holes in the road', kind: 'paraphrase', expect: 'cycling-safety' },
  { q: 'comparing prices for generating electricity on the house', kind: 'paraphrase', expect: 'solar-quote' },
  { q: 'do we need approval from the local authority', kind: 'paraphrase', expect: 'solar-permit' },
  { q: 'how much energy did we make', kind: 'paraphrase', expect: 'solar-output' },
  { q: 'when do the first shows come out', kind: 'paraphrase', expect: 'podcast-launch' },
  { q: 'stopping the room sounding hollow', kind: 'paraphrase', expect: 'podcast-mic' },
  { q: 'a company paying to be mentioned', kind: 'paraphrase', expect: 'podcast-sponsor' },
  { q: 'croissants wholesale', kind: 'keyword', expect: 'bakery-prices' },
  { q: 'jersey order', kind: 'keyword', expect: 'cycling-kit' },
  { q: 'council planning permission', kind: 'keyword', expect: 'solar-permit' },
  { q: 'guest calendar link', kind: 'keyword', expect: 'podcast-guests' },
  { q: 'tb-check-z454v2gh', kind: 'nonsense' },
  { q: 'xqzv plorbit marmalade', kind: 'nonsense' },
  { q: 'wuggle frabnitz 9931', kind: 'nonsense' },
  { q: 'tb-check-q8m2kd0p', kind: 'nonsense' },
  { q: 'chess opening theory for beginners', kind: 'unrelated' },
  { q: 'tax return deadline for freelancers', kind: 'unrelated' },
  { q: 'how to train a puppy to sit', kind: 'unrelated' },
];

export interface EvalRow {
  tuning: SearchTuning;
  /** Paraphrases whose record came in the top 3. */
  paraphraseHits: number;
  /** Keyword queries whose record came first. */
  keywordFirst: number;
  /** Results returned for nonsense queries, in total. */
  nonsenseResults: number;
  /** Results returned for unrelated queries, on average. */
  unrelatedResults: number;
}

export interface EvalReport {
  model: string;
  ran_at: string;
  counts: { paraphrase: number; keyword: number; nonsense: number; unrelated: number };
  /** Similarity of each query's best meaning match, by kind (to see where the classes separate). */
  bestSims: Record<Query['kind'], number[]>;
  rows: EvalRow[];
  recommended: SearchTuning;
  current: EvalRow | null;
}

/** The grid of tunings tried. */
export function evalGrid(): SearchTuning[] {
  const out: SearchTuning[] = [];
  for (const meaningOnlyMin of [0.5, 0.55, 0.58, 0.6, 0.62, 0.64, 0.66, 0.68, 0.7, 0.72, 0.75])
    for (const relDrop of [0.06, 0.1, 0.15, 1])
      for (const meaningWeight of [0.75, 1, 1.25]) out.push({ minSim: Math.min(0.5, meaningOnlyMin), meaningOnlyMin, relDrop, meaningWeight });
  return out;
}

/** Indexes the corpus in a throwaway database and scores every tuning in the grid. */
export async function runSearchEval(embedder: Embedder, current?: SearchTuning, grid = evalGrid()): Promise<EvalReport> {
  const db: DB = openDb(':memory:');
  try {
    const ids = new Map<string, string>();
    for (const d of EVAL_CORPUS) {
      ids.set(d.key, insertRecord(db, { kind: 'source', type: 'note', title: d.title, project: d.project, source: 'eval', bodyMd: d.body, originKind: 'owner', reviewState: 'confirmed' }));
    }
    const vectors = new VectorIndex(db, { vectorMinSim: 0 });
    await vectors.start(async () => embedder, { background: false });
    if (vectors.state !== 'ready') throw new Error(`Vector index unavailable: ${vectors.error}`);
    while ((await vectors.tick(64)) > 0 && !vectors.lastTickError);
    // Scored only over a complete index: a tick that stopped on an error is not "done".
    if (vectors.lastTickError) throw new Error(`Embedding the evaluation corpus failed: ${vectors.lastTickError}`);
    const left = vectors.status().pending;
    if (left > 0) throw new Error(`Embedding the evaluation corpus stopped with ${left} records pending`);
    const label = indexLabel(embedder.model);
    const raw = new Map<string, ReturnType<typeof nearestRecords>>();
    for (const q of EVAL_QUERIES) raw.set(q.q, nearestRecords(db, await embedder.embedQuery(q.q), { k: 64, minSim: 0, label }));
    const bestSims = { paraphrase: [], keyword: [], nonsense: [], unrelated: [] } as Record<Query['kind'], number[]>;
    for (const q of EVAL_QUERIES) bestSims[q.kind].push(Math.round((raw.get(q.q)![0]?.sim ?? 0) * 1000) / 1000);

    const score = (t: SearchTuning): EvalRow => {
      const row: EvalRow = { tuning: t, paraphraseHits: 0, keywordFirst: 0, nonsenseResults: 0, unrelatedResults: 0 };
      let unrelated = 0;
      for (const q of EVAL_QUERIES) {
        // As apps search (searchLikeApps, which memory.ts appSearch uses): every word with meaning,
        // then any uncommon word when nothing matched.
        const { out } = searchLikeApps(db, { q: q.q, lifecycle: 'active', semantic: raw.get(q.q), tuning: t, limit: 10 }, 'unrestricted');
        const got = out.items.map((i) => i.id);
        const want = q.expect ? ids.get(q.expect) : undefined;
        if (q.kind === 'paraphrase' && want && got.slice(0, 3).includes(want)) row.paraphraseHits++;
        if (q.kind === 'keyword' && want && got[0] === want) row.keywordFirst++;
        if (q.kind === 'nonsense') row.nonsenseResults += got.length;
        if (q.kind === 'unrelated') unrelated += got.length;
      }
      row.unrelatedResults = Math.round((unrelated / EVAL_QUERIES.filter((q) => q.kind === 'unrelated').length) * 100) / 100;
      return row;
    };
    const rows = grid.map(score);
    // The recommendation: no nonsense results, at most one unrelated result on average, every
    // keyword query first; then the most paraphrases found; ties go to the stricter setting.
    const ok = rows.filter((r) => r.nonsenseResults === 0 && r.unrelatedResults <= 1 && r.keywordFirst === EVAL_QUERIES.filter((q) => q.kind === 'keyword').length);
    const pick = (ok.length ? ok : rows).slice().sort((a, b) => b.paraphraseHits - a.paraphraseHits || a.nonsenseResults - b.nonsenseResults || b.tuning.meaningOnlyMin - a.tuning.meaningOnlyMin || a.unrelatedResults - b.unrelatedResults)[0]!;
    const counts = { paraphrase: 0, keyword: 0, nonsense: 0, unrelated: 0 };
    for (const q of EVAL_QUERIES) counts[q.kind]++;
    return { model: embedder.model, ran_at: new Date().toISOString(), counts, bestSims, rows, recommended: pick.tuning, current: current ? score(current) : null };
  } finally {
    db.close();
  }
}
