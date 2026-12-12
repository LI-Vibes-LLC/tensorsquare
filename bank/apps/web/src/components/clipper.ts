// The clipper (H, docs/capture.md) and the capture page share this message contract (CQ399-2): the clipper runs on the
// page being captured, as a bookmarklet, and opens the capture page; the page, once it is showing (after signing in,
// however long that takes: QC399-6), says it is ready, and the clipper sends the text then. The page acknowledges it.

export const CLIP_LIMIT = 1_000_000;
export const CLIP_READY = 'tensorbank-capture-ready';
export const CLIP_RECEIVED = 'tensorbank-capture-received';
export const CLIP_TYPE = 'tensorbank-capture';

/** What the clipper sends: the text (cut to the limit) and how long it was. */
export interface ClipMessage {
  type: typeof CLIP_TYPE;
  text: string;
  length: number;
}

/**
 * The clipper's program, run on the captured page. Self-contained (it is serialised as it is, with its constants
 * passed in): the selection, or the whole page's text; sent when the capture page says it is ready, and every half
 * second for 20 seconds meanwhile, until it acknowledges.
 */
function clip(origin: string, base: string, limit: number, ready: string, received: string, type: string): void {
  const selected = String(getSelection());
  const full = selected || document.body.innerText || '';
  const text = full.slice(0, limit);
  const w = window.open(`${origin}${base}/capture?clip=1&title=${encodeURIComponent(document.title)}&url=${encodeURIComponent(location.href)}`, 'tbcapture', 'width=720,height=820');
  let done = false;
  const send = () => {
    if (w && !w.closed && !done) w.postMessage({ type, text, length: full.length }, origin);
  };
  let n = 0;
  const timer = setInterval(() => {
    if (!w || w.closed || done || ++n > 40) {
      clearInterval(timer);
      return;
    }
    send();
  }, 500);
  addEventListener('message', (e: MessageEvent) => {
    if (e.origin !== origin) return;
    if (e.data === ready) send();
    if (e.data === received) {
      done = true;
      clearInterval(timer);
    }
  });
}

/** The bookmarklet for this bank: the program above, with its constants. */
export function bookmarklet(origin: string, base = ''): string { // TensorSquare fork (docs/fork-ledger.md): the capture page's path under /bank
  const args = [origin, base, CLIP_LIMIT, CLIP_READY, CLIP_RECEIVED, CLIP_TYPE].map((a) => JSON.stringify(a)).join(',');
  // A javascript: address is URL-decoded before it runs: a % in the program is written as its escape.
  return `javascript:(${clip.toString()})(${args})`.replace(/%/g, '%25');
}
