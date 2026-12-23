import { sha } from './util.ts';

/** Hosts known to treat upper and lower case in a repository path as the same. */
const CASELESS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);
/** The port each way in uses when none is written. */
const USUAL_PORT: Record<string, number> = { ssh: 22, 'git+ssh': 22, 'ssh+git': 22, https: 443, http: 80, git: 9418 };
/** One name for a project, however it is reached: T3 Code, the desktop connector, or a folder. */
export function projectKey(p: { remote?: string | null; folder?: string | null; machine?: string | null }): string {
  // Without a repository a path names a place on one machine: the same path on two machines is two projects.
  const machine = String(p.machine ?? '').trim().toLowerCase(), on = (where: string) => (machine ? `${machine}\u0000${where}` : where);
  let r = (p.remote ?? '').trim();
  if (r) {
    let scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(r)?.[1]?.toLowerCase() ?? null;
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(r);
    // host:8443/team/app is a host and its port, not the scp form host:path: digits, then a slash.
    if (!scheme && scp && /^\d+\//.test(scp[2]!)) r = r.replace(/^[^@/\s]+@/, '');
    else if (!scheme && scp && scp[1]!.length > 1) {
      r = `${scp[1]}/${scp[2]}`;
      scheme = 'ssh';
    }
    r = r.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]*@/, '');
    // Only the usual port of the way in is dropped. Another port can be another server.
    r = r.replace(/^([^/:]+):(\d+)(?=\/|$)/, (_, host: string, port: string) => (scheme && USUAL_PORT[scheme] === Number(port) ? host : `${host}:${Number(port)}`));
    r = r.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/{2,}/g, '/');
    const cut = r.indexOf('/'), host = (cut < 0 ? r : r.slice(0, cut)).toLowerCase(), exact = host + (cut < 0 ? '' : r.slice(cut)), lower = exact.toLowerCase();
    if (/^[a-z0-9.-]+(:\d+)?\/[^\s]+$/.test(lower)) {
      // Upper and lower case are one repository only where the host is known to ignore case. Elsewhere capitals keep a digest.
      const folded = CASELESS.has(host.replace(/:\d+$/, '')) || exact === lower;
      if (folded && lower.length <= 120) return lower;
      // Shortened or with capitals: a digest of the whole identity keeps two repositories apart.
      return `${lower.slice(0, 113)}~${sha(folded ? lower : exact).slice(0, 6)}`;
    }
    // A remote in another shape (a local path, a host in another script) still names one project, whatever the folder.
    // A local path is a place on one machine, like a folder.
    const local = /^(\/|\\|[a-z]:[\\/]|\.|file:)/i.test((p.remote ?? '').trim());
    return `${stem(exact, 'repo')}~${sha(local ? on(exact) : exact).slice(0, 6)}`;
  }
  // Without a remote, the whole path names it. Only no path at all is General. Two folders called "site" are two projects, so a few letters of the path's digest go on the end.
  const given = (p.folder ?? '').trim();
  if (!given) return 'general';
  let where = given.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (/^[a-z]:(\/|$)/i.test(where)) where = where.toLowerCase();
  // A name with no letters we keep (東京, !!!, /) gets a plain stem: the digest still tells the folders apart.
  return `${stem(where, 'folder')}~${sha(on(where)).slice(0, 6)}`;
}
function stem(path: string, fallback: string) {
  const last = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  return last.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || fallback;
}
