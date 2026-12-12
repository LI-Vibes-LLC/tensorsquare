import { useEffect, useRef } from 'react';
import { api } from '../api';
import { hallOn } from '../features';

// TensorHall's attention beacon (H1): when something that waits for the owner (a held message, an action
// through a connection, a change card) is on screen in a visible tab, the Hall is told once, so it can measure the time
// from first seeing it to deciding. Only while the Hall is on; nothing else is sent (the kind and the item's id), and a
// failure is dropped (a number short, never an error on the screen that shows the item). It counts once at least half the
// item is on screen; the marker is only how it finds the item (its parent).

type SeenKind = 'held_message' | 'effect' | 'change_card';

const reported = new Set<string>();
const queued = new Map<string, { kind: SeenKind; id: string }>();
let timer: number | undefined;

function flush(): void {
  timer = undefined;
  const entries = [...queued.entries()].slice(0, 50);
  for (const [k] of entries) queued.delete(k);
  const items = entries.map(([, v]) => v);
  if (!items.length || !hallOn()) return;
  api.post('/hall/seen', { items }).catch(() => undefined);
  if (queued.size) timer = window.setTimeout(flush, 1000);
}

function report(kind: SeenKind, id: string, episode: string): void {
  const k = `${kind}:${id}:${episode}`;
  if (reported.has(k)) return;
  reported.add(k);
  queued.set(k, { kind, id });
  timer ??= window.setTimeout(flush, 1000);
}

/** Put first inside an item that waits for the owner. */
/** `episode`: what makes this wait a new one (QC-h2-10: an effect held again is seen afresh). */
export function HallSeen({ kind, id, episode = '' }: { kind: SeenKind; id: string; episode?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !hallOn() || reported.has(`${kind}:${id}:${episode}`) || typeof IntersectionObserver === 'undefined') return;
    let inView = false;
    const check = () => {
      if (inView && document.visibilityState === 'visible') {
        report(kind, id, episode);
        stop();
      }
    };
    // The item itself (the marker's parent), at least half of it on screen, or half the screen for one taller than it
    // (QC-h1-11: not the marker's one pixel).
    const item = el.parentElement ?? el;
    const io = new IntersectionObserver(
      (entries) => {
        inView = entries.some((e) => e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= 0.5 * (e.rootBounds?.height ?? window.innerHeight)));
        check();
      },
      { threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    const stop = () => {
      io.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
    io.observe(item);
    document.addEventListener('visibilitychange', check);
    return stop;
  }, [kind, id, episode]);
  // Out of the item's layout (no offsets: it stays where it would have been, at the item's top).
  return <span ref={ref} className="hall-seen" aria-hidden="true" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', pointerEvents: 'none' }} />;
}
