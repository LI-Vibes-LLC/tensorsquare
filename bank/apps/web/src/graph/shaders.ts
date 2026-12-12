// GLSL ES 3.00 sources. Node data lives in textures indexed by node number (TEXW texels per row),
// so edges and the draw-order buffer can reference nodes without duplicating attributes.

export const TEXW = 1024;
/** Texels per face of the generated nebula sky cube. The clouds are soft, so this is plenty. */
export const SKY_SIZE = 256;

const HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
#define TEXW ${TEXW}
`;

// An orbit camera with perspective. View space: x right, y down, z away from the camera, with the
// orbit target at the origin. u_zoom is CSS px per world unit at the target's depth, so sizes and
// semantic zoom keep their 2D meaning there; nearer things grow and farther ones shrink.
const CAMERA = `
uniform mat3 u_rot;
uniform vec3 u_target;
uniform vec2 u_view;
uniform vec2 u_principal;
uniform float u_zoom;
uniform float u_dist;
uniform float u_dpr;
uniform float u_range;
uniform float u_zscale;
vec3 toView(vec3 w) { return u_rot * (vec3(w.xy, w.z * u_zscale) - u_target); }
float persp(float vz) { return u_dist / max(u_dist + vz, u_dist * 0.02); }
vec2 toScreen(vec3 v, float k) { return u_principal + v.xy * (u_zoom * k); }
vec4 toClip(vec2 s) { return vec4(s.x / u_view.x * 2.0 - 1.0, 1.0 - s.y / u_view.y * 2.0, 0.0, 1.0); }
// Stars stay points: zooming in spreads them apart rather than inflating them, so size only grows a little.
float nodePx(float r, float zoom) {
  float z = zoom <= 1.0 ? zoom : pow(zoom, 0.22);
  return clamp(r * z * 0.55, 1.5 + 0.16 * r, 1.6 + 0.42 * r);
}
// Depth cues: 1 in front, fading toward the back of the graph.
float fogAt(float vz) { return 1.0 - 0.7 * smoothstep(-0.7, 0.95, vz / u_range); }
// Things about to pass the camera fade out instead of filling the screen.
float nearFade(float vz) { return smoothstep(-0.93, -0.72, vz / u_dist); }
ivec2 texel(uint i) { return ivec2(int(i) % TEXW, int(i) / TEXW); }
`;

const TIME = `
uniform vec2 u_time;
uniform float u_tfade;
float timeVis(float t) {
  return smoothstep(u_time.x - u_tfade, u_time.x, t) * (1.0 - smoothstep(u_time.y, u_time.y + u_tfade, t));
}
`;

const HASH = `
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
`;

const FULLSCREEN_VS = `${HEADER}
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const SKY_VS = FULLSCREEN_VS;

/** Renders one face of the nebula sky cube: rgb = cloud colour, a = how much of it shows. */
export const SKY_FS = `${HEADER}
uniform int u_face;
uniform float u_size;
uniform vec3 u_nebA;
uniform vec3 u_nebB;
uniform vec3 u_band;
out vec4 o;

float hash3(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), f.x), mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), f.x), mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
float fbm3(vec3 p) {
  float a = 0.5;
  float s = 0.0;
  for (int k = 0; k < 5; k++) {
    s += a * noise3(p);
    p = p * 2.03 + vec3(17.1, 9.2, 4.7);
    a *= 0.5;
  }
  return s;
}

void main() {
  // Cube face conventions from the GL spec: (sc, tc) are the face's texture coordinates.
  vec2 st = gl_FragCoord.xy / u_size * 2.0 - 1.0;
  float sc = st.x;
  float tc = st.y;
  vec3 d;
  if (u_face == 0) d = vec3(1.0, -tc, -sc);
  else if (u_face == 1) d = vec3(-1.0, -tc, sc);
  else if (u_face == 2) d = vec3(sc, 1.0, tc);
  else if (u_face == 3) d = vec3(sc, -1.0, -tc);
  else if (u_face == 4) d = vec3(sc, -tc, 1.0);
  else d = vec3(-sc, -tc, -1.0);
  d = normalize(d);
  float n1 = fbm3(d * 2.1 + vec3(0.0, 3.0, 0.0));
  float n2 = fbm3(d * 3.3 + n1 * 1.9);
  float neb = smoothstep(0.4, 0.92, n2);
  // The disc's own plane glows faintly behind it, like the Milky Way seen from inside.
  float band = exp(-d.z * d.z * 10.0) * (0.35 + 0.65 * smoothstep(0.3, 0.75, fbm3(d * 5.0 + 11.0)));
  vec3 c = mix(u_nebA, u_nebB, smoothstep(0.3, 0.7, n1));
  float bw = band * 0.55;
  float total = neb + bw;
  vec3 col = (c * neb + u_band * bw) / max(total, 1e-3);
  o = vec4(col, min(total, 1.0));
}`;

