// A before-and-after picture of a number that moved, for a post. A fixed drawing: nothing is made up by an agent, and nothing is on it that the owner cannot see.
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Two numbers beside each other, with just enough decimals that their difference stays what it is. */
export function pair(a: number, b: number): [string, string] {
  const off = Math.abs(a - b) * 0.02 + 1e-12;
  let d = 0;
  while (d < 6 && [a, b].some((x) => Math.abs(Number(x.toFixed(d)) - x) > off)) d++;
  const f = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: d });
  return [f(a), f(b)];
}
/** Cut at a word, so that it fits on one line. */
export const short = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}\u2026`);
function lines(text: string, n: number, most: number): string[] {
  const out = [''];
  for (const w of text.split(/\s+/)) out.at(-1)!.length + w.length + 1 > n && out.at(-1) ? out.push(w) : (out[out.length - 1] = `${out.at(-1)} ${w}`.trim());
  return out.length > most ? [...out.slice(0, most - 1), short(out.slice(most - 1).join(' '), n)] : out;
}
const CELLS = 23, STEP = 40;
export function beforeAfter(o: { title: string; before: number; after: number; unit: string }): string {
  const top = Math.max(o.before, o.after, 0) || 1, [was, now] = pair(o.before, o.after), unit = short(o.unit, 52), title = lines(o.title, 25, 3), y = 330 + (3 - title.length) * -40;
  const row = (name: string, v: number, said: string, at: number, on: string, off: string, ink: string) => {
    const n = v > 0 ? Math.max(1, Math.round((v / top) * CELLS)) : 0;
    return `<text x="80" y="${at}" font-size="34" fill="#93a3ba">${name}</text><text x="80" y="${at + 118}" fill="${ink}"><tspan font-size="128" font-weight="700" letter-spacing="-4">${esc(said)}</tspan><tspan font-size="34" fill="#b4c2d6"> ${esc(unit)}</tspan></text>${Array.from({ length: CELLS }, (_, i) => `<rect x="${80 + i * STEP}" y="${at + 156}" width="32" height="32" rx="8" fill="${i < n ? on : off}"/>`).join('')}`;
  };
  return `<svg viewBox="0 0 1080 1080" xmlns="http://www.w3.org/2000/svg" font-family="Inter, sans-serif"><rect width="1080" height="1080" fill="#060b14"/>${title.map((t, i) => `<text x="80" y="${150 + i * 84}" font-size="72" font-weight="700" letter-spacing="-2" fill="#ecf3fc">${esc(t)}</text>`).join('')}${row('Before', o.before, was, y + 90, '#5b6b84', '#111b2b', '#b4c2d6')}${row('Now', o.after, now, y + 390, '#24baff', '#0c1c30', '#ffffff')}</svg>`;
}
