import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { absTime, highlightRuns, relTime } from '../format';
import { useModal, useTick } from '../hooks';
import { Icon, type IconName } from './Icon';

type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err' | 'info' | 'violet';

export function Badge({ tone = 'neutral', children, title, icon }: { tone?: Tone; children: ReactNode; title?: string; icon?: IconName }) {
  return (
    <span className={`badge tone-${tone}`} title={title}>
      {icon ? <Icon name={icon} size={12} /> : null}
      {children}
    </span>
  );
}

const REVIEW_TONE: Record<string, Tone> = { unreviewed: 'warn', suggested: 'warn', confirmed: 'ok', disputed: 'err', rejected: 'neutral' };
export function ReviewBadge({ state }: { state: string }) {
  return <Badge tone={REVIEW_TONE[state] ?? 'neutral'}>{state}</Badge>;
}

const ORIGIN: Record<string, { tone: Tone; icon: IconName; label: string }> = {
  source: { tone: 'neutral', icon: 'file', label: 'source' },
  owner: { tone: 'accent', icon: 'user', label: 'you' },
  ai: { tone: 'violet', icon: 'sparkles', label: 'AI' },
  agent: { tone: 'info', icon: 'sparkles', label: 'agent' },
  system: { tone: 'neutral', icon: 'database', label: 'system' },
};
export function OriginBadge({ origin }: { origin: string }) {
  const o = ORIGIN[origin] ?? { tone: 'neutral' as Tone, icon: 'file' as IconName, label: origin };
  return (
    <Badge tone={o.tone} icon={o.icon} title={`Origin: ${origin}`}>
      {o.label}
    </Badge>
  );
}

