// The Square itself: four sides of blocks, one block for each real thing, and the workers inside it. Plus the quiet scenes behind the page.
import { drawWorker } from './story.js';
import { css, still } from './ui.js';

const N = 20, THICK = 3;
const rnd = (a, b) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return s - Math.floor(s); };
const cells = [[], [], [], []];
for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
  const edge = Math.min(i, j, N - 1 - i, N - 1 - j);
  if (edge >= THICK) continue;
  const d = [j, N - 1 - i, N - 1 - j, i], k = d.indexOf(Math.min(...d)), u = k === 0 ? i : k === 1 ? j : k === 2 ? N - 1 - i : N - 1 - j;
  cells[k].push({ i, j, u, o: rnd(i + k * 7, j) });
}
const order = cells.map((a) => [...a].sort((p, q) => p.o - q.o));
export const PER_SIDE = order[1].length;
/** `fine`: how many points a drawing has for each one of the page. Soft light needs few. */
function fit(c, fine = Math.min(devicePixelRatio || 1, 2)) {
  const r = fine, w = c.clientWidth, hh = c.clientHeight;
  if (c.width !== Math.round(w * r) || c.height !== Math.round(hh * r)) { c.width = Math.round(w * r); c.height = Math.round(hh * r); }
  return [w, hh, r];
}

