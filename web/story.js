// Draws a story from its beats: the Night Shift episodes and every drawn video. Code only, no generated footage.
export const W = 1080, H = 1920;
/** A letter that is in the second font file (app.css). */
export const OTHER = /[^\u0000-\u00ff\u2000-\u206f\u20ac\u2122\u2190-\u2193\u2212\u2713]/, FONT = '700 40px Inter';
/** Waits for the letters that these words need, before they are drawn or filmed. A page fetches a font file only when it shows a letter of it, and a drawing does not count. */
export const letters = (said) => Promise.resolve(document.fonts?.load?.(FONT, `a ${JSON.stringify(said)}`)).catch(() => undefined);
const S = 6, w = W / S, hh = H / S; // the pixel stage is 180 by 320
const NAVY = '#060b14', CY = '#24baff', AM = '#ffb45e', ICE = '#ecf3fc', MUT = '#96a8c0', IN = '#091221';
const RX = 20, RY = 84, N = 20, C = 7, FLOOR = RY + 17 * C, X0 = RX + 3 * C, INNER = 14 * C;
const rnd = (a, b) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return s - Math.floor(s); };
const ease = (t) => { const k = Math.max(0, Math.min(1, t)); return k * k * (3 - 2 * k); };
const seg = (t, a, b) => Math.max(0, Math.min(1, (t - a) / (b - a)));

/** The longest number the sign can carry. src/square/story.ts checks the same. */
export const COUNT_MAX = 12;
const F = {}; // 5 by 7 letters, one string of rows each
`A 01110 10001 10001 11111 10001 10001 10001|B 11110 10001 10001 11110 10001 10001 11110|C 01110 10001 10000 10000 10000 10001 01110|D 11110 10001 10001 10001 10001 10001 11110|E 11111 10000 10000 11110 10000 10000 11111|F 11111 10000 10000 11110 10000 10000 10000|G 01110 10001 10000 10111 10001 10001 01110|H 10001 10001 10001 11111 10001 10001 10001|I 01110 00100 00100 00100 00100 00100 01110|J 00111 00010 00010 00010 00010 10010 01100|K 10001 10010 10100 11000 10100 10010 10001|L 10000 10000 10000 10000 10000 10000 11111|M 10001 11011 10101 10101 10001 10001 10001|N 10001 11001 10101 10011 10001 10001 10001|O 01110 10001 10001 10001 10001 10001 01110|P 11110 10001 10001 11110 10000 10000 10000|Q 01110 10001 10001 10001 10101 10010 01101|R 11110 10001 10001 11110 10100 10010 10001|S 01111 10000 10000 01110 00001 00001 11110|T 11111 00100 00100 00100 00100 00100 00100|U 10001 10001 10001 10001 10001 10001 01110|V 10001 10001 10001 10001 10001 01010 00100|W 10001 10001 10001 10101 10101 11011 10001|X 10001 10001 01010 00100 01010 10001 10001|Y 10001 10001 01010 00100 00100 00100 00100|Z 11111 00001 00010 00100 01000 10000 11111|0 01110 10001 10011 10101 11001 10001 01110|1 00100 01100 00100 00100 00100 00100 01110|2 01110 10001 00001 00110 01000 10000 11111|3 11110 00001 00001 01110 00001 00001 11110|4 00010 00110 01010 10010 11111 00010 00010|5 11111 10000 11110 00001 00001 10001 01110|6 00110 01000 10000 11110 10001 10001 01110|7 11111 00001 00010 00100 01000 01000 01000|8 01110 10001 10001 01110 10001 10001 01110|9 01110 10001 10001 01111 00001 00010 01100|$ 00100 01111 10100 01110 00101 11110 00100|% 11001 11010 00010 00100 01000 01011 10011|. 00000 00000 00000 00000 00000 01100 01100|, 00000 00000 00000 00000 01100 00100 01000|: 00000 01100 01100 00000 01100 01100 00000|! 00100 00100 00100 00100 00100 00000 00100|? 01110 10001 00001 00110 00100 00000 00100|- 00000 00000 00000 11111 00000 00000 00000|+ 00000 00100 00100 11111 00100 00100 00000|/ 00001 00010 00010 00100 01000 01000 10000|# 01010 01010 11111 01010 11111 01010 01010|& 01100 10010 10100 01000 10101 10010 01101`.split('|').forEach((l) => { const [k, ...rows] = l.split(' '); F[k] = rows; });
/** The blocks that spell a word, bottom row first, so it is built from the ground. */
function sign(text) {
  // The whole word, always. A long one gets smaller blocks: a number with its last digits missing is another number.
  const s = String(text).toUpperCase(), fit = (INNER - 24) / Math.max(1, s.length * 6 - 1), c = fit < 2 ? fit : Math.min(4, Math.floor(fit)), out = [], width = (s.length * 6 - 1) * c, x0 = Math.round(X0 + INNER - 6 - width), y0 = FLOOR - 7 * c - 10;
  [...s].forEach((ch, k) => (F[ch] ?? (ch === ' ' ? [] : F['?'])).forEach((row, j) => [...row].forEach((b, i) => { if (b === '1') out.push([x0 + k * 6 * c + i * c, y0 + j * c]); })));
  return { blocks: out.sort((a, b) => b[1] - a[1] || a[0] - b[0]), c };
}