export const BG_VS = FULLSCREEN_VS;

export const BG_FS = `${HEADER}
uniform vec2 u_res;
uniform vec2 u_view;
uniform vec2 u_principal;
uniform float u_focal;
uniform float u_dpr;
uniform mat3 u_rot;
uniform vec3 u_inner;
uniform vec3 u_outer;
uniform float u_nebula;
uniform float u_additive;
uniform float u_stars;
uniform float u_time;
uniform float u_twinkle;
uniform samplerCube u_sky;
out vec4 o;
${HASH}

// Integer hash for star cells: float hashes lose precision this far out and show as a grid.
float ihash(ivec2 c, int s) {
  uvec2 q = uvec2(c + 65536);
  uint h = q.x * 1597334677u ^ q.y * 3812015801u ^ uint(s) * 2654435769u;
  h ^= h >> 16;
  h *= 0x7feb352du;
  h ^= h >> 15;
  h *= 0x846ca68bu;
  h ^= h >> 16;
  return float(h) * (1.0 / 4294967296.0);
}

float starLayer(vec2 p, float cell, float density, float size, float tw, int s) {
  vec2 cf = floor(p / cell);
  ivec2 c = ivec2(cf);
  vec2 f = p / cell - cf;
  float h = ihash(c, s);
  if (h > density) return 0.0;
  vec2 at = vec2(ihash(c, s + 1), ihash(c, s + 2)) * 0.7 + 0.15;
  float d = length((f - at) * cell);
  float b = 0.35 + 0.65 * ihash(c, s + 3);
  float ph = ihash(c, s + 4);
  b *= mix(1.0, 0.5 + 0.5 * sin(u_time * (0.7 + 2.6 * ph) + ph * 60.0), tw);
  return b * exp(-d * d / (size * size));
}

// Rare bright stars with a soft halo and faint diffraction spikes.
float heroLayer(vec2 p, float cell, float density, int s) {
  vec2 cf = floor(p / cell);
  ivec2 c = ivec2(cf);
  float h = ihash(c, s);
  if (h > density) return 0.0;
  vec2 q = p - (cf + vec2(ihash(c, s + 1), ihash(c, s + 2)) * 0.6 + 0.2) * cell;
  float b = 0.45 + 0.55 * ihash(c, s + 3);
  b *= mix(1.0, 0.72 + 0.28 * sin(u_time * (0.5 + 1.7 * h / density) + h * 90.0), u_twinkle);
  vec2 a = abs(q);
  float core = exp(-dot(q, q) / 1.4);
  float spikes = exp(-a.y * 1.7) * exp(-a.x / 7.0) + exp(-a.x * 1.7) * exp(-a.y / 7.0);
  float halo = exp(-length(q) / 3.2) * 0.22;
  return b * (core + spikes * 0.4 + halo);
}

void main() {
  vec2 css = vec2(gl_FragCoord.x, u_res.y - gl_FragCoord.y) / u_dpr;
  vec2 uv = css / u_view;
  vec2 q = uv - vec2(0.5, 0.45);
  q.x *= u_view.x / u_view.y;
  float rad = length(q);
  vec3 col = mix(u_inner, u_outer, smoothstep(0.0, 1.05, rad));

  // The sky sits at infinity, so it turns with the camera but never shifts when panning.
  vec3 dir = normalize(transpose(u_rot) * vec3((css - u_principal) / u_focal, 1.0));
  vec4 sky = texture(u_sky, dir);
  float amt = sky.a * u_nebula;
  col = u_additive > 0.5 ? col + sky.rgb * amt : mix(col, sky.rgb, amt);

  if (u_stars > 0.0) {
    vec3 a = abs(dir);
    vec2 fu;
    float face;
    if (a.x >= a.y && a.x >= a.z) {
      fu = dir.yz / a.x;
      face = dir.x > 0.0 ? 0.0 : 1.0;
    } else if (a.y >= a.z) {
      fu = dir.xz / a.y;
      face = dir.y > 0.0 ? 2.0 : 3.0;
    } else {
      fu = dir.xy / a.z;
      face = dir.z > 0.0 ? 4.0 : 5.0;
    }
    vec2 sp = fu * u_focal;
    int fs = int(face) * 32;
    float s = starLayer(sp, 3.0, 0.006, 0.55, 0.0, fs) * 0.5 + starLayer(sp, 11.0, 0.05, 0.75, u_twinkle * 0.6, fs + 5) * 0.75;
    s += starLayer(sp, 37.0, 0.12, 1.1, u_twinkle, fs + 10);
    s += heroLayer(sp, 170.0, 0.1, fs + 15) * 0.85;
    vec3 tint = mix(vec3(0.72, 0.8, 1.0), vec3(1.0, 0.88, 0.76), ihash(ivec2(floor(sp / 37.0)), fs + 24));
    col += tint * s * u_stars * (0.65 + 0.35 * smoothstep(1.2, 0.3, rad));
  }

  col += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  o = vec4(col, 1.0);
}`;

