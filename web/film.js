// Cuts a short loop without sound out of a film, here in the browser: it is played once and drawn again, smaller. So nothing of the file it came from goes along, neither its sound nor what a program wrote into it.

/** How long a loop is where the film allows it, and the least that is one. */
export const SECS = 12, LEAST = 3;
const MOST = 2_000_000, SIDE = 960;
/** The piece of a film that is taken, in its own pixels, and how large it is drawn. `shape`: the cut that is wanted, or null for all of it. `middle`: where between its two ends it lies, from 0 to 1. Nothing is ever made larger than it was. */
export function piece(vw, vh, shape, middle = 0.5) {
  const want = shape ? shape.w / shape.h : vw / vh, wide = vw / vh > want, w = wide ? vh * want : vw, hh = wide ? vh : vw / want, f = Math.min(1, shape ? shape.h / hh : SIDE / Math.max(vw, vh)), even = (n) => Math.max(2, Math.round((n * f) / 2) * 2);
  // H.264 wants even numbers.
  return { x: (vw - w) * middle, y: (vh - hh) * middle, w, h: hh, out: [even(w), even(hh)], moves: wide && vw - w > 1 ? 'x' : vh - hh > 1 ? 'y' : null };
}
// Both say H.264. A browser that only says "MP4" may put something else in it.
const TYPES = ['video/mp4;codecs=avc1.4D0028', 'video/mp4;codecs=avc1.42E01F'], CANNOT = 'This browser cannot play that film. Save it as MP4 first.';
const once = (el, ok, signal) => new Promise((yes, no) => {
  const heard = new AbortController(), on = { signal: heard.signal }, end = (f, x) => { clearTimeout(t); heard.abort(); f(x); }, t = setTimeout(() => end(no, new Error(CANNOT)), 15_000);
  el.addEventListener(ok, () => end(yes), on);
  el.addEventListener('error', () => end(no, new Error(CANNOT)), on);
  signal?.addEventListener('abort', () => end(no, signal.reason), on);
});
/** Until a picture of the film is really on the screen. A tab in the back gets none, and does not wait for it. */
const shown = (video) => new Promise((ok) => { video.requestVideoFrameCallback ? (video.requestVideoFrameCallback(ok), setTimeout(ok, 1000)) : ok(); });

/** From where the film stands now, and there it stands again afterwards. `at`: the shape and the middle. `progress` hears how far it is, from 0 to 1. `signal` ends it. */
export async function cut(video, at, progress, signal) {
  const type = TYPES.find((x) => window.MediaRecorder?.isTypeSupported(x)), from = video.currentTime, secs = Math.min(SECS, video.duration - from), SHORT = `Let the film stand at least ${LEAST} seconds before its end.`;
  if (!type) throw new Error('This browser cannot save MP4. Use Chrome or Edge on a computer.');
  if (!(secs >= LEAST)) throw new Error(SHORT);
  const p = piece(video.videoWidth, video.videoHeight, at?.shape ?? null, at?.middle), c = document.createElement('canvas'), g = c.getContext('2d'), draw = () => g.drawImage(video, p.x, p.y, p.w, p.h, 0, 0, c.width, c.height);
  [c.width, c.height] = p.out;
  let still = null;
  try {
    // A lively film may come out too large. Then once more, with less.
    for (const bits of [1_050_000, 550_000]) {
      video.pause();
      video.muted = true;
      video.playbackRate = 1;
      if (video.currentTime !== from) video.currentTime = from;
      // Also when the owner jumped there a moment ago: until it has arrived there is nothing to draw, or the place before.
      if (video.seeking) await once(video, 'seeked', signal);
      await video.play();
      await shown(video);
      signal?.throwIfAborted();
      draw();
      still ??= new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
      const rec = new MediaRecorder(c.captureStream(30), { mimeType: type, videoBitsPerSecond: bits }), parts = [], done = new Promise((ok, no) => { rec.onstop = ok; rec.onerror = () => no(new Error('Making the loop failed. Try again.')); });
      rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
      rec.start(1000);
      const t0 = performance.now(), begin = video.currentTime;
      let took = 0;
      try {
        await new Promise((ok, no) => {
          const iv = setInterval(() => {
            draw();
            took = (performance.now() - t0) / 1000;
            // One that does not say how long it is may be over sooner.
            const played = video.currentTime - begin, over = video.ended || took >= secs;
            progress?.(Math.min(1, took / secs));
            const why = signal?.aborted ? signal.reason : document.hidden || (took > 2 && played < took / 2) || (over && played < took * 0.85) ? new Error('The film stopped or ran slowly while the loop was made. Keep this tab in front, and try again.') : over && took < LEAST - 0.1 ? new Error(SHORT) : null;
            if (!why && !over) return;
            clearInterval(iv);
            why ? no(why) : ok();
          }, 1000 / 30);
        });
      } finally {
        if (rec.state !== 'inactive') rec.stop();
        video.pause();
      }
      await done;
      const film = new Blob(parts, { type: 'video/mp4' });
      if (film.size <= MOST) return { film, still: await still, secs: took };
    }
    throw new Error('It came out larger than 2 MB. Choose a calmer part of the film.');
  } finally {
    // The next press takes the same part, not the one behind it.
    video.pause();
    video.currentTime = from;
  }
}
/** A file as the server takes it along with other words. */
export const as64 = async (blob) => { const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let n = 0; n < b.length; n += 30_000) s += String.fromCharCode(...b.subarray(n, n + 30_000)); return btoa(s); };