/** `model()` gives { sides: [[{ state: need|run|done, title, go }]], side, workers: [{ mood, title, go }] }. */
export class SquareView {
  constructor(canvas, model, tip) {
    this.c = canvas;
    this.x = canvas.getContext('2d');
    this.model = model;
    this.tip = tip;
    this.hot = null;
    /** Something else lies under the pointer now, so the picture is not true any more. */
    this.onhot = () => undefined;
    canvas.addEventListener('mousemove', (e) => { const was = this.hot; this.move(e); if (this.hot !== was) this.onhot(); });
    canvas.addEventListener('mouseleave', () => { this.hot = null; tip.classList.remove('on'); this.onhot(); });
    canvas.addEventListener('click', (e) => { this.move(e); this.hot?.go?.(); });
  }
  move(e) {
    const b = this.c.getBoundingClientRect(), z = b.width / N, px = e.clientX - b.left, py = e.clientY - b.top, m = this.model();
    this.hot = null;
    let at = null;
    for (const w of this.placed ?? []) if (px > w.x - 4 && px < w.x + w.w + 4 && py > w.y - w.h - 6 && py < w.y + 4) { this.hot = w.of; at = [w.x + w.w / 2, w.y - w.h - 4]; }
    if (!this.hot) order.forEach((a, k) => a.forEach((o, n) => {
      if (o.i === Math.floor(px / z) && o.j === Math.floor(py / z)) { const it = m.sides[k][n]; if (it) { this.hot = it; at = [(o.i + 0.5) * z, o.j * z]; } }
    }));
    this.c.style.setProperty('cursor', this.hot?.go ? 'pointer' : 'default');
    this.tip.classList.toggle('on', !!this.hot);
    if (this.hot) {
      this.tip.textContent = this.hot.title;
      this.tip.style.setProperty('left', `${Math.max(90, Math.min(b.width - 90, at[0]))}px`);
      this.tip.style.setProperty('top', `${at[1]}px`);
    }
  }
  /** One block, `big` when the pointer is on it. `wave`: how much of the light that runs round is on it now. */
  block(x, o, it, k, n, t, z, c, wave) {
    const gap = z * 0.18, s = z - gap, X = o.i * z + gap / 2, Y = o.j * z + gap / 2, big = it && it === this.hot ? 2 : 0, on = c.on === k, calm = still();
    x.beginPath();
    x.roundRect(X - big, Y - big, s + big * 2, s + big * 2, s * 0.24);
    if (it?.state === 'need') {
      x.shadowColor = `rgba(${c.need},.7)`;
      x.shadowBlur = c.light ? 0 : z * 0.7;
      x.fillStyle = `rgba(${c.need},${calm ? 1 : 0.82 + 0.18 * Math.sin(t / 420)})`;
      x.fill();
      x.shadowBlur = 0;
    } else if (it?.state === 'run') {
      x.fillStyle = `rgba(${c.col},.13)`;
      x.fill();
      x.lineWidth = 1.6;
      x.strokeStyle = `rgba(${c.col},${calm ? 0.9 : 0.6 + 0.4 * Math.sin(t / 560 + n)})`;
      x.stroke();
    } else {
      x.fillStyle = it ? `rgba(${c.col},${(on ? 1 : 0.74) * (0.74 + 0.26 * wave)})` : `rgba(${c.light ? '40,90,160' : '150,195,255'},${0.075 + 0.17 * wave + (on ? 0.05 : 0)})`;
      x.fill();
    }
  }
  draw(t) {
    const [w, , r] = fit(this.c), { x } = this, m = this.model();
    if (!w) return;
    if (still()) t = 1200;
    const z = w / N, off = m.offline, light = document.documentElement.dataset.mode === 'light', c = { on: m.side, light, need: css('--glyph-need'), col: off ? '130,142,160' : css('--glyph') };
    // Most blocks stand still until something happens. They are drawn once and laid down as one picture; what moves is drawn over it.
    const key = `${this.c.width} ${c.on} ${light} ${c.need} ${c.col}`;
    if (this.key !== key || this.of !== m || this.on !== this.hot) {
      Object.assign(this, { key, of: m, on: this.hot });
      this.rest ??= document.createElement('canvas');
      this.rest.width = this.rest.height = this.c.width;
      const g = this.rest.getContext('2d');
      g.setTransform(r, 0, 0, r, 0, 0);
      order.forEach((all, k) => all.forEach((o, n) => { const it = m.sides[k][n]; if (it?.state !== 'need' && it?.state !== 'run') this.block(g, o, it, k, n, t, z, c, 0); }));
    }
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.clearRect(0, 0, this.c.width, this.c.height);
    x.drawImage(this.rest, 0, 0);
    x.setTransform(r, 0, 0, r, 0, 0);
    const gap = z * 0.18;
    order.forEach((all, k) => all.forEach((o, n) => {
      const it = m.sides[k][n], moves = it?.state === 'need' || it?.state === 'run';
      let q = ((t / 5600) % 1) * 4 - (k + o.u / N);
      if (q < 0) q += 4;
      const wave = still() ? 0 : Math.max(0, 1 - q * 2.4);
      if (!moves && !wave) return;
      if (!moves) x.clearRect(o.i * z + gap / 2 - 2.5, o.j * z + gap / 2 - 2.5, z - gap + 5, z - gap + 5);
      this.block(x, o, it, k, n, t, z, c, wave);
    }));
    this.workers(t, w, z, m, off);
  }
  workers(t, w, z, m, off) {
    const { x } = this, list = m.workers.slice(0, 3), u = Math.max(1.4, z / 11), ww = 18 * u, inner = w - THICK * 2 * z, floor = THICK * z + inner * 0.655;
    const span = list.length * ww + (list.length - 1) * u * 12, x0 = w / 2 - span / 2, col = `rgb(${off ? '130,142,160' : css('--glyph')})`, need = `rgb(${css('--glyph-need')})`, eye = css('--bg');
    this.placed = [];
    x.fillStyle = css('--line2');
    x.fillRect(THICK * z + inner * 0.24, floor + u, inner * 0.52, Math.max(1, u * 0.6));
    list.forEach((k, i) => {
      const X = x0 + i * (ww + u * 12) + (k.mood === 'roam' && !still() ? Math.sin(t / 2600) * inner * 0.13 : 0), s = t / 1000 + i * 1.7;
      const mood = k.mood === 'roam' ? (Math.abs(Math.cos(t / 2600)) > 0.25 && !still() ? 'walk' : 'idle') : k.mood === 'wait' ? 'wait' : 'idle';
      drawWorker(x, X, floor, u, s, { mood, face: k.mood === 'roam' ? (Math.cos(t / 2600) >= 0 ? 1 : -1) : 1, hammer: k.mood === 'build' && !still(), col, need, eye, ice: css('--text'), muted: css('--muted') });
      if (k.mood === 'wait') {
        x.fillStyle = need;
        x.font = `800 ${u * 11}px ${css('--sans')}`;
        x.textAlign = 'center';
        x.textBaseline = 'middle';
        x.fillText('?', X + ww + u * 3, floor - u * 25 + (still() ? 0 : Math.sin(t / 300) * u));
      }
      this.placed.push({ x: X, y: floor, w: ww, h: 26 * u, of: k });
    });
    const more = m.workers.length - list.length;
    if (more > 0) {
      x.fillStyle = css('--muted');
      x.font = `600 ${u * 7}px ${css('--sans')}`;
      x.textAlign = 'left';
      x.textBaseline = 'alphabetic';
      x.fillText(`+${more}`, x0 + span + u * 9, floor - u * 1);
    }
  }
}

