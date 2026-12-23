// Draws a silent feedback video: up to three ideas, each shown as it is today and as it could be.
// One picture for any second, so a preview and the finished file are the same. Used by kit.py here and by the Square.
export const W = 1920, H = 1080, FPS = 30;
/** The part of it that shows an app, and the box every picture is fitted into, whatever its shape. */
const SCREEN = 905, CAPTION = 985, LEAD = 0.75, FADE = 0.24, TRAVEL = 0.7;
const INK = '#f7f8fa', SOFT = '#8d9099', FONT = 'Inter, "Segoe UI", sans-serif', MONO = '"JetBrains Mono", "Cascadia Mono", Consolas, monospace';
const PILLS = { Today: ['#ff8f8f', '#351417', '#5a2226'], Settings: ['#a9bcff', '#18213c', '#2b3a66'] };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), ease = (t) => { const k = clamp(t, 0, 1); return k * k * k * (k * (6 * k - 15) + 10); }, mix = (a, b, k) => a + (b - a) * k;
export const BOX = [1440, (1440 * SCREEN) / W];
/** Where a picture of this size lies in the box: all of it, as large as it goes, in the middle, never stretched. */
export function fit([bw, bh], [w, h]) {
  const k = Math.min(bw / w, bh / h);
  return { x: (bw - w * k) / 2, y: (bh - h * k) / 2, w: w * k, h: h * k };
}
const words = (s) => String(s ?? '').replace(/\*\*/g, '').trim().split(/\s+/).filter(Boolean).length;

/** Every second of it, in order: cards, beats and the close, each with when it begins. */
export function timeline(pack) {
  const out = [];
  let at = 0, last = null;
  const put = (s) => { out.push({ ...s, at }); at += s.secs; };
  pack.ideas.forEach((idea, i) => {
    put({ kind: 'card', secs: idea.secs ?? 1.7, eyebrow: idea.eyebrow ?? (pack.ideas.length > 1 || pack.numbered ? `Idea ${i + 1}${i ? '  ·  separate' : ''}` : 'One idea'), title: idea.title });
    for (const b of idea.beats) {
      // The pointer starts where it was left. A new idea starts it at rest, out of the way.
      const from = last && last.idea === i ? last.p : [pack.shot[0] * 0.62, pack.shot[1] * 0.8];
      put({ kind: 'beat', idea: i, ...b, from, cam: camera(pack, b), was: last && last.idea === i ? last.cam : whole(pack) });
      last = { idea: i, p: (b.steps ?? []).reduce((p, s) => [s.x, s.y], from), cam: camera(pack, b) };
    }
  });
  put({ kind: 'close', secs: pack.close?.secs ?? 3.6, ...pack.close });
  return { parts: out, secs: at };
}
const whole = (pack) => ({ x: pack.shot[0] / 2, y: pack.shot[1] / 2, w: Math.max(pack.shot[0], pack.shot[1] * W / SCREEN) });
/** What the picture shows: a box around `look` if it is given, else around what is pressed. Never closer than reads well. */
function camera(pack, b) {
  if (b.look === 'all') return whole(pack);
  const f = fit(pack.shot, b.size ?? pack.shot), pts = b.look ? [[b.look[0], b.look[1]], [b.look[0] + b.look[2], b.look[1] + b.look[3]]] : (b.steps ?? []).map((s) => [s.x, s.y]);
  if (!pts.length) return whole(pack);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), pad = b.look ? 1.08 : 1;
  const w = clamp(Math.max((x1 - x0) * pad, (y1 - y0) * pad * W / SCREEN, b.look ? 0 : Math.max(f.w * 0.62, f.h * 0.46 * W / SCREEN)), f.w * 0.3, whole(pack).w), hh = w * SCREEN / W;
  // Not past the edge of the picture, where it is larger than what is seen of it.
  const inside = (c, half, at, size) => (half * 2 >= size ? at + size / 2 : clamp(c, at + half, at + size - half));
  return { w, x: inside((x0 + x1) / 2, w / 2, f.x, f.w), y: inside((y0 + y1) / 2, hh / 2, f.y, f.h) };
}