export function FixtureBadge() {
  return (
    <Badge tone="info" icon="flask" title="Fictional test data">
      fixture
    </Badge>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md';
  icon?: IconName;
  busy?: boolean;
};
export function Button({ variant = 'secondary', size = 'md', icon, busy, children, className, disabled, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      className={`btn btn-${variant} btn-${size}${className ? ` ${className}` : ''}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={size === 'sm' ? 14 : 15} /> : null}
      {children}
    </button>
  );
}

export function Time({ value, abs = false }: { value: string | number | null | undefined; abs?: boolean }) {
  useTick();
  if (value === null || value === undefined) return <span className="muted">—</span>;
  return (
    <time dateTime={typeof value === 'number' ? new Date(value * 1000).toISOString() : value} title={absTime(value)}>
      {abs ? absTime(value) : relTime(value)}
    </time>
  );
}

export function Hl({ text }: { text: string }) {
  return (
    <>
      {highlightRuns(text).map((r, i) => (r.hl ? <mark key={i}>{r.text}</mark> : <span key={i}>{r.text}</span>))}
    </>
  );
}

export function Empty({ icon = 'info', title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon name={icon} size={22} />
      </div>
      <div className="empty-title">{title}</div>
      {children ? <div className="empty-body">{children}</div> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: { message: string; status?: number }; onRetry?: () => void }) {
  return (
    <div className="callout tone-err" role="alert">
      <Icon name="error" />
      <div className="callout-body">
        <div className="callout-title">{error.status === 0 ? 'Offline' : "Couldn't load this"}</div>
        <div>{error.message}</div>
      </div>
      {onRetry ? (
        <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

export function Skeleton({ lines = 3, height = 14 }: { lines?: number; height?: number }) {
  return (
    <div className="skeleton-group" aria-busy="true" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skeleton" style={{ height, width: `${92 - ((i * 17) % 40)}%` }} />
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: { id: T; label: string; count?: number }[]; value: T; onChange: (id: T) => void; label: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => (
        <button
          key={t.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          role="tab"
          type="button"
          aria-selected={value === t.id}
          tabIndex={value === t.id ? 0 : -1}
          className={value === t.id ? 'tab active' : 'tab'}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            const next = (i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
            onChange(tabs[next]!.id);
            refs.current[next]?.focus();
          }}
        >
          {t.label}
          {t.count !== undefined ? <span className="tab-count">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** The width of the fade at the end of a row of tabs that runs on (styles.css, .runs-on). */
const FADE = 32;

/**
 * Tabs in labelled groups, as one tablist: the arrow keys run through every tab in order, across the groups, and Home
 * and End reach the first and last of all; a screen reader hears "5 of 14" and, in each tab's description, its group
 * ("Automation group"). The group names sit between the tabs as plain text. Only the selected tab is in the tab order.
 */
export function GroupedTabs<T extends string>({
  groups,
  value,
  onChange,
  label,
  idPrefix,
  id,
  className,
  layout,
}: {
  groups: { id: string; label: string; tabs: { id: T; label: string; short?: string; tip?: string }[] }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  idPrefix: string;
  id?: string;
  className?: string;
  /** Changes when the tabs are laid out afresh (a phone's row opened out and folded back): the open tab is shown again. */
  layout?: string;
}) {
  const flat = groups.flatMap((g) => g.tabs);
  const refs = useRef(new Map<T, HTMLButtonElement>());
  const go = (i: number) => {
    const t = flat[(i + flat.length) % flat.length]!;
    onChange(t.id);
    refs.current.get(t.id)?.focus();
  };
  // A row of tabs that runs on past its width (a phone's: the whole list, one row) fades at the end it runs on, and keeps
  // the open tab clear of the fade, with its group's name in view where there is room.
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = box.current;
    if (!list) return;
    const rows = [list, ...Array.from(list.querySelectorAll<HTMLElement>('.tabs-grouped'))];
    const over = (row: HTMLElement) => row.scrollWidth > row.clientWidth + 1;
    const mark = (row: HTMLElement) => {
      row.classList.toggle('runs-on', over(row) && row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
      row.classList.toggle('runs-back', over(row) && row.scrollLeft > 1);
    };
    const on = refs.current.get(value);
    const row = on ? rows.find((r) => r.contains(on) && over(r)) : undefined;
    if (on && row) {
      const a = on.getBoundingClientRect();
      const b = row.getBoundingClientRect();
      const g = row === list ? on.closest('.tab-group')?.getBoundingClientRect() : undefined;
      const from = g ? g.left : a.left;
      if (from < b.left + FADE || a.right > b.right - FADE) {
        if (g && a.right - g.left <= b.width - 2 * FADE) row.scrollLeft += g.left - b.left - FADE;
        else if (a.right > b.right - FADE) row.scrollLeft += a.right - b.right + FADE;
        else row.scrollLeft -= b.left + FADE - a.left;
      }
    }
    const marks = rows.map((r) => [r, () => mark(r)] as const);
    const watch = new ResizeObserver(() => rows.forEach(mark));
    for (const [r, f] of marks) {
      watch.observe(r);
      r.addEventListener('scroll', f, { passive: true });
      f();
    }
    return () => {
      watch.disconnect();
      for (const [r, f] of marks) r.removeEventListener('scroll', f);
    };
  }, [value, layout]);
  return (
    <div className={className ? `tab-groups ${className}` : 'tab-groups'} role="tablist" aria-label={label} id={id} ref={box}>
      {groups.map((g) => (
        <div className={g.tabs.some((t) => t.id === value) ? 'tab-group current' : 'tab-group'} key={g.id}>
          {/* Seen, not read as part of the tab list: each tab's description names its group (aria-describedby). */}
          <div className="tab-group-label" id={`${idPrefix}-group-${g.id}`} aria-hidden="true">
            {g.label}
            <span className="sr-only"> group,</span>
          </div>
          <div className="tabs tabs-grouped">
            {g.tabs.map((t) => {
              const i = flat.indexOf(t);
              const on = value === t.id;
              return (
                <Tooltip key={t.id} tip={on ? undefined : t.tip}>
                  <button
                    ref={(el) => {
                      if (el) refs.current.set(t.id, el);
                      else refs.current.delete(t.id);
                    }}
                    id={`${idPrefix}-tab-${t.id}`}
                    role="tab"
                    type="button"
                    aria-selected={on}
                    aria-controls={`${idPrefix}-panel`}
                    tabIndex={on ? 0 : -1}
                    className={on ? 'tab active' : 'tab'}
                    aria-describedby={t.short ? `${idPrefix}-group-${g.id} ${idPrefix}-short-${t.id}` : `${idPrefix}-group-${g.id}`}
                    onClick={() => onChange(t.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(i + 1);
                      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') go(i - 1);
                      else if (e.key === 'Home') go(0);
                      else if (e.key === 'End') go(flat.length - 1);
                      else return;
                      e.preventDefault();
                    }}
                  >
                    <span className="tab-name">{t.label}</span>
                    {t.short ? (
                      <span className="tab-short" id={`${idPrefix}-short-${t.id}`} aria-hidden="true">
                        {t.short}
                      </span>
                    ) : null}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export function Dialog({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  // Modal, as the palette is: the screen's own shortcuts wait while it is open (QC418-1). The page behind is inert, but a
  // key pressed in the dialog still reaches the window's listeners (Review's x would reject the record behind it).
  useModal(open);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // Opened on its title, which shows that it has focus, rather than on Close (the browser's first pick), unless
      // something inside asked for focus first.
      const title = d.querySelector<HTMLElement>('.dialog-head h2');
      if (title && (!d.contains(document.activeElement) || document.activeElement?.closest('.dialog-head'))) {
        // The browser may already have put focus there, unshown after a click: moved again, it is shown however it opened.
        if (document.activeElement === title) title.blur();
        title.focus({ focusVisible: true } as FocusOptions);
      }
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog wide' : 'dialog'}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current) onClose();
      }}
      aria-label={title}
    >
      {open ? (
        <div className="dialog-inner">
          <div className="dialog-head">
            <h2 tabIndex={-1}>{title}</h2>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
              <Icon name="x" />
            </button>
          </div>
          <div className="dialog-body">{children}</div>
          {footer ? <div className="dialog-foot">{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

// Toasts

interface Toast {
  id: number;
  tone: 'ok' | 'err' | 'info';
  text: string;
}
const ToastCtx = createContext<(tone: Toast['tone'], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((tone: Toast['tone'], text: string) => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-3), { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'err' ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast tone-${t.tone}`}>
            <Icon name={t.tone === 'ok' ? 'check' : t.tone === 'err' ? 'error' : 'info'} />
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function Stat({ label, value, sub, icon, tone }: { label: string; value: ReactNode; sub?: ReactNode; icon: IconName; tone?: Tone }) {
  return (
    <>
      <div className="stat-head">
        <span className={`stat-icon tone-${tone ?? 'accent'}`}>
          <Icon name={icon} size={15} />
        </span>
        {label}
      </div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
    </>
  );
}

// Tooltips

interface TipTarget {
  onPointerEnter?: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (e: PointerEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
  'aria-describedby'?: string;
}

const TIP_DELAY = 350;
// On keyboard focus, a longer pause: tabbing through a list shows no tooltips; resting on one control shows its own.
const TIP_FOCUS_DELAY = 700;
const TIP_GRACE = 120;
const TIP_GAP = 8;
const TIP_EDGE = 8;
// Moving from one tooltip's control to the next shows the next at once (scanning the sidebar).
let lastTipHidden = 0;

/**
 * A few words more than a control's name: what its place is for, where it lives, what you can do there. Shown after a
 * short pause on hover, and after a longer one on keyboard focus (so none flashes over the page while someone tabs
 * through); the pointer can move onto it; Escape hides it without moving
 * focus; otherwise it stays until the pointer or focus leaves (WCAG 1.4.13). It sits beside the control (`side`), never
 * over it, and inside the window. It is always in the page for screen readers (aria-describedby), and touch never shows
 * it: what it says is said elsewhere too (the palette, the phone menu). `label` names an icon-only control in the
 * tooltip; screen readers already have that name, so only `tip` describes it.
 */
export function Tooltip({ tip, label, side = 'right', children }: { tip?: ReactNode; label?: string; side?: 'right' | 'bottom'; children: ReactElement<TipTarget> }) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // Bumped on scroll and resize, so it follows its control.
  const [moved, setMoved] = useState(0);
  const timer = useRef<number>(undefined);
  const box = useRef<HTMLDivElement>(null);
  const clear = () => window.clearTimeout(timer.current);
  const show = (el: HTMLElement, wait: number) => {
    clear();
    if (wait <= 0) setAnchor(el);
    else timer.current = window.setTimeout(() => setAnchor(el), wait);
  };
  const hide = (wait: number) => {
    clear();
    const done = () =>
      setAnchor((a) => {
        if (a) lastTipHidden = performance.now();
        return null;
      });
    if (wait <= 0) done();
    else timer.current = window.setTimeout(done, wait);
  };
  useEffect(() => clear, []);
  // Escape hides it (focus stays put); pressing the control does too (below).
  useEffect(() => {
    if (!anchor) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide(0);
    };
    const follow = () => setMoved((n) => n + 1);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    return () => {
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor]);
  // Beside the control, flipped to the other side when there is no room, then kept inside the window; gone when the
  // control scrolls out of view.
  useLayoutEffect(() => {
    if (!anchor || !box.current) {
      setPos(null);
      return;
    }
    const a = anchor.getBoundingClientRect();
    const t = box.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (a.bottom < 0 || a.top > vh || !a.width) {
      setAnchor(null);
      return;
    }
    let left: number;
    let top: number;
    if (side === 'right') {
      left = a.right + TIP_GAP;
      if (left + t.width > vw - TIP_EDGE) left = a.left - TIP_GAP - t.width;
      top = a.top + a.height / 2 - t.height / 2;
    } else {
      top = a.bottom + TIP_GAP;
      if (top + t.height > vh - TIP_EDGE) top = a.top - TIP_GAP - t.height;
      left = a.left + a.width / 2 - t.width / 2;
    }
    setPos({ left: Math.max(TIP_EDGE, Math.min(left, vw - TIP_EDGE - t.width)), top: Math.max(TIP_EDGE, Math.min(top, vh - TIP_EDGE - t.height)) });
  }, [anchor, side, moved]);
  // Nothing to add (the open tab, say): the control alone, in the same place in the tree so it keeps its focus.
  const empty = !tip && !label;
  useEffect(() => {
    if (empty) setAnchor(null);
  }, [empty]);
  const own = children.props;
  const described = tip ? `${id}-d` : undefined;
  const trigger = cloneElement(children, {
    'aria-describedby': [own['aria-describedby'], described].filter(Boolean).join(' ') || undefined,
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      own.onPointerEnter?.(e);
      if (e.pointerType === 'mouse') show(e.currentTarget, performance.now() - lastTipHidden < 400 ? 0 : TIP_DELAY);
    },
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      own.onPointerLeave?.(e);
      if (e.currentTarget !== document.activeElement || !e.currentTarget.matches(':focus-visible')) hide(TIP_GRACE);
    },
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      own.onPointerDown?.(e);
      hide(0);
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      own.onFocus?.(e);
      if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget, TIP_FOCUS_DELAY);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      own.onBlur?.(e);
      hide(0);
    },
  });
  return (
    <>
      {empty ? children : trigger}
      {empty ? null : createPortal(
        <div
          ref={box}
          id={id}
          role="tooltip"
          className="tip"
          hidden={!anchor}
          style={anchor ? (pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }) : undefined}
          onPointerEnter={clear}
          onPointerLeave={() => hide(TIP_GRACE)}
        >
          {label ? <span className="tip-label">{label}</span> : null}
          {tip ? (
            <span className="tip-body" id={described}>
              {tip}
            </span>
          ) : null}
        </div>,
        document.body,
      )}
    </>
  );
}