/** Soft clouds behind each project's constellation, plus the galaxy's warm core. */
export const CLOUD_VS = `${HEADER}
${CAMERA}
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_geo;
layout(location = 2) in vec4 a_col;
layout(location = 3) in vec2 a_kind;
uniform float u_pitch;
out vec2 v_uv;
out vec3 v_col;
out float v_a;
out float v_seed;
out float v_kind;
void main() {
  vec3 v = toView(a_geo.xyz);
  float k = persp(v.z);
  float near = nearFade(v.z);
  // Clouds lie in the disc, so they flatten as it tilts toward edge-on.
  vec2 c = a_corner * a_geo.w * u_zoom * k * vec2(1.0, 0.4 + 0.6 * abs(cos(u_pitch)));
  v_uv = a_corner;
  v_col = a_col.rgb;
  v_a = a_col.a * near * mix(0.5, 1.0, fogAt(v.z));
  v_seed = a_kind.x;
  v_kind = a_kind.y;
  gl_Position = near <= 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : toClip(toScreen(v, k) + c);
}`;

export const CLOUD_FS = `${HEADER}
uniform sampler2D u_noise;
uniform float u_spin;
uniform float u_additive;
in vec2 v_uv;
in vec3 v_col;
in float v_a;
in float v_seed;
in float v_kind;
out vec4 o;
void main() {
  float d2 = dot(v_uv, v_uv);
  if (d2 >= 1.0) discard;
  float fall = (exp(-d2 * 3.4) - 0.0334) / 0.9666;
  float a;
  if (v_kind > 0.5) {
    a = fall * fall;
  } else {
    // Noise turns with the galaxy so the gas looks attached to its constellation.
    float ang = u_spin + v_seed * 6.2832;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 p = mat2(cs, -sn, sn, cs) * v_uv;
    float n = texture(u_noise, p * 0.5 + v_seed * vec2(3.7, 1.9)).r * 0.6 + texture(u_noise, p * 1.25 + v_seed * vec2(1.1, 5.3) + 0.37).r * 0.4;
    a = fall * smoothstep(0.2, 0.88, n * 0.92 + fall * 0.32);
  }
  a *= v_a;
  o = vec4(v_col * a, a * (1.0 - u_additive));
}`;