/* ---- scenes: calm, and never behind the words ---- */
const P = Array.from({ length: 110 }, (_, i) => ({ a: rnd(i, 1), b: rnd(i, 2), c: rnd(i, 3) }));
export function drawScene(c, now) {
  const d = document.documentElement.dataset, [w, h, r] = fit(c, d.look === 'aurora' ? 0.25 : undefined), x = c.getContext('2d');
  if (still()) now = 9000;
  x.setTransform(r, 0, 0, r, 0, 0);
  x.clearRect(0, 0, w, h);
  const g = css('--glyph'), k = d.mode === 'light' ? 0.7 : 1, s = now / 1000;
  const quiet = (px) => (w < 900 ? 0.5 : Math.min(1, Math.abs(px / w - 0.5) * 2.4 - 0.35)); // strongest at the edges
  if (d.look === 'binary') {
    x.font = `500 13px ${css('--mono')}`;
    for (const p of P) {
      const y = ((p.b + s * 0.003 * (0.4 + p.c)) % 1) * h, px = p.a * w, q = quiet(px);
      if (q <= 0.03) continue;
      for (let j = 0; j < 4; j++) {
        x.fillStyle = `rgba(${g},${(0.05 + 0.11 * p.c) * k * q})`;
        x.fillText(rnd(p.a * 99 + j, Math.floor(s / 3 + p.c * 7)) > 0.5 ? '1' : '0', px, y - j * 17);
      }
    }
  } else if (d.look === 'sound') {
    for (let l = 0; l < 7; l++) {
      x.beginPath();
      const b = h * (0.58 + l * 0.07);
      x.moveTo(0, h);
      for (let px = 0; px <= w; px += 14) x.lineTo(px, b + Math.sin(px * 0.0042 + s * (0.16 + l * 0.03) + l * 1.7) * (15 + l * 5) + Math.sin(px * 0.011 - s * 0.22 + l) * 5);
      x.lineTo(w, h);
      x.fillStyle = `rgba(${g},${0.032 * k})`;
      x.fill();
    }
  } else if (d.look === 'aurora') {
    for (let l = 0; l < 5; l++) {
      const px = w * (0.08 + l * 0.22) + Math.sin(s * 0.1 + l * 2) * 110, gr = x.createLinearGradient(px - 190, 0, px + 190, 0);
      gr.addColorStop(0, 'transparent');
      gr.addColorStop(0.5, `rgba(${l % 2 ? '86,220,190' : g},${(0.12 + 0.05 * Math.sin(s * 0.3 + l)) * k})`);
      gr.addColorStop(1, 'transparent');
      x.save();
      x.transform(1, 0, -0.28, 1, h * 0.12, 0);
      x.fillStyle = gr;
      x.fillRect(px - 190, 0, 380, h);
      x.restore();
    }
    const m = x.createLinearGradient(0, 0, 0, h);
    m.addColorStop(0.1, 'rgba(0,0,0,0)');
    m.addColorStop(0.9, 'rgba(0,0,0,1)');
    x.globalCompositeOperation = 'destination-out';
    x.fillStyle = m;
    x.fillRect(0, 0, w, h);
    x.globalCompositeOperation = 'source-over';
  } else if (d.look === 'rain') {
    x.lineWidth = 1.1;
    for (const p of P) {
      const y = ((p.b + s * (0.2 + 0.25 * p.c)) % 1) * (h + 90) - 60, px = p.a * w;
      x.strokeStyle = `rgba(${(p.a * 7) % 1 > 0.6 ? '110,200,255' : g},${(0.1 + 0.16 * p.c) * k * Math.max(0.2, quiet(px))})`;
      x.beginPath();
      x.moveTo(px, y);
      x.lineTo(px - 5, y + 26 + 22 * p.c);
      x.stroke();
    }
  } else for (const p of P) {
    const y = h - ((p.b + s * 0.02 * (0.5 + p.c)) % 1) * h, px = p.a * w + Math.sin(s * 0.5 + p.c * 9) * 20;
    x.fillStyle = `rgba(${g},${(0.1 + 0.35 * p.c) * (y / h) * k * Math.max(0.25, quiet(px))})`;
    x.beginPath();
    x.arc(px, y, 0.8 + 1.7 * p.c, 0, 7);
    x.fill();
  }
}