/** Draws second `t`. `img` gives the picture for a name. */
export function draw(g, pack, t, img, tl = timeline(pack)) {
  const time = clamp(t, 0, tl.secs - 0.001), s = tl.parts.findLast((p) => time >= p.at), q = time - s.at, a = Math.min(ease(q / FADE), ease((s.secs - q) / FADE));
  g.save();
  g.globalAlpha = 1;
  g.fillStyle = '#020306';
  g.fillRect(0, 0, W, H);
  glow(g, s.kind === 'beat' ? 0.35 : 0.9);
  if (s.kind === 'card') card(g, s, a);
  else if (s.kind === 'close') close(g, pack, s, ease(q / FADE));
  else beat(g, s, q, a, tl, img);
  g.restore();
}
function glow(g, k) {
  const r = g.createRadialGradient(W / 2, H * 0.36, 0, W / 2, H * 0.36, 820);
  r.addColorStop(0, `rgba(28,62,150,${0.42 * k})`);
  r.addColorStop(0.55, `rgba(14,30,80,${0.2 * k})`);
  r.addColorStop(1, 'rgba(2,3,6,0)');
  g.fillStyle = r;
  g.fillRect(0, 0, W, H);
}
const font = (px, wt, f = FONT) => `${wt} ${px}px ${f}`;
function line(g, text, y, px, wt, col, f, max = W * 0.86) {
  g.font = font(px, wt, f);
  const m = g.measureText(text).width;
  if (m > max) g.font = font(px * max / m, wt, f);
  g.fillStyle = col;
  g.fillText(text, W / 2, y);
}
function card(g, s, a) {
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.globalAlpha = a;
  const up = (1 - a) * 14;
  line(g, s.eyebrow, 446 + up, 40, 600, '#8c9cff');
  line(g, s.title[0], 540 + up, 92, 750, INK);
  if (s.title[1]) line(g, s.title[1], 634 + up, 92, 750, '#9a9ca3');
}
function close(g, pack, s, a) {
  const bugs = pack.ideas.every((i) => i.eyebrow === 'Bug'), n = ['', 'One idea.', 'Two separate ideas.', 'Three separate ideas.'][pack.ideas.length];
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.globalAlpha = a;
  line(g, s.line?.[0] ?? (!bugs ? n : pack.ideas.length > 1 ? 'Small bugs.' : 'One small bug.'), 418, 92, 750, INK);
  line(g, s.line?.[1] ?? (bugs ? 'Happy to fix it.' : pack.ideas.length > 1 ? 'Take any one.' : 'Yours if you want it.'), 512, 92, 750, '#9a9ca3');
  line(g, `Proposed for ${pack.app}`, 618, 42, 600, '#c9ccd3');
  const refs = pack.ideas.filter((i) => i.refs?.length).map((i) => `${i.name}: ${i.refs.join(', ')}`).join('   ·   ');
  if (refs) line(g, refs, 714, 27, 500, '#7f848f', MONO);
}
function beat(g, s, q, a, tl, img) {
  const move = ease((q - 0.1) / TRAVEL), c = { x: mix(s.was.x, s.cam.x, move), y: mix(s.was.y, s.cam.y, move), w: Math.exp(mix(Math.log(s.was.w), Math.log(s.cam.w), move)) };
  // Beats of one idea run into each other. Only its first and last touch a card.
  const k = tl.parts.indexOf(s), first = tl.parts[k - 1]?.kind !== 'beat', end = tl.parts[k + 1]?.kind !== 'beat', whole_ = Math.min(first ? ease(q / FADE) : 1, end ? ease((s.secs - q) / FADE) : 1);
  const z = W / c.w, at = (x, y) => [(x - c.x) * z + W / 2, (y - c.y) * z + SCREEN / 2];
  const steps = s.steps ?? [], done = steps.filter((x) => q >= x.at), now = done.at(-1), then = done.at(-2);
  g.save();
  g.globalAlpha = whole_;
  g.imageSmoothingQuality = 'high';
  const lies = (name) => { const p = name && img(name); return p ? { p, ...fit(s.box, [p.naturalWidth || p.width, p.naturalHeight || p.height]) } : null; };
  const put = (f, alpha) => {
    if (!f) return;
    const [x, y] = at(f.x, f.y);
    g.globalAlpha = whole_ * alpha;
    g.drawImage(f.p, x, y, f.w * z, f.h * z);
  };
  const before = steps.slice(0, Math.max(0, done.length - 1)).reduce((n, x) => x.to ?? n, s.shot), next = now?.to;
  // One that covers the other comes over it. Beside a narrower one the old picture has to go.
  const one = lies(before), two = lies(next), k2 = two ? ease((q - now.at) / 0.14) : 0, covers = !one || !two || (two.w > one.w - 2 && two.h > one.h - 2);
  put(one, covers ? 1 : 1 - k2);
  put(two, k2);
  g.restore();
  // The screen fades into the dark, so that the words below stand alone.
  for (const [y, h, up] of [[SCREEN - 130, 130, false], [0, 46, true]]) {
    const r = g.createLinearGradient(0, y, 0, y + h);
    r.addColorStop(up ? 1 : 0, 'rgba(2,3,6,0)');
    r.addColorStop(up ? 0 : 1, 'rgba(2,3,6,1)');
    g.fillStyle = r;
    g.fillRect(0, y, W, h);
  }
  g.fillStyle = '#020306';
  g.fillRect(0, SCREEN, W, H - SCREEN);
  pointer(g, s, q, steps, at, whole_);
  if (s.key) keycap(g, s, q, whole_);
  caption(g, s, a);
}
/** Glides from one press to the next and is there a moment early, as a hand is. */
function pointer(g, s, q, steps, at, alpha) {
  let p = s.from, press = 0, ring = null;
  for (const x of steps) {
    const go = Math.max(0, x.at - LEAD), k = ease((q - go) / (LEAD - 0.08)), bend = Math.sin(Math.PI * k) * Math.min(26, Math.hypot(x.x - p[0], x.y - p[1]) * 0.07);
    if (q < go) break;
    p = [mix(p[0], x.x, k), mix(p[1], x.y, k) - bend];
    if (x.do === 'move') continue;
    for (const t of x.do === 'double' ? [x.at, x.at + 0.16] : [x.at]) {
      const d = q - t;
      if (d > -0.07 && d < 0.1) press = 1 - Math.abs(d - 0.015) / 0.085;
      if (d >= 0 && d < 0.45) ring = d / 0.45;
    }
  }
  const [x, y] = at(...p), u = 1.75 * (1 - 0.14 * clamp(press, 0, 1));
  g.save();
  if (ring !== null) {
    g.globalAlpha = alpha * (1 - ring) * 0.9;
    g.strokeStyle = '#7f9bff';
    g.lineWidth = 3.5;
    g.beginPath();
    g.arc(x, y, 12 + 30 * ease(ring), 0, 7);
    g.stroke();
  }
  g.globalAlpha = alpha;
  g.translate(x, y);
  g.scale(u, u);
  g.shadowColor = 'rgba(0,0,0,.55)';
  g.shadowBlur = 9;
  g.shadowOffsetY = 3;
  const arrow = new Path2D('M0 0 L0 17.2 L4.1 13.5 L6.7 19.6 L9.6 18.4 L7 12.4 L12.4 12.2 Z');
  g.lineJoin = 'round';
  g.lineWidth = 2.6;
  g.strokeStyle = '#0b0c10';
  g.stroke(arrow);
  g.shadowColor = 'transparent';
  g.fillStyle = '#fff';
  g.fill(arrow);
  g.restore();
}
function keycap(g, s, q, alpha) {
  const k = Math.min(ease((q - 0.15) / 0.2), ease((s.secs - q) / 0.25));
  g.save();
  g.globalAlpha = alpha * k;
  g.font = font(34, 650);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const w = g.measureText(s.key).width + 48;
  g.fillStyle = 'rgba(24,27,36,.94)';
  g.strokeStyle = '#3a4050';
  g.lineWidth = 2;
  g.beginPath();
  g.roundRect(W / 2 - w / 2, 790, w, 66, 14);
  g.fill();
  g.stroke();
  g.fillStyle = INK;
  g.fillText(s.key, W / 2, 825);
  g.restore();
}
/** The first words in white, the rest quieter. That is how it is read with half an eye. */
function caption(g, s, a) {
  let px = 47;
  const runs = String(s.say).split('**').map((t, i) => [t, i % 2 === 1]).filter(([t]) => t), size = (p) => runs.reduce((n, [t, strong]) => { g.font = font(p, strong ? 700 : 600); return n + g.measureText(t).width; }, 0);
  g.font = font(30, 700);
  const pill = PILLS[s.pill], pw = pill ? g.measureText(s.pill).width + 40 : 0, gap = pill ? 22 : 0;
  while (size(px) + pw + gap > W * 0.9 && px > 30) px -= 1;
  let x = W / 2 - (size(px) + pw + gap) / 2;
  const y = CAPTION + (1 - a) * 10;
  g.globalAlpha = a;
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  if (pill) {
    g.fillStyle = pill[1];
    g.strokeStyle = pill[2];
    g.lineWidth = 2;
    g.beginPath();
    g.roundRect(x, y - 27, pw, 54, 13);
    g.fill();
    g.stroke();
    g.font = font(30, 700);
    g.fillStyle = pill[0];
    g.fillText(s.pill, x + 20, y + 1);
    x += pw + gap;
  }
  for (const [t, strong] of runs) {
    g.font = font(px, strong ? 700 : 600);
    g.fillStyle = strong ? INK : SOFT;
    g.fillText(t, x, y);
    x += g.measureText(t).width;
  }
}