/** One worker. `u` is the size of its pixel, `x` its left edge, `y` the floor. Used here and inside the Square. */
export function drawWorker(g, x, y, u, t, o) {
  const { mood = 'idle', face = 1, hammer = false, col = CY, need = AM, eye = NAVY, ice = ICE, muted = MUT } = o;
  const hop = mood === 'happy' ? Math.floor(Math.abs(Math.sin(t * 7)) * 7) : mood === 'walk' ? Math.floor(Math.abs(Math.sin(t * 12)) * 2) : 0;
  const box = (c, a, b, d, e) => { g.fillStyle = c; g.fillRect(x + a * u, y - (hop + b) * u, d * u, e * u); };
  box(col, 1, 20, 16, 16);
  box(col, 0, 19, 18, 14);
  box(col, 8, 24, 2, 4);
  box(mood === 'wait' ? need : ice, 7, 26, 4, 3);
  const ex = 4 + (face > 0 ? 2 : 0), blink = t % 2.6 < 0.12;
  for (const e of [ex, ex + 6]) mood === 'sad' ? box(eye, e, 13, 3, 2) : blink ? box(eye, e, 13, 3, 1) : box(eye, e, 15, 3, 4);
  if (mood === 'happy') box(eye, ex + 2, 9, 5, 1);
  const a = mood === 'walk' ? Math.floor(Math.sin(t * 12) * 2) : 0, tap = mood === 'wait' && (t * 3) % 1 < 0.5 ? 1 : 0;
  box(col, 3, 4, 3, 4 - Math.max(0, a));
  box(col, 12, 4, 3, 4 - Math.max(0, -a) - tap);
  if (hammer) {
    const k = Math.floor(Math.sin(t * 16) * 3), hx = face > 0 ? 18 : -5, hy = 12 - k;
    box(muted, hx, hy, 5, 2);
    box(ice, hx + (face > 0 ? 4 : -1), hy + 2, 3, 6);
  }
}

const cells = [];
for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) if (Math.min(i, j, N - 1 - i, N - 1 - j) < 3) cells.push({ i, j, p: rnd(i + 3, j + 5), pos: (j < 3 ? i : i > 16 ? 20 + j : j > 16 ? 40 + 19 - i : 60 + 19 - j) / 80 });
const stars = Array.from({ length: 80 }, (_, i) => [Math.floor(rnd(i, 1) * w), Math.floor(rnd(i, 2) * hh), rnd(i, 3)]).filter(([x, y]) => !(x > RX && x < RX + 140 && y > RY && y < RY + 140));

