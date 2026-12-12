import { Fragment, useEffect, useSyncExternalStore } from 'react';
import { Link } from '@tensorsquare/shell';
import { PHONE_QUERY, useMedia } from '@tensorsquare/ui';

// Finding the pages the sidebar doesn't list, by one rule each (second hill climb):
//  - a screen with a second view (Work and Hand-offs; Activity and Changes by agents) shows both under its heading as
//    links, the one shown marked as the current page, on either of them;
//  - a page inside a place (one feed's records, one hand-off, one card, one agent) has one way back, outermost first,
//    ending with the page itself: on wide screens it is the top bar's own path, carried on down to the page ("Agents and
//    access › Agents › Codex › Drafted changes › This card", each place a link); on a phone, whose top bar has no room
//    for it, the same steps are one line above the page’s heading, under the line that says where in the Menu its
//    screen is listed (the same line the screen itself has, so a page inside Publish is placed as Publish is).
// Both are navigation landmarks, named, so they are listed with the sidebar for a screen reader.

/** The views of one screen, side by side: each a link, the one shown marked as the current page. */
export function Views({ label, views, current }: { label: string; views: { to: string; label: string }[]; current: string }) {
  return (
    <nav className="views" aria-label={label}>
      {views.map((v) => (
        <Link key={v.to} to={v.to} className={v.to === current ? 'view active' : 'view'} aria-current={v.to === current ? 'page' : undefined}>
          {v.label}
        </Link>
      ))}
    </nav>
  );
}

/** Work's two views: the work items, and the work one agent handed to another. */
export const WORK_VIEWS = [
  { to: '/work', label: 'Work items' },
  { to: '/handoffs', label: 'Hand-offs' },
];

/** Activity's two views: the history, and what agents changed (with Undo). */
export const ACTIVITY_VIEWS = [
  { to: '/activity', label: 'History' },
  { to: '/changes', label: 'Changes by agents' },
];

export interface Crumb {
  to: string;
  label: string;
}

/** The steps of the page shown now, from its screen down to itself (the page that drew <Crumbs> says so); null on a
 * screen's own page. The shell reads it for the top bar's path. */
let pageTrail: Crumb[] | null = null;
const watchers = new Set<() => void>();
function setPageTrail(t: Crumb[] | null): void {
  pageTrail = t;
  for (const fn of watchers) fn();
}
const watch = (fn: () => void) => {
  watchers.add(fn);
  return () => {
    watchers.delete(fn);
  };
};
export function usePageTrail(): Crumb[] | null {
  return useSyncExternalStore(watch, () => pageTrail);
}

/** A path as links, outermost first: `lead` is the section it is listed under (a name, not a place), the last step the
 * page itself (the current page, a link to itself as the others are links). */
export function Trail({ lead, steps, className }: { lead?: string | null; steps: Crumb[]; className: string }) {
  const sep = (
    <span className="crumbs-sep" aria-hidden="true">
      ›
    </span>
  );
  return (
    <nav className={className} aria-label="Breadcrumb">
      {lead ? (
        <>
          <span className="crumbs-lead">{lead}</span>
          {sep}
        </>
      ) : null}
      {steps.map((c, i) => (
        <Fragment key={c.to}>
          {i ? sep : null}
          <Link to={c.to} aria-current={i === steps.length - 1 ? 'page' : undefined} className={i === steps.length - 1 ? 'crumbs-here' : undefined}>
            {c.label}
          </Link>
        </Fragment>
      ))}
    </nav>
  );
}

/** The way back from a page inside a place: the places above it, outermost first, then the page itself. Drawn once: by
 * the top bar on wide screens (it reads the steps given here), above the page's heading on a phone. */
export function Crumbs({ trail, here }: { trail: Crumb[]; here: Crumb }) {
  const key = JSON.stringify([...trail, here]);
  useEffect(() => {
    setPageTrail(JSON.parse(key) as Crumb[]);
    return () => setPageTrail(null);
  }, [key]);
  const phone = useMedia(PHONE_QUERY);
  return phone ? <Trail steps={[...trail, here]} className="crumbs" /> : null;
}
