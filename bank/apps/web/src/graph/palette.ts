import type { ThemeName } from './types';

export type RGB = [number, number, number];

// Colours are chosen in OKLCH so every project hue has the same perceived lightness and chroma,
// which keeps a many-coloured graph harmonious. Slots skip pure violet: that hue means "AI".
const HUE_SLOTS = [262, 195, 140, 62, 330, 28, 95, 228, 165, 355];

function srgbGamma(x: number): number {
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

function oklabToLinear(L: number, a: number, b: number): RGB {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** OKLCH to gamma-encoded sRGB in 0..1, reducing chroma until it fits the gamut. */
export function oklch(L: number, C: number, hDeg: number): RGB {
  const h = (hDeg * Math.PI) / 180;
  let c = C;
  for (let i = 0; i < 24; i++) {
    const lin = oklabToLinear(L, c * Math.cos(h), c * Math.sin(h));
    if (lin.every((v) => v >= -0.0005 && v <= 1.0005) || c < 0.005) {
      return lin.map((v) => srgbGamma(Math.min(1, Math.max(0, v)))) as RGB;
    }
    c *= 0.92;
  }
  return [L, L, L];
}

export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function css(c: RGB, a = 1): string {
  const [r, g, b] = c.map((v) => Math.round(v * 255));
  return a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
}

function hex(h: string): RGB {
  const n = parseInt(h.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function hueGap(a: number, b: number): number {
  const d = Math.abs(HUE_SLOTS[a]! - HUE_SLOTS[b]!) % 360;
  return Math.min(d, 360 - d);
}

/**
 * Stable hue slot per project: each name hashes to a preferred slot. When that hue is already
 * taken or too close to one in view, the project gets the free slot farthest from every taken
 * hue. Names are processed alphabetically so the result only depends on the set of projects.
 */
export function assignSlots(projects: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const taken: number[] = [];
  const sorted = [...new Set(projects)].sort((a, b) => a.localeCompare(b));
  const S = HUE_SLOTS.length;
  for (const p of sorted) {
    const pref = hash32(p) % S;
    const minGap = (s: number) => taken.reduce((m, t) => Math.min(m, hueGap(s, t)), 360);
    let slot = pref;
    if (taken.length < S && (taken.includes(pref) || minGap(pref) < 30)) {
      let best = -1;
      for (let k = 0; k < S; k++) {
        const s = (pref + k) % S;
        if (taken.includes(s)) continue;
        if (best < 0 || minGap(s) > minGap(best)) best = s;
      }
      if (best >= 0) slot = best;
    }
    taken.push(slot);
    out.set(p, slot);
  }
  return out;
}

export interface ThemeSpec {
  name: ThemeName;
  /** 1 = glow adds light (dark space), 0 = glow tints like ink (paper). */
  additive: number;
  bgInner: RGB;
  bgOuter: RGB;
  nebulaA: RGB;
  nebulaB: RGB;
  nebula: number;
  /** The galactic plane's glow in the sky, seen when the disc is turned edge-on. */
  band: RGB;
  stars: number;
  /** Colour that distant nodes and edges fade toward. */
  fog: RGB;
  /** Galactic dust: two tints, and strengths for the fine motes and the soft gas along the arms. */
  dustA: RGB;
  dustB: RGB;
  dust: number;
  haze: number;
  /** Strength of the soft clouds behind each project's constellation. */
  cloud: number;
  /** Warm glow at the galaxy's centre (0 turns it off). */
  core: RGB;
  coreA: number;
  violet: RGB;
  amber: RGB;
  /** Contradicting links: a warm tint, so a disagreement stands out from agreeing threads. */
  contra: RGB;
  /** Threads lean toward one shared filament colour, so the web reads as one fabric and the stars carry the hues. */
  thread: RGB;
  threadMix: number;
  rim: RGB;
  select: RGB;
  match: RGB;
  lasso: RGB;
  glow: number;
  dim: number;
  edgeSimilar: number;
  edgeLink: number;
  hull: number;
  label: string;
  labelMuted: string;
  labelHalo: string;
  pillBg: string;
}

export const THEMES: Record<ThemeName, ThemeSpec> = {
  dark: {
    name: 'dark',
    additive: 1,
    bgInner: hex('#0a0f2c'),
    bgOuter: hex('#020309'),
    nebulaA: hex('#5b3fd1'),
    nebulaB: hex('#0f8fb3'),
    nebula: 0.28,
    band: hex('#8d82d8'),
    stars: 1,
    fog: hex('#0b1236'),
    dustA: hex('#cdc4ff'),
    dustB: hex('#9be4ff'),
    dust: 0.9,
    haze: 1.5,
    cloud: 0.12,
    core: hex('#ffd6a3'),
    coreA: 0.06,
    violet: hex('#b99cff'),
    amber: hex('#ffad42'),
    contra: hex('#ff7f66'),
    thread: hex('#a8b6e6'),
    threadMix: 0.15,
    rim: hex('#ffffff'),
    select: hex('#ffffff'),
    match: hex('#24baff'),
    lasso: hex('#7c9cff'),
    glow: 0.8,
    dim: 0.13,
    edgeSimilar: 0.2,
    edgeLink: 0.62,
    hull: 0.085,
    label: 'rgba(236, 240, 250, 0.94)',
    labelMuted: 'rgba(170, 180, 205, 0.8)',
    labelHalo: 'rgba(4, 6, 16, 0.86)',
    pillBg: 'rgba(14, 18, 36, 0.86)',
  },
  light: {
    name: 'light',
    additive: 0,
    bgInner: hex('#fcfdff'),
    bgOuter: hex('#e2e7f4'),
    nebulaA: hex('#a68bff'),
    nebulaB: hex('#5cc6e6'),
    nebula: 0.16,
    band: hex('#b9b2e6'),
    stars: 0,
    fog: hex('#eef1f9'),
    dustA: hex('#8a72ee'),
    dustB: hex('#3aaed6'),
    dust: 0.14,
    haze: 0.6,
    cloud: 0.13,
    core: hex('#ffffff'),
    coreA: 0,
    violet: hex('#7a4fe0'),
    amber: hex('#d9820b'),
    contra: hex('#d2452b'),
    thread: hex('#5f6b8f'),
    threadMix: 0.12,
    rim: hex('#141b33'),
    select: hex('#141b33'),
    match: hex('#1256be'),
    lasso: hex('#4865f0'),
    glow: 0.55,
    dim: 0.16,
    edgeSimilar: 0.26,
    edgeLink: 0.7,
    hull: 0.1,
    label: 'rgba(20, 26, 42, 0.95)',
    labelMuted: 'rgba(80, 90, 110, 0.85)',
    labelHalo: 'rgba(250, 251, 255, 0.92)',
    pillBg: 'rgba(255, 255, 255, 0.92)',
  },
};

export function projectColor(theme: ThemeName, slot: number | undefined): RGB {
  if (slot === undefined) return theme === 'dark' ? oklch(0.8, 0.04, 255) : oklch(0.56, 0.035, 255);
  const h = HUE_SLOTS[slot % HUE_SLOTS.length]!;
  // Starlight rather than neon: a touch lighter and calmer, so many projects side by side stay one palette.
  if (theme === 'dark') return oklch(0.8, 0.14, h);
  // Yellows and limes go olive when dark; lift them a little on paper.
  const warm = h > 50 && h < 130;
  return oklch(warm ? 0.64 : 0.57, warm ? 0.15 : 0.18, h);
}
