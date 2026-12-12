// Convex hulls for topic halos, rounded halo meshes, and point-in-polygon for the lasso.

export type Pt = [number, number];

function cross(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** Andrew's monotone chain; counter-clockwise in a y-up frame, without collinear points. */
export function convexHull(points: Pt[]): Pt[] {
  if (points.length < 3) {
    const uniq = points.filter((p, i) => i === 0 || Math.hypot(p[0] - points[0]![0], p[1] - points[0]![1]) > 1e-6);
    return uniq;
  }
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower: Pt[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  return hull.length ? hull : [pts[0]!];
}

/** Angles (radians) of the rounded offset outline around a convex hull; pair with `offsetAt`. */
export function outlineAngles(hull: Pt[], stepRad = Math.PI / 7): { v: number; a: number }[] {
  const k = hull.length;
  if (k === 1) {
    const out: { v: number; a: number }[] = [];
    const segs = 20;
    for (let s = 0; s < segs; s++) out.push({ v: 0, a: (s / segs) * Math.PI * 2 });
    return out;
  }
  const normalAngle = (a: Pt, b: Pt) => Math.atan2(-(b[0] - a[0]), b[1] - a[1]);
  const out: { v: number; a: number }[] = [];
  for (let i = 0; i < k; i++) {
    const prev = hull[(i - 1 + k) % k]!;
    const cur = hull[i]!;
    const next = hull[(i + 1) % k]!;
    const a0 = normalAngle(prev, cur);
    let sweep = normalAngle(cur, next) - a0;
    while (sweep < 0) sweep += Math.PI * 2;
    while (sweep >= Math.PI * 2) sweep -= Math.PI * 2;
    const segs = Math.max(1, Math.ceil(sweep / stepRad));
    for (let s = 0; s <= segs; s++) out.push({ v: i, a: a0 + (sweep * s) / segs });
  }
  return out;
}

/**
 * Appends a soft halo to `out` (x, y, r, g, b, a per vertex, premultiplied): a filled interior,
 * a feathered rim and an optional thin outline. Distances are in the hull's own units (screen
 * px for the topic halos, which are built around projected members).
 */
export function pushHalo(
  out: number[],
  hull: Pt[],
  pad: number,
  feather: number,
  rgb: readonly [number, number, number],
  fill: number,
  additive: number,
  outline: { rgb: readonly [number, number, number]; alpha: number; width: number } | null,
): number {
  const ring = outlineAngles(hull);
  const at = (j: number, d: number): Pt => {
    const r = ring[j]!;
    const v = hull[r.v]!;
    return [v[0] + Math.cos(r.a) * d, v[1] + Math.sin(r.a) * d];
  };
  let cx = 0;
  let cy = 0;
  for (const p of hull) {
    cx += p[0];
    cy += p[1];
  }
  cx /= hull.length;
  cy /= hull.length;
  const vtx = (p: Pt, c: readonly [number, number, number], a: number) => out.push(p[0], p[1], c[0] * a, c[1] * a, c[2] * a, a * (1 - additive));
  const L = ring.length;
  const dIn = Math.max(0, pad - feather * 0.5);
  const dOut = pad + feather * 0.5;
  const centre: Pt = [cx, cy];
  let verts = 0;
  for (let j = 0; j < L; j++) {
    const j2 = (j + 1) % L;
    const i0 = at(j, dIn);
    const i1 = at(j2, dIn);
    const o0 = at(j, dOut);
    const o1 = at(j2, dOut);
    vtx(centre, rgb, fill * 1.35);
    vtx(i0, rgb, fill);
    vtx(i1, rgb, fill);
    vtx(i0, rgb, fill);
    vtx(o0, rgb, 0);
    vtx(i1, rgb, fill);
    vtx(i1, rgb, fill);
    vtx(o0, rgb, 0);
    vtx(o1, rgb, 0);
    verts += 9;
    if (outline) {
      const w = outline.width;
      const a = outline.alpha;
      const m0 = at(j, pad);
      const m1 = at(j2, pad);
      const n0 = at(j, pad - w);
      const n1 = at(j2, pad - w);
      const p0 = at(j, pad + w);
      const p1 = at(j2, pad + w);
      for (const [x0, x1] of [
        [n0, n1],
        [p0, p1],
      ] as const) {
        vtx(x0, outline.rgb, 0);
        vtx(m0, outline.rgb, a);
        vtx(x1, outline.rgb, 0);
        vtx(x1, outline.rgb, 0);
        vtx(m0, outline.rgb, a);
        vtx(m1, outline.rgb, a);
        verts += 6;
      }
    }
  }
  return verts;
}

export function pointInPolygon(x: number, y: number, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