export const length = (beats) => beats.reduce((n, b) => n + Number(b.secs || 3), 0);
/** Draws second `t`. `o`: title above, foot below, options for the vote, scale of time already applied by the caller. */
export function drawStory(g, beats, t, o = {}) {
  let at = 0, k = 0;
  const total = length(beats);
  t = Math.min(t, total - 0.001);
  while (k < beats.length - 1 && t >= at + Number(beats[k].secs)) at += Number(beats[k++].secs);
  const b = beats[k], q = t - at, dur = Number(b.secs), good = b.act === 'happy' || (b.act === 'vote'), wait = b.act === 'wait', rew = b.act === 'rewind';
  const built = [...beats.slice(0, k)].reverse().find((x) => x.act === 'build' || x.act === 'rewind'), standing = built?.act === 'build' ? built.text : null, undone = [...beats.slice(0, k)].reverse().find((x) => x.act === 'build')?.text;
  g.save();
  g.imageSmoothingEnabled = false;
  g.fillStyle = NAVY;
  g.fillRect(0, 0, W, H);
  const gr = g.createLinearGradient(0, 0, 0, H * 0.7);
  gr.addColorStop(0, '#0d1e38');
  gr.addColorStop(1, 'rgba(6,11,20,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, W, H);
  g.scale(S, S);
  for (const [x, y, p] of stars) { g.fillStyle = `rgba(236,243,252,${0.15 + 0.4 * Math.abs(Math.sin(t * 1.3 + p * 9)) * p})`; g.fillRect(x, y, 1, 1); }
  for (const c of cells) {
    const head = (((t * (rew ? -1.4 : 0.22)) % 1) + 1) % 1, d = (((head - c.pos) % 1) + 1) % 1, wave = Math.max(0, 1 - d * 3), base = c.p > 0.45 ? 0.2 : 0.62;
    g.globalAlpha = wait ? Math.min(1, base + 0.3) * (0.62 + 0.3 * Math.abs(Math.sin(t * 3))) : Math.min(1, base + (good ? 0.3 : 0) + 0.42 * wave) * 0.85;
    g.fillStyle = wait ? AM : CY;
    g.fillRect(RX + c.i * C, RY + c.j * C, 6, 6);
  }
  g.globalAlpha = 1;
  g.fillStyle = IN;
  g.fillRect(X0, RY + 3 * C, INNER - 1, INNER - 1);
  const word = (text, part, col, shake) => {
    const { blocks, c } = sign(text), gap = c < 2 ? c * 0.15 : 1;
    blocks.slice(0, Math.round(blocks.length * part)).forEach(([x, y]) => { g.fillStyle = col; g.fillRect(x + (shake ? Math.round(Math.sin(t * 60) * 2) : 0), y, c - gap, c - gap); });
  };
  const at0 = X0 + 5;
  if (b.act === 'walk') drawWorker(g, X0 + ease(q / 1.1) * 40 - 14 + 14 * ease(q / 1.1), FLOOR, 1, t, { mood: q < 1.1 ? 'walk' : 'idle' });
  else if (b.act === 'ask') drawWorker(g, X0 + 36, FLOOR, 1, t, {});
  else if (wait) {
    drawWorker(g, X0 + 26, FLOOR, 1, t, { mood: 'wait' });
    const cx = X0 + 74, cy = RY + 60, sp = q * q * 2.2;
    g.strokeStyle = AM; g.lineWidth = 2; g.beginPath(); g.arc(cx, cy, 13, 0, 7); g.stroke();
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + 6 * Math.sin(sp / 12), cy - 6 * Math.cos(sp / 12)); g.stroke();
    g.strokeStyle = ICE; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + 9 * Math.sin(sp), cy - 9 * Math.cos(sp)); g.stroke();
  } else if (b.act === 'build') {
    const e = ease(seg(q, 0.3, Math.max(0.8, dur - 0.7)));
    word(b.text, e, CY);
    drawWorker(g, at0, FLOOR, 1, t, { hammer: e < 1 && q > 0.3 });
  } else if (b.act === 'wrong') {
    if (standing) word(standing, 1, AM, q < 0.6);
    drawWorker(g, at0, FLOOR, 1, t, { mood: 'sad' });
  } else if (rew) {
    if (undone) word(undone, 1 - ease(seg(q, 0.2, dur - 0.4)), AM);
    drawWorker(g, at0, FLOOR, 1, t, { mood: 'walk', face: -1 });
    for (let i = 0; i < 4; i++) { const y = RY + Math.floor(rnd(Math.floor(t * 20), i) * 140); g.fillStyle = 'rgba(36,186,255,.16)'; g.fillRect(0, y, w, 2); }
  } else if (b.act === 'happy') {
    if (standing) word(standing, 1, CY);
    drawWorker(g, standing ? at0 : X0 + 40, FLOOR, 1, t, { mood: 'happy' });
  } else if (b.act === 'count') {
    const n = parseFloat(String(b.text).replace(/[^\d.]/g, '')), dec = (String(b.text).split('.')[1] ?? '').replace(/\D/g, '').length, e = ease(seg(q, 0.2, dur * 0.6));
    word(Number.isFinite(n) && e < 1 ? String(b.text).replace(/[\d,.]*\d/, (n * e).toFixed(dec)) : b.text, 1, CY);
    drawWorker(g, at0, FLOOR, 1, t, { mood: e >= 1 ? 'happy' : 'idle' });
  } else drawWorker(g, X0 + 40, FLOOR, 1, t, { face: Math.sin(t * 1.6) > 0 ? 1 : -1 });
  g.restore();

  const font = (px, wt) => `${wt} ${px}px Inter, "Segoe UI", sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const fitText = (s, y, px, wt, col, a, max = 960) => {
    g.font = font(px, wt);
    const m = g.measureText(s).width;
    if (m > max) g.font = font(Math.floor(px * max / m), wt);
    g.globalAlpha = a;
    g.fillStyle = col;
    g.fillText(s, W / 2, y);
    g.globalAlpha = 1;
  };
  if (o.title) fitText(o.title.toUpperCase(), 215, 34, 700, MUT, 1);
  const a = ease(q / 0.22), dy = (1 - a) * 22;
  fitText(b.line, 335 + dy, b.act === 'vote' ? 70 : 76, 760, b.act === 'wrong' ? AM : ICE, a);
  if (b.small) fitText(b.small, 427 + dy, 42, 520, MUT, a);
  if (b.act === 'ask' && b.text) {
    const e = ease(seg(q, 0.2, 0.5));
    g.font = font(45, 740);
    const m = Math.min(620, g.measureText(b.text).width + 70), x1 = 850, x0 = x1 - m;
    g.globalAlpha = e;
    g.fillStyle = ICE;
    g.beginPath(); g.roundRect(x0, 712, m, 124, 26); g.fill();
    g.beginPath(); g.moveTo(x0 + 40, 832); g.lineTo(x0 + 95, 832); g.lineTo(x0 + 30, 880); g.fill();
    g.fillStyle = NAVY;
    g.fillText(b.text, x0 + m / 2, 775, m - 40);
    g.globalAlpha = 1;
  }
  if (b.act === 'wrong' && b.text) {
    const e = ease(seg(q, 0.4, 0.8));
    g.font = font(38, 740);
    const m = Math.min(660, g.measureText(b.text).width + 60), y = 634 - (1 - e) * 90;
    g.globalAlpha = e;
    g.fillStyle = AM;
    g.beginPath(); g.roundRect(W / 2 - m / 2, y, m, 60, 18); g.fill();
    g.fillStyle = NAVY;
    g.fillText(b.text, W / 2, y + 31, m - 30);
    g.globalAlpha = 1;
  }
  if (b.act === 'vote' && o.options) o.options.forEach((x, i) => {
    const e = ease(seg(q, 0.4 + i * 0.35, 0.8 + i * 0.35)), y = 640 + i * 128;
    g.globalAlpha = e;
    g.fillStyle = '#122e50'; g.strokeStyle = CY; g.lineWidth = 4;
    g.beginPath(); g.roundRect(262, y, 556, 104, 24); g.fill(); g.stroke();
    g.font = font(50, 800); g.fillStyle = CY; g.fillText('AB'[i], 316, y + 54);
    g.textAlign = 'left'; g.font = font(37, 640); g.fillStyle = ICE; g.fillText(x.label, 364, y + 54, 430);
    g.textAlign = 'center';
    g.globalAlpha = 1;
  });
  if (o.foot) fitText(o.foot, 1412, 32, 500, MUT, 1, 900);
}

/** The moment that says most, for a still picture. */
export function telling(beats) {
  const i = Math.max(0, beats.findIndex((b) => b.act === 'wrong' || b.act === 'count' || b.act === 'build'));
  return length(beats.slice(0, i)) + Math.min(beats[i].secs - 0.1, 2.4);
}
/** A canvas that plays a story. With a recording, the story stretches to fit the voice. */
export function player(story) {
  const c = document.createElement('canvas'), g = c.getContext('2d');
  c.width = W; c.height = H; c.className = 'story';
  c.setAttribute('role', 'img');
  let from = null, at = 0, raf = 0, audio = null;
  const total = () => length(story.beats), secs = () => (audio?.duration > 0 && Number.isFinite(audio.duration) ? audio.duration + 0.4 : total());
  const draw = () => drawStory(g, story.beats, at === 0 && from === null ? telling(story.beats) : at * total() / secs(), story);
  const api = {
    el: c, onstate: () => undefined,
    get playing() { return from !== null; },
    get secs() { return secs(); },
    get at() { return at; },
    set(s) { Object.assign(story, s); if (from === null) { draw(); if (OTHER.test(JSON.stringify(story.beats))) void letters(story).then(() => { if (from === null) draw(); }); } },
    voice(url) { audio = url ? new Audio(url) : null; if (audio) { audio.preload = 'auto'; audio.onloadedmetadata = () => { if (!Number.isFinite(audio.duration)) { audio.currentTime = 1e7; audio.ondurationchange = () => { if (Number.isFinite(audio.duration)) { audio.currentTime = 0; audio.ondurationchange = null; } }; } }; } },
    seek(s) { at = Math.max(0, Math.min(secs(), s)); if (from !== null) from = performance.now() - at * 1000; draw(); },
    play() {
      if (at >= secs() - 0.05) at = 0;
      from = performance.now() - at * 1000;
      if (audio) { audio.currentTime = at; void audio.play().catch(() => undefined); }
      const step = (n) => {
        if (from === null) return;
        at = (n - from) / 1000;
        if (at >= secs()) { at = secs(); draw(); return api.pause(); }
        draw();
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
      api.onstate();
    },
    pause() { from = null; cancelAnimationFrame(raf); audio?.pause(); draw(); api.onstate(); },
    toggle() { api.playing ? api.pause() : api.play(); },
    /** Records the finished video in real time, with the voice. MP4 where the browser can, which X needs. */
    async record(progress) {
      await letters(story);
      const types = ['video/mp4;codecs=avc1.4D0028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
      const type = types.find((x) => window.MediaRecorder?.isTypeSupported(x));
      if (!type) throw new Error('This browser cannot save video. Use Chrome or Edge on a computer.');
      api.pause();
      const stream = c.captureStream(30), ctx = new AudioContext(), out = ctx.createMediaStreamDestination();
      let src = null, len = total();
      // A silent track keeps players and X happy when there is no voice.
      const hush = ctx.createGain(); hush.gain.value = 0; const osc = ctx.createOscillator(); osc.connect(hush).connect(out); osc.start();
      if (audio) {
        const buf = await ctx.decodeAudioData(await (await fetch(audio.src)).arrayBuffer());
        src = ctx.createBufferSource(); src.buffer = buf; src.connect(out); len = buf.duration + 0.4;
      }
      stream.addTrack(out.stream.getAudioTracks()[0]);
      const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 160_000 }), parts = [];
      rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
      const done = new Promise((ok, no) => { rec.onstop = ok; rec.onerror = () => no(new Error('The recording failed.')); });
      drawStory(g, story.beats, 0, story);
      rec.start(1000);
      src?.start();
      const t0 = performance.now();
      await new Promise((ok) => {
        // A timer, not animation frames: those stop when the tab is in the background.
        const iv = setInterval(() => {
          const t = (performance.now() - t0) / 1000;
          drawStory(g, story.beats, Math.min(t, len) * total() / len, story);
          progress?.(Math.min(1, t / len));
          if (t >= len) { clearInterval(iv); ok(); }
        }, 1000 / 30);
      });
      rec.stop();
      await done;
      await ctx.close();
      return new Blob(parts, { type: type.split(';')[0] });
    },
  };
  void letters(story).then(draw);
  draw();
  return api;
}

/** Records the owner's voice. */
export async function recorder(onlevel) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Recording needs the private https address, or this computer itself.');
  const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch(() => { throw new Error('Your browser did not allow the microphone.'); });
  const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((x) => MediaRecorder.isTypeSupported(x)), r = new MediaRecorder(s, type ? { mimeType: type } : {}), parts = [];
  const ctx = new AudioContext(), an = ctx.createAnalyser(), data = new Uint8Array(256);
  an.fftSize = 512;
  ctx.createMediaStreamSource(s).connect(an);
  const iv = setInterval(() => { an.getByteTimeDomainData(data); let m = 0; for (const v of data) m = Math.max(m, Math.abs(v - 128)); onlevel?.(m / 128); }, 60);
  r.ondataavailable = (e) => e.data.size && parts.push(e.data);
  r.start(500);
  return () => new Promise((ok) => {
    r.onstop = () => { clearInterval(iv); s.getTracks().forEach((t) => t.stop()); void ctx.close(); ok(new Blob(parts, { type: (r.mimeType || 'audio/webm').split(';')[0] })); };
    r.stop();
  });
}
/** `at.rev` is the version the owner was speaking over, `at.takes` the recording and video that were there. If either changed meanwhile it is refused, unless the owner saw that and said `keep`. */
export async function upload(owner, role, blob, at = {}) {
  const r = await fetch(`/api/upload?${new URLSearchParams({ for: owner, role, ...(at.rev ? { rev: at.rev } : {}), ...(at.takes !== undefined ? { takes: at.takes } : {}), ...(at.keep ? { keep: '1' } : {}) })}`, { method: 'POST', headers: { 'content-type': blob.type }, body: blob }), j = await r.json().catch(() => ({}));
  if (r.status === 401) window.dispatchEvent(new Event('unpaired'));
  if (!r.ok) throw Object.assign(new Error(j.error ?? 'The upload failed.'), { status: r.status });
  return j;
}