/** Makes a pack ready to draw: every beat knows the box, and how large its own picture is. */
export const ready = (pack) => ({ ...pack, ideas: pack.ideas.map((i) => ({ ...i, beats: i.beats.map((b) => ({ ...b, box: pack.shot, size: b.size ?? pack.shot })) })) });
/** Every picture it needs. */
export const pictures = (pack) => [...new Set(pack.ideas.flatMap((i) => i.beats.flatMap((b) => [b.shot, ...(b.steps ?? []).map((s) => s.to)])).filter(Boolean))];

/** What would keep a maintainer from getting it in one look: which rule, in which idea and scene (counted from 0), how much it is and how much it may be. Every limit stands here and nowhere else. */
export function faults(pack) {
  const out = [], say = (kind, idea = null, beat = null, is = null, may = null) => out.push({ kind, idea, beat, is, may }), { secs } = timeline(ready(pack)), n = pack.ideas.length;
  if (n < 1 || n > 3) say('count');
  if (secs > 55) say('long', null, null, secs, 55);
  if (n === 3 && secs < 35) say('quick', null, null, secs, 35);
  pack.ideas.forEach((idea, i) => {
    const long = idea.beats.reduce((t, b) => t + b.secs, idea.secs ?? 1.7), first = idea.beats.findIndex((b) => b.pill === 'Today'), title = words(idea.title.join(' '));
    if (long > 24) say('large', i, null, long, 24);
    if (!idea.refs?.length) say('number', i);
    if (idea.refs?.some((r) => !/^#\d+$/.test(r))) say('refs', i);
    if (first > 0) say('order', i, first);
    if (!idea.beats.some((b) => b.pill !== 'Today' && b.pill !== 'Settings')) say('better', i);
    idea.beats.forEach((b, j) => {
      const w = words(b.say), least = 1.4 + w * 0.12;
      if (w > 9) say('words', i, j, w, 9);
      if (b.secs < least) say('brief', i, j, b.secs, least);
      if (b.pill === 'Today' && b.secs > 6) say('pain', i, j, b.secs, 6);
      for (const s of b.steps ?? []) if (s.at > b.secs - 0.5) say('late', i, j);
      for (const s of b.steps ?? []) if (s.x < 0 || s.y < 0 || s.x > pack.shot[0] || s.y > pack.shot[1]) say('outside', i, j);
    });
    if (title > 9) say('title', i, null, title, 9);
  });
  if (/\u2014/.test(JSON.stringify(pack))) say('dash');
  return out;
}
const SAYS = {
  count: () => 'one to three ideas, no more', long: (f) => `${f.is.toFixed(1)} seconds is too long. Cut it to ${f.may} or less`, quick: (f) => `${f.is.toFixed(1)} seconds is too quick for three ideas`, large: (f) => `${f.is.toFixed(1)} seconds. If it takes more than ${f.may}, it is not small enough`,
  number: () => 'no issue or discussion number. Find one, or open one first', refs: () => 'references are written as #1234', order: () => 'show how it is today first', better: () => 'it never shows the better way', words: (f) => `${f.is} words. Nine at most`, brief: () => 'too short to read',
  pain: () => 'the pain gets six seconds at most', late: () => 'the press comes too late to see what it does', outside: () => 'a press is outside the picture', title: () => 'the title is longer than nine words', dash: () => 'no em dashes',
};
/** The same as lines, for a kit without a page around it. The Square says it in its own words (src/square/packs.ts). */
export const problems = (pack) => faults(pack).map((f) => `${f.idea === null ? (f.kind === 'dash' ? 'Words' : 'Video') : `Idea ${f.idea + 1}${f.beat === null || f.kind === 'order' ? '' : `, beat ${f.beat + 1}`}`}: ${SAYS[f.kind](f)}`);