/** Galactic dust: a static cloud of motes around the graph, turning with it for parallax. */
export const DUST_VS = `${HEADER}
${CAMERA}
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec4 a_info;
uniform vec3 u_dustCenter;
uniform float u_dustScale;
uniform float u_dustAlpha;
uniform float u_hazeAlpha;
uniform vec3 u_dustA;
uniform vec3 u_dustB;
uniform vec3 u_dustCore;
uniform float u_time;
uniform float u_twinkle;
out vec3 v_col;
out float v_a;
out float v_soft;
void main() {
  vec3 v = toView(u_dustCenter + a_pos * u_dustScale);
  float k = persp(v.z);
  float near = nearFade(v.z);
  float tw = mix(1.0, 0.55 + 0.45 * sin(u_time * (0.6 + a_info.w * 2.2) + a_info.w * 40.0), u_twinkle);
  bool puff = a_info.x < 0.0;
  v_a = a_info.y * near * fogAt(v.z) * (puff ? u_hazeAlpha : tw * u_dustAlpha);
  v_col = mix(u_dustA, u_dustB, a_info.z);
  // Gas runs from the warm core out to cool blue arms; its hue code is 2 + distance out.
  if (a_info.z >= 2.0) {
    float t = a_info.z - 2.0;
    v_col = mix(u_dustCore, mix(u_dustA, u_dustB, smoothstep(0.35, 0.9, t)), smoothstep(0.05, 0.5, t));
  }
  v_soft = puff ? 1.0 : 0.0;
  gl_PointSize = puff ? clamp(-a_info.x * u_dustScale * u_zoom * k, 2.0, 220.0) * u_dpr : clamp(a_info.x * pow(k, 0.8), 1.0, 7.0) * u_dpr;
  gl_Position = near <= 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : toClip(toScreen(v, k));
}`;

export const DUST_FS = `${HEADER}
uniform float u_additive;
in vec3 v_col;
in float v_a;
in float v_soft;
out vec4 o;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float d2 = dot(p, p);
  if (d2 > 1.0) discard;
  // Puffs fall off gently to nothing at their edge; motes are crisp specks.
  float a = (v_soft > 0.5 ? (1.0 - d2) * (1.0 - d2) * exp(-d2 * 1.5) : exp(-d2 * 3.2)) * v_a;
  o = vec4(v_col * a, a * (1.0 - u_additive));
}`;

/** Topic halos, built on the CPU in screen space (CSS px) around the projected members. */
export const HULL_VS = `${HEADER}
uniform vec2 u_view;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_col;
out vec4 v_col;
void main() {
  v_col = a_col;
  gl_Position = vec4(a_pos.x / u_view.x * 2.0 - 1.0, 1.0 - a_pos.y / u_view.y * 2.0, 0.0, 1.0);
}`;

export const HULL_FS = `${HEADER}
in vec4 v_col;
out vec4 o;
void main() { o = v_col; }`;

