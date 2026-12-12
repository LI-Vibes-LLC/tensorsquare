import type Database from 'better-sqlite3';

/**
 * The work item a withdrawn-and-replaced one became (CQ398-2: the one resolver work.ts currentWorkId, restore.ts and
 * repairs use): a cancelled item names its replacement (params.replaced_by); this follows the chain, however long,
 * ending at a loop (which replacement never makes). On any bank (the restore's earlier one too): the database alone.
 */
export function followReplacements(db: Database.Database, id: string): string {
  const next = db.prepare("SELECT json_extract(params, '$.replaced_by') AS r FROM work_items WHERE id = ? AND status = 'cancelled'");
  const seen = new Set<string>([id]);
  let cur = id;
  for (;;) {
    const r = (next.get(cur) as { r: string | null } | undefined)?.r;
    if (!r || seen.has(r)) return cur;
    seen.add(r);
    cur = r;
  }
}
