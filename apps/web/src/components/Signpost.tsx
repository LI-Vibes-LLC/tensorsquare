import { useId, type ReactNode } from 'react';
import { Link, navigate } from '@tensorsquare/shell';
import { Icon } from '@tensorsquare/ui';
import { signpostParts } from '../destinations';
import { useBankPresence } from '../hooks';

// Today's signposts (B24, TensorBank's screens/Today.tsx attentionRow and GoTo): a Needs-you item says what, why, and
// where it is dealt with, as a path read the way the top bar and the palette write one ("Agents and access ›
// Connections"; "TensorBank › Operations › AI work › Work queue"), and opens that exact place.

export interface Need {
  key: string;
  level: 'error' | 'warn' | 'info';
  title: string;
  detail: ReactNode;
  /** Where it is dealt with, exactly (destinations.ts signpostHref): a card's ?show=<id>, a tab's ?tab=. */
  href: string;
  /** Its row's id, where Today's line of what waits jumps to (the first of its kind). */
  anchor?: string;
  /** Where it opens, for a page the registry names only by its screen (one feed's records, one card): the page itself,
   * after the places on the way ("Other Squares › Publish ›" over "release-watch-raw"). */
  go?: { place: string; at: string[] };
}

const LEVEL_ICON = { error: 'error', warn: 'alert', info: 'info' } as const;

/** A Needs-you item: what, why, and the signpost to where it is dealt with. The link is the item's title, so its name is
 * what the item is and stays the same from one look to the next while the time in its detail counts on ("4 minutes
 * ago"); the rest (why, when, where it opens) describes it. The link covers the whole row (nav.css), so a press anywhere
 * on it opens the place; a time in the detail stays above it, so resting on it still shows the exact time. */
export function NeedRow({ n }: { n: Need }) {
  const parts = n.go ? { ...n.go, part: null } : signpostParts(n.href);
  const id = useId();
  return (
    <li id={n.anchor}>
      <div
        className={`attn attn-row tone-${n.level === 'error' ? 'err' : n.level}`}
        onClick={(e) => {
          // A press on the time (drawn above the link) opens the place as a press beside it does.
          if (!(e.target as Element).closest('a')) navigate(n.href);
        }}
      >
        <Icon name={LEVEL_ICON[n.level]} />
        <div className="grow">
          <Link to={n.href} className="attn-title attn-link" aria-describedby={parts ? `${id}-d ${id}-g` : `${id}-d`}>
            {n.title}
          </Link>
          <div className="attn-detail" id={`${id}-d`}>
            {n.detail}
          </div>
        </div>
        {parts ? <GoTo {...parts} id={`${id}-g`} /> : null}
      </div>
    </li>
  );
}

/** A link to one of TensorBank's places from a Square screen, named as the palette names it ("TensorBank › Sources"); on
 * a Square without TensorBank it says so beside it, as the palette does ("Not installed"), so it promises nothing that
 * isn't there (it still opens TensorBank's page, which says how to install it). */
export function BankLink({ to, place }: { to: string; place: string }) {
  const none = useBankPresence() === 'none';
  return (
    <>
      <Link to={to}>TensorBank › {place}</Link>
      {none ? <span className="bank-off"> (not installed here)</span> : null}
    </>
  );
}

/** A signpost's end, as a path, outermost first, with "›" only between places: where the place is, quieter, over the
 * place it opens, named as its heading names it. The card it shows there is said in its tooltip and heard, not drawn:
 * "Opens Agents and access › Connections, at Google". */
export function GoTo({ place, part, at, id }: { place: string; part: string | null; at: string[]; id?: string }) {
  const said = `Opens ${[...at, place].join(' › ')}${part ? `, at ${part}` : ''}`;
  return (
    <span className="attn-where attn-go" title={said} id={id}>
      <span className="sr-only">Opens </span>
      {at.length ? <span className="attn-go-at">{at.join(' › ')} ›</span> : null}
      <span className="attn-go-what">
        {at.length ? <span className="sr-only"> </span> : null}
        {place}
        {part ? <span className="sr-only">, at {part}</span> : null}
      </span>
      <Icon name="chevron" size={13} />
    </span>
  );
}
