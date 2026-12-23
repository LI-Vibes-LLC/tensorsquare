// Which post or reply a link names. Compared whole, never in part: 123456 is not the start of 123456789.
import { str, UserError } from '../core/util.ts';

/** What counts as a link, everywhere something is brought in. */
export const LINK = /^https:\/\/[^\s"<>]+$/i;
/** The platform and the full number of one post, video or article. Null when the link does not name exactly one. */
export function postId(link: string): string | null {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, ''), p = u.pathname.replace(/\/+$/, '');
  if (u.protocol !== 'https:' || u.username || u.port) return null;
  if (host === 'x.com' || host === 'twitter.com') {
    const m = /^\/(?:i\/web|i|[A-Za-z0-9_]{1,20})\/(status|article)\/(\d{1,25})(?:\/(?:photo|video|analytics)(?:\/\d+)?)?$/.exec(p);
    return m ? `x:${m[1]}:${m[2]}` : null;
  }
  const yt = (v: string | null | undefined) => (v && /^[\w-]{6,20}$/.test(v) ? `yt:${v}` : null);
  if (host === 'youtu.be') return yt(p.slice(1));
  if (host === 'youtube.com') {
    if (p === '/watch') return yt(u.searchParams.get('v'));
    const m = /^\/(shorts|live|post)\/([\w-]{6,80})$/.exec(p);
    return m ? (m[1] === 'post' ? `ytp:${m[2]}` : yt(m[2])) : null;
  }
  return null;
}
/** Where a post is, in the words the rest of the app uses. */
export function platformOf(link: unknown): 'x' | 'youtube' | 'other' {
  const id = typeof link === 'string' ? postId(link) : null;
  return id?.startsWith('x:') ? 'x' : id?.startsWith('yt') ? 'youtube' : 'other';
}
/** A link to one reply or one comment. A link to a video or a page can hold many, so it names none of them. */
export function replyId(link: string): string | null {
  let c: string | null = null;
  try {
    c = new URL(link).searchParams.get('lc');
  } catch { /* not a link at all */ }
  const id = postId(link);
  return c && /^[\w.-]{6,120}$/.test(c) ? `ytc:${c}` : id?.startsWith('x:status:') ? id : null;
}
export function postLink(v: unknown): string {
  const u = str(v, 'Link', 500);
  if (!postId(u)) throw new UserError('Paste the link to the post itself, on X or YouTube.');
  return u;
}