export const EDGE_VS = `${HEADER}
${CAMERA}
${TIME}
layout(location = 0) in vec2 a_corner;
layout(location = 1) in uvec2 a_ends;
layout(location = 2) in vec2 a_rw;
layout(location = 3) in vec2 a_rb;
uniform sampler2D u_pos;
uniform sampler2D u_attr;
uniform sampler2D u_meta;
uniform usampler2D u_state;
uniform int u_mask;
uniform float u_inferred;
uniform float u_cut;
uniform float u_edgeFade;
uniform float u_similarA;
uniform float u_linkA;
uniform float u_dim;
uniform float u_additive;
uniform vec3 u_fogColor;
out vec3 v_c0;
out vec3 v_c1;
out float v_along;
out float v_across;
out float v_halfw;
out float v_len;
out float v_alpha;
out float v_rel;
out float v_basis;
out float v_lit;

void hide() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }

void main() {
  int rel = int(a_rw.x + 0.5);
  // How far it can be relied on: 1 confirmed, 2 stated in a record's text, 3 inferred by AI or a bot.
  int basis = int(a_rb.y + 0.5);
  if ((u_mask & (1 << rel)) == 0 || (basis == 3 && u_inferred < 0.5)) {
    hide();
    return;
  }
  ivec2 ts = texel(a_ends.x);
  ivec2 tt = texel(a_ends.y);
  uvec4 ss = texelFetch(u_state, ts, 0);
  uvec4 st = texelFetch(u_state, tt, 0);
  // Outside the neighbourhood being looked at: not drawn.
  if (ss.r == 3u || st.r == 3u) {
    hide();
    return;
  }
  bool focusS = (ss.g & 3u) != 0u;
  bool focusT = (st.g & 3u) != 0u;
  bool lit = (focusS && st.r >= 1u) || (focusT && ss.r >= 1u);
  // Threads appear as you zoom in, the most important first; one at the selected or hovered record always shows (lit
  // or, while another record is hovered, dimmed with the rest).
  float shown = focusS || focusT || u_cut >= 1.0 ? 1.0 : 1.0 - smoothstep(u_cut - 0.03, u_cut, a_rb.x);
  if (shown <= 0.0) {
    hide();
    return;
  }
  vec3 v0 = toView(texelFetch(u_pos, ts, 0).xyz);
  vec3 v1 = toView(texelFetch(u_pos, tt, 0).xyz);
  float near = min(nearFade(v0.z), nearFade(v1.z));
  if (near <= 0.0) {
    hide();
    return;
  }
  float k0 = persp(v0.z);
  float k1 = persp(v1.z);
  vec2 s0 = toScreen(v0, k0);
  vec2 s1 = toScreen(v1, k1);
  vec4 as = texelFetch(u_attr, ts, 0);
  vec4 at = texelFetch(u_attr, tt, 0);
  float vis = min(timeVis(texelFetch(u_meta, ts, 0).z), timeVis(texelFetch(u_meta, tt, 0).z));

  vec2 d = s1 - s0;
  float len = length(d);
  vec2 dir = len > 0.001 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float r0 = nodePx(as.w, u_zoom * k0);
  float r1 = nodePx(at.w, u_zoom * k1);
  if (len > r0 + r1 + 2.0) {
    s0 += dir * r0 * 0.85;
    s1 -= dir * r1 * 0.85;
  }

  float w = a_rw.y;
  float kz = clamp(sqrt(0.5 * (k0 + k1)), 0.65, 1.6);
  // Hairlines: they barely thicken as you zoom in, so a dense graph stays a fine web.
  float width = (rel == 0 ? 0.5 : 0.8) * clamp(pow(u_zoom * kz, 0.25), 0.8, 1.35);
  float alpha = rel == 0 ? u_similarA * (0.35 + 0.65 * smoothstep(0.62, 0.95, w)) : u_linkA;
  if (rel == 4) alpha *= 0.65;
  if (basis == 2) alpha *= 0.85;
  if (basis == 3) alpha *= 0.7;
  float fog = fogAt(0.5 * (v0.z + v1.z));
  if (lit) {
    alpha = max(alpha * 2.4, rel == 0 ? 0.55 : 0.9);
    width *= 1.8;
    fog = max(fog, 0.85);
  } else {
    // Where threads pile up (zoomed out over a dense constellation) each one fades, as the glow does.
    alpha *= u_edgeFade;
    if (ss.r == 0u || st.r == 0u) alpha *= u_dim * 0.7;
  }
  // Lines glow in front and recede into the dark (or the paper) behind.
  alpha *= shown * vis * near * mix(0.2, 1.0, fog * fog);

  float hw = width * 0.5 + 0.8 + 1.4 * u_additive;
  vec2 p = mix(s0, s1, a_corner.x) + nrm * a_corner.y * hw;
  float haze = (1.0 - fog) * 0.5;
  v_c0 = mix(as.rgb, u_fogColor, haze);
  v_c1 = mix(at.rgb, u_fogColor, haze);
  v_along = a_corner.x;
  v_across = a_corner.y * hw;
  v_halfw = width * 0.5;
  v_len = length(s1 - s0);
  v_alpha = alpha;
  v_rel = float(rel);
  v_basis = float(basis);
  v_lit = lit ? 1.0 : 0.0;
  gl_Position = toClip(p);
}`;

