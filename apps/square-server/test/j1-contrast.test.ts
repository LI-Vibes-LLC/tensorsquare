import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// J1 (d), owner's decision; QC-b2-rc4-18, rc7-10, QC-a4-21: the Square's light theme meets WCAG AA (4.5:1 for small
// text) for badge text and muted text, on every light background they sit on. Read from the CSS itself, so a token
// changed later is checked again. The theme is tensorbank.css (as copied from TensorBank) with the Square's own
// additions in square.css, loaded after it (apps/web/src/main.tsx): the fix lives there. The dark theme keeps its colours.

const UI = path.resolve(import.meta.dirname, '../../../packages/ui/src');
const TB = fs.readFileSync(path.join(UI, 'tensorbank.css'), 'utf8');
const SQ = fs.readFileSync(path.join(UI, 'square.css'), 'utf8');

/** The custom properties of one block in a stylesheet, from its selector to its closing brace ({} if absent). */
function block(css: string, selector: string): Record<string, string> {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) return {};
  const body = css.slice(at, css.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

type RGB = [number, number, number];
function color(v: string): { rgb: RGB; a: number } {
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return { rgb: [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16) / 255) as RGB, a: 1 };
  m = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(v);
  if (m) return { rgb: [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255], a: Number(m[4]) };
  throw new Error(`not a colour this test reads: ${v}`);
}
const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = ([r, g, b]: RGB) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (x: RGB, y: RGB) => (Math.max(lum(x), lum(y)) + 0.05) / (Math.min(lum(x), lum(y)) + 0.05);
const over = (fg: { rgb: RGB; a: number }, bg: RGB): RGB => fg.rgb.map((c, i) => c * fg.a + bg[i]! * (1 - fg.a)) as RGB;
/** CSS color-mix(in srgb, a p, b): premultiplied by alpha, as browsers mix. */
function mix(a: { rgb: RGB; a: number }, p: number, b: { rgb: RGB; a: number }): { rgb: RGB; a: number } {
  const alpha = a.a * p + b.a * (1 - p);
  return { rgb: a.rgb.map((c, i) => (c * a.a * p + b.rgb[i]! * b.a * (1 - p)) / alpha) as RGB, a: alpha };
}
const TONES = ['accent', 'violet', 'ok', 'warn', 'err', 'info'];

// QC-j1-r1-13, -o2: both themes, and every background the text meets: the page's surfaces, a row under the pointer
// (--hover), and a held card (its warn tint mixed into the panel, over the page), with a badge's own tint over each.
for (const theme of ['light', 'dark'] as const) {
  describe(`the ${theme} theme meets WCAG AA for small text`, () => {
    // The values as the page sees them: tensorbank.css's, then square.css's over them.
    const t = { ...block(TB, `[data-theme='${theme}']`), ...block(SQ, `[data-theme='${theme}']`) };
    const v = (name: string) => color(t[name]!);
    // .held-card's own background, read from the stylesheet, so a change to it is checked too.
    const held = /\.held-card \{\s*background: color-mix\(in srgb, var\(--warn-soft\) (\d+)%, var\(--panel\)\);/.exec(SQ);
    const page = ['--surface', '--bg', '--raised', '--panel', '--hover'].map((n) => v(n).rgb);
    const heldBg = mix(v('--warn-soft'), Number(held?.[1]) / 100, v('--panel'));
    const backgrounds = [...page, ...['--surface', '--bg', '--raised'].map((n) => over(heldBg, v(n).rgb))];

    it('reads the held card from the stylesheet', () => expect(held).not.toBeNull());

    it('each badge tone: its text over its own tint, on every background (4.5:1)', () => {
      for (const tone of TONES) {
        const ink = (t[`--badge-${tone}`] ? v(`--badge-${tone}`) : v(`--${tone}`)).rgb;
        const soft = v(`--${tone}-soft`);
        for (const bg of backgrounds) expect(ratio(ink, over(soft, bg)), `${theme} ${tone}`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('muted text on every background (4.5:1)', () => {
      for (const bg of backgrounds) expect(ratio(v('--muted').rgb, bg), theme).toBeGreaterThanOrEqual(4.5);
    });

    it("a link on a held card: the accent's badge colour on the card (4.5:1)", () => {
      expect(SQ).toMatch(/\.held-card a \{\s*color: var\(--badge-accent, var\(--accent\)\);/);
      const ink = (t['--badge-accent'] ? v('--badge-accent') : v('--accent')).rgb;
      for (const bg of backgrounds.slice(page.length)) expect(ratio(ink, bg), theme).toBeGreaterThanOrEqual(4.5);
    });
  });
}

// QC-j1-r2-29: the primary button (Approve and send, Ask an agent) at rest and under the pointer, in both themes. The
// hover rule is the Square's own for the theme where it sets one, else TensorBank's, read from the stylesheets.
const HOVER = (sel: string) =>
  new RegExp(`${sel}\\.btn-primary:hover:not\\(:disabled\\) \\{\\s*background: color-mix\\(in srgb, var\\(--accent\\) (\\d+)%, (white|black)\\);`);
for (const theme of ['light', 'dark'] as const) {
  describe(`the ${theme} theme's primary button meets WCAG AA at rest and on hover`, () => {
    const t = { ...block(TB, `[data-theme='${theme}']`), ...block(SQ, `[data-theme='${theme}']`) };
    const v = (name: string) => color(t[name]!);
    it('text on the button, at rest and on hover (4.5:1)', () => {
      const ink = v('--accent-ink').rgb;
      const bg = v('--accent');
      expect(ratio(ink, bg.rgb), `${theme} rest`).toBeGreaterThanOrEqual(4.5);
      const m = HOVER(`\\[data-theme='${theme}'\\] `).exec(SQ) ?? HOVER('').exec(TB);
      expect(m, `${theme}: a hover rule`).not.toBeNull();
      const toward = m![2] === 'white' ? { rgb: [1, 1, 1] as RGB, a: 1 } : { rgb: [0, 0, 0] as RGB, a: 1 };
      const hover = mix(bg, Number(m![1]) / 100, toward).rgb;
      expect(ratio(ink, hover), `${theme} hover`).toBeGreaterThanOrEqual(4.5);
    });
  });
}

describe('badges take the badge colour where the theme sets one, the tone colour otherwise', () => {
  it('each tone class names its badge colour, and the badge uses it', () => {
    for (const tone of TONES) expect(SQ, tone).toMatch(new RegExp(`\\.tone-${tone} \\{\\s*--tone-ink: var\\(--badge-${tone}, var\\(--${tone}\\)\\);`));
    expect(SQ).toMatch(/\.badge \{\s*color: var\(--tone-ink, var\(--tone\)\);/);
  });
  it('the reader itself: color-mix as a browser mixes', () => {
    const m = mix({ rgb: [1, 0, 0], a: 0.5 }, 0.5, { rgb: [0, 0, 1], a: 1 });
    expect(m.a).toBeCloseTo(0.75);
    expect(m.rgb[0]).toBeCloseTo(1 / 3);
    expect(m.rgb[2]).toBeCloseTo(2 / 3);
  });
});