export const EDGE_FS = `${HEADER}
uniform float u_additive;
uniform float u_dpr;
uniform vec3 u_contra;
uniform vec3 u_thread;
uniform float u_threadMix;
in vec3 v_c0;
in vec3 v_c1;
in float v_along;
in float v_across;
in float v_halfw;
in float v_len;
in float v_alpha;
in float v_rel;
in float v_basis;
in float v_lit;
out vec4 o;
void main() {
  float aa = 0.6 / u_dpr + 0.25;
  float ax = abs(v_across);
  float a = 1.0 - smoothstep(v_halfw - aa, v_halfw + aa, ax);
  // A faint, tight luminous sheath around each line in dark space.
  float ex = max(ax - v_halfw, 0.0);
  a += u_additive * 0.12 * exp(-ex * ex / 1.1);
  vec3 c;
  // Threads lean toward one filament colour, most where they cross between projects (their ends' colours differ),
  // so the web reads as one fabric and the stars carry the hues. A lit thread keeps its records' colours.
  float between = clamp(length(v_c0 - v_c1) * 1.6, 0.0, 1.0);
  float toThread = u_threadMix * mix(0.6, 1.0, between) * (1.0 - 0.7 * v_lit);
  if (v_rel < 0.5) {
    c = mix(mix(v_c0, v_c1, v_along), u_thread, toThread);
    a *= 0.55 + 0.45 * sin(3.14159 * clamp(v_along, 0.0, 1.0));
  } else {
    c = mix(mix(v_c0, v_c1, smoothstep(0.0, 1.0, v_along)), u_thread, toThread * 0.45);
    a *= mix(0.3, 1.0, v_along);
    c = mix(c, vec3(1.0), 0.18 * v_lit * u_additive);
  }
  // A contradiction is warm, whatever the records' colours.
  if (v_rel > 4.5) c = mix(c, u_contra, 0.8);
  if (v_rel > 3.5 && v_rel < 4.5) a *= step(0.42, fract(v_along * v_len / 7.0)); // supersedes: dashed
  else if (v_basis > 2.5) a *= step(0.5, fract(v_along * v_len / 4.0)); // inferred by AI or a bot: dotted
  a *= v_alpha;
  o = vec4(c * a, a * (1.0 - u_additive));
}`;
export const NODE_VS = `${HEADER}
${CAMERA}
${TIME}
layout(location = 0) in vec2 a_corner;
layout(location = 1) in uint a_index;
uniform sampler2D u_pos;
uniform sampler2D u_attr;
uniform sampler2D u_meta;
uniform usampler2D u_state;
uniform float u_glow;
uniform float u_dim;
uniform float u_birth;
uniform float u_now;
uniform float u_shimmer;
uniform float u_additive;
uniform vec3 u_fogColor;
out vec2 v_px;
out float v_r;
out float v_halo;
out vec3 v_color;
out float v_glow;
out float v_alpha;
out float v_birth;
out float v_spike;
flat out uint v_flags;
flat out uint v_role;

void main() {
  ivec2 tc = texel(a_index);
  vec3 v = toView(texelFetch(u_pos, tc, 0).xyz);
  float near = nearFade(v.z);
  if (near <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec4 at = texelFetch(u_attr, tc, 0);
  vec4 me = texelFetch(u_meta, tc, 0);
  uvec4 st = texelFetch(u_state, tc, 0);
  uint flags = uint(me.y + 0.5);
  float vis = timeVis(me.z);
  float birth = u_birth * (1.0 - smoothstep(0.0, 0.05, u_time.y - me.z)) * step(me.z, u_time.y + u_tfade);

  float k = persp(v.z);
  uint role = st.g;
  bool focus = (role & 3u) != 0u;
  float fog = fogAt(v.z);
  // The focus and its neighbours cut through the haze.
  if (focus) fog = 1.0;
  else if (st.r == 2u) fog = max(fog, 0.82);

  float r = nodePx(at.w, u_zoom * k);
  if (focus) r *= 1.24;
  r *= mix(0.45, 1.0, vis);
  float fresh = me.x;
  float shimmer = 1.0 + u_shimmer * 0.22 * fresh * fresh * sin(u_now * 2.1 + me.w * 6.2832);
  // A star's light: a tight glow, brighter for recent records, never a floodlight.
  float glow = (0.1 + 0.5 * fresh) * u_glow * shimmer;
  if (st.r == 2u) glow = max(glow, 0.4) * 1.15;
  if (focus) glow = max(glow, 0.6) * 1.2;
  glow += birth * 1.1 * u_glow;
  glow *= mix(0.3, 1.0, fog);
  float halo = r * (1.6 + 2.4 * fresh + 1.6 * birth) + 2.5;
  if ((flags & 8u) != 0u) halo = max(halo, r * 2.2 + 3.0);
  // Diffraction flares: on the hubs (the most connected records), longer when recent; always on the focus.
  float spike = focus ? 1.0 : u_additive * (0.3 + 0.5 * fresh) * smoothstep(5.0, 9.0, at.w) * fog * vis;
  float ext = max(halo * 1.15, r * 1.75 + 9.0) + 1.5;
  if (spike > 0.01) ext = max(ext, r * 3.6 + 12.0);

  float alpha = mix(0.05, 1.0, vis) * near * mix(0.5, 1.0, fog);
  if (st.r == 0u) alpha *= u_dim;
  // Outside the neighbourhood being looked at: a faint speck, no glow, for context.
  if (st.r == 3u) {
    alpha *= 0.08;
    glow = 0.0;
    spike = 0.0;
  }

  v_px = a_corner * ext;
  v_r = r;
  v_halo = halo;
  v_color = mix(at.rgb, u_fogColor, (1.0 - fog) * 0.5);
  v_glow = glow;
  v_alpha = alpha;
  v_birth = birth;
  v_spike = spike;
  v_flags = flags;
  v_role = role;
  gl_Position = toClip(toScreen(v, k) + a_corner * ext);
}`;

export const NODE_FS = `${HEADER}
uniform float u_additive;
uniform float u_dpr;
uniform vec3 u_violet;
uniform vec3 u_amber;
uniform vec3 u_rim;
uniform vec3 u_select;
uniform vec3 u_match;
uniform vec3 u_lasso;
uniform float u_detail;
in vec2 v_px;
in float v_r;
in float v_halo;
in vec3 v_color;
in float v_glow;
in float v_alpha;
in float v_birth;
in float v_spike;
flat in uint v_flags;
flat in uint v_role;
out vec4 o;

void over(inout vec4 acc, vec3 c, float a) { acc = vec4(c * a, a) + acc * (1.0 - a); }
float ring(float d, float radius, float halfw, float aa) { return 1.0 - smoothstep(halfw - aa, halfw + aa, abs(d - radius)); }

void main() {
  float d = length(v_px);
  float r = v_r;
  float aa = 0.55 / u_dpr + 0.25;
  bool ai = (v_flags & 1u) != 0u;
  bool confirmed = (v_flags & 2u) != 0u;
  bool hollow = (v_flags & 4u) != 0u;
  bool stale = (v_flags & 8u) != 0u;
  bool fixedPos = (v_flags & 32u) != 0u;

  vec3 glowC = stale ? mix(v_color, u_amber, 0.8) : v_color;
  float x = max(d - r * 0.5, 0.0) / max(v_halo - r * 0.5, 1.0);
  // A tight glow with a faint tail: starlight, not a floodlight.
  float g = exp(-x * x * 5.0) * v_glow + exp(-x * 2.6) * v_glow * 0.08;
  vec4 acc = vec4(glowC * g, g * (1.0 - u_additive) * 0.55);

  if (v_spike > 0.01) {
    vec2 p = abs(v_px);
    float len = r * 3.4 + 10.0;
    float sp = exp(-p.y / 0.55) * max(0.0, 1.0 - p.x / len) + exp(-p.x / 0.55) * max(0.0, 1.0 - p.y / len);
    sp *= sp * smoothstep(r * 0.5, r * 1.2, d) * v_spike;
    vec3 sc = mix(glowC, vec3(1.0), 0.5 * u_additive);
    acc += vec4(sc * sp * (0.35 + 0.45 * u_additive), sp * (1.0 - u_additive) * 0.45);
  }

  if (stale) {
    // A warm ember: a soft amber corona hugging the star, brightest just outside it.
    float e = exp(-pow(max(d - r, 0.0) / max(2.0, r * 0.75), 2.0)) * step(r * 0.9, d) * 0.6;
    acc += vec4(u_amber * e, e * (1.0 - u_additive) * 0.8);
  }

  // The star itself, white-hot at its heart in dark space. Confirmed records are crisp and full; AI-written ones a
  // little softer and dimmer; ones not yet reviewed are hollow.
  float edge = confirmed ? aa : max(aa, r * 0.35);
  float core = 1.0 - smoothstep(r - edge, r + aa, d);
  float t = clamp(d / max(r, 0.001), 0.0, 1.0);
  float heat = hollow ? 0.0 : (1.0 - t * t) * (confirmed ? 0.75 : 0.5);
  vec3 body = mix(v_color, vec3(1.0), heat * mix(0.35, 1.0, u_additive));
  float coreA = core;
  if (!confirmed) {
    body *= mix(1.0, 0.85, u_additive);
    coreA *= 0.88;
  }
  if (hollow) coreA *= mix(0.25, 1.0, smoothstep(r * 0.35, r * 0.75, d));
  over(acc, body, coreA);
  if (fixedPos && r > 2.5) {
    vec3 pin = u_additive > 0.5 ? vec3(0.03, 0.04, 0.09) : u_rim;
    over(acc, pin, (1.0 - smoothstep(r * 0.3 - aa, r * 0.3 + aa, d)) * 0.85);
  }

  // AI-written: a faint violet ring, shown once you are zoomed in.
  float ringR = r + max(2.0, r * 0.5);
  if (ai && u_detail > 0.01) over(acc, u_violet, ring(d, ringR, 0.45, aa) * 0.6 * u_detail);

  float outer = ai ? mix(r + 3.0, ringR + 2.5, u_detail) : r + 3.0;
  if ((v_role & 8u) != 0u) {
    float ang = atan(v_px.y, v_px.x);
    float dash = step(0.5, fract(ang / 6.2832 * 14.0));
    over(acc, u_lasso, ring(d, outer + 1.5, 0.8, aa) * dash);
  }
  if ((v_role & 4u) != 0u) {
    over(acc, u_match, ring(d, outer + 1.5, 1.0, aa));
    over(acc, u_match, exp(-pow((d - outer - 1.5) / 3.0, 2.0)) * 0.35 * u_additive);
  }
  if ((v_role & 3u) != 0u) {
    float a = (v_role & 2u) != 0u ? 1.0 : 0.7;
    over(acc, u_select, ring(d, outer + 4.0, 0.85, aa) * a);
  }

  o = acc * v_alpha;
}`;
