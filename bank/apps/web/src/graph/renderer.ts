import type { ThemeSpec } from './palette';
import { BG_FS, BG_VS, CLOUD_FS, CLOUD_VS, DUST_FS, DUST_VS, EDGE_FS, EDGE_VS, HULL_FS, HULL_VS, NODE_FS, NODE_VS, SKY_FS, SKY_SIZE, SKY_VS, TEXW } from './shaders';

export class GraphUnsupportedError extends Error {}

/** The orbit camera as the shaders see it. */
export interface Camera {
  /** World-to-view rotation, column-major. */
  rot: Float32Array;
  target: Float32Array;
  /** CSS px per world unit at the target's depth. */
  zoom: number;
  /** Camera distance from the target, in world units. */
  dist: number;
  /** Where the target lands on screen (CSS px). */
  px: number;
  py: number;
  /** zoom * dist: CSS px per unit of view-space slope. */
  focal: number;
  /** Rough radius of the graph, the scale for depth cues. */
  range: number;
  /** Depth multiplier, below 1 only while the graph rises out of its flat intro. */
  zscale: number;
  yaw: number;
  pitch: number;
}

export interface Frame {
  cam: Camera;
  width: number;
  height: number;
  dpr: number;
  timeLo: number;
  timeHi: number;
  timeFade: number;
  birth: number;
  now: number;
  shimmer: number;
  /** 1 lets stars and dust twinkle; 0 holds them still. */
  twinkle: number;
  relMask: number;
  /** 0 hides links inferred by AI or a bot. */
  inferred: number;
  /** The share of edges shown, the most important first (1: all). */
  edgeCut: number;
  /** Edge alpha multiplier, lowered where threads pile up. */
  edgeFade: number;
  /** Glow multiplier, lowered where glows pile up. */
  glow: number;
  /** 0 from afar, 1 zoomed in: fine marks such as the AI ring fade in with it. */
  detail: number;
  dustCenter: [number, number, number];
  dustScale: number;
  theme: ThemeSpec;
}

type Uniforms = Record<string, WebGLUniformLocation | null>;
interface Prog {
  p: WebGLProgram;
  u: Uniforms;
}

/** Floats per cloud instance: centre xyz + radius, rgb + alpha, seed + kind. */
export const CLOUD_STRIDE = 10;
const MOTES = 3600;
const HAZE = 650;
const DUST_COUNT = MOTES + HAZE;
const DUST_STRIDE = 7;

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Motes for the galactic dust, in units of the graph's radius: three logarithmic spiral arms, a
 * diffuse disc and a thin halo above and below it, then soft gas puffs that trace the arms.
 * Motes have a size in px; puffs a negative size, as a fraction of the galaxy's radius, so they
 * grow with zoom like real clouds. Seeded, so every visit shows the same galaxy.
 */
function galaxyDust(): Float32Array {
  const rnd = mulberry32(0x7b3a91);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const out = new Float32Array(DUST_COUNT * DUST_STRIDE);
  const ARMS = 3;
  for (let i = MOTES; i < DUST_COUNT; i++) {
    const t = 0.1 + Math.pow(rnd(), 0.9) * 1.25;
    const arm = Math.floor(rnd() * ARMS);
    const ang = (arm * 2 * Math.PI) / ARMS + Math.log(t) * 2.1 + gauss() * 0.13;
    const rr = t * (1 + gauss() * 0.045);
    const size = -(0.07 + rnd() * 0.1) * (1.2 - t * 0.35);
    const bright = (0.03 + 0.05 * rnd()) * (1.3 - t * 0.6);
    out.set([Math.cos(ang) * rr, Math.sin(ang) * rr, gauss() * 0.03, size, bright, 2 + Math.min(1, t / 1.2), rnd()], i * DUST_STRIDE);
  }
  for (let i = 0; i < MOTES; i++) {
    const kind = rnd();
    let x: number;
    let y: number;
    let z: number;
    let size: number;
    let bright: number;
    let hue: number;
    if (kind < 0.68) {
      const t = 0.06 + Math.pow(rnd(), 0.8) * 1.3;
      const arm = Math.floor(rnd() * ARMS);
      const ang = (arm * 2 * Math.PI) / ARMS + Math.log(t) * 2.1 + gauss() * 0.17 * (0.6 + t * 0.5);
      const rr = t * (1 + gauss() * 0.06);
      x = Math.cos(ang) * rr;
      y = Math.sin(ang) * rr;
      z = gauss() * 0.045 * (1.3 - t * 0.5);
      size = rnd() < 0.05 ? 2.6 + rnd() * 1.2 : 1.1 + rnd() * 1.5;
      bright = (0.35 + 0.65 * rnd()) * (1.15 - t * 0.45);
      hue = rnd() < 0.5 ? rnd() * 0.35 : 0.65 + rnd() * 0.35;
    } else if (kind < 0.9) {
      const rr = Math.sqrt(rnd()) * 1.55;
      const ang = rnd() * 2 * Math.PI;
      x = Math.cos(ang) * rr;
      y = Math.sin(ang) * rr;
      z = gauss() * 0.07;
      size = 1 + rnd() * 1.2;
      bright = 0.22 + 0.4 * rnd();
      hue = rnd();
    } else {
      const u = rnd() * 2 - 1;
      const ang = rnd() * 2 * Math.PI;
      const rr = 0.4 + rnd() * 1.5;
      const s = Math.sqrt(1 - u * u);
      x = Math.cos(ang) * s * rr;
      y = Math.sin(ang) * s * rr;
      z = u * rr * 0.55;
      size = 1 + rnd();
      bright = 0.18 + 0.35 * rnd();
      hue = rnd();
    }
    out.set([x, y, z, size, bright, hue, rnd()], i * DUST_STRIDE);
  }
  return out;
}

/** Tileable value-noise fbm, single channel, for the texture of the project clouds. */
function noiseTexture(size: number): Uint8Array {
  const rnd = mulberry32(0x51f15e);
  const acc = new Float32Array(size * size);
  let amp = 1;
  for (let o = 0; o < 5; o++) {
    const p = 4 << o;
    const lat = new Float32Array(p * p);
    for (let k = 0; k < lat.length; k++) lat[k] = rnd();
    for (let y = 0; y < size; y++) {
      const fy = (y / size) * p;
      const iy = Math.floor(fy);
      let ty = fy - iy;
      ty = ty * ty * (3 - 2 * ty);
      const y0 = iy % p;
      const y1 = (iy + 1) % p;
      for (let x = 0; x < size; x++) {
        const fx = (x / size) * p;
        const ix = Math.floor(fx);
        let tx = fx - ix;
        tx = tx * tx * (3 - 2 * tx);
        const x0 = ix % p;
        const x1 = (ix + 1) % p;
        const a = lat[y0 * p + x0]! + (lat[y0 * p + x1]! - lat[y0 * p + x0]!) * tx;
        const b = lat[y1 * p + x0]! + (lat[y1 * p + x1]! - lat[y1 * p + x0]!) * tx;
        acc[y * size + x]! += amp * (a + (b - a) * ty);
      }
    }
    amp *= 0.5;
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of acc) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const out = new Uint8Array(size * size);
  for (let k = 0; k < acc.length; k++) out[k] = Math.round(((acc[k]! - lo) / Math.max(hi - lo, 1e-6)) * 255);
  return out;
}

const NOISE_SIZE = 128;

/**
 * Raw WebGL2 drawing: the sky (nebula cube, stars), project clouds and the galactic core, dust,
 * topic halos, instanced edges and instanced nodes. Keeps a CPU copy of everything it uploads so
 * a lost context can be rebuilt without asking the caller.
 */
export class Renderer {
  readonly gl: WebGL2RenderingContext;
  private bg!: Prog;
  private sky!: Prog;
  private cloud!: Prog;
  private dust!: Prog;
  private hull!: Prog;
  private edge!: Prog;
  private node!: Prog;
  private texPos!: WebGLTexture;
  private texAttr!: WebGLTexture;
  private texMeta!: WebGLTexture;
  private texState!: WebGLTexture;
  private texNoise!: WebGLTexture;
  private texSky!: WebGLTexture;
  private fbo!: WebGLFramebuffer;
  private vaoBg!: WebGLVertexArrayObject;
  private vaoNode!: WebGLVertexArrayObject;
  private vaoEdge!: WebGLVertexArrayObject;
  private vaoHull!: WebGLVertexArrayObject;
  private vaoCloud!: WebGLVertexArrayObject;
  private vaoDust!: WebGLVertexArrayObject;
  private bufOrder!: WebGLBuffer;
  private bufEnds!: WebGLBuffer;
  private bufRw!: WebGLBuffer;
  private bufRb!: WebGLBuffer;
  private bufHull!: WebGLBuffer;
  private bufCloud!: WebGLBuffer;
  private bufCorner!: WebGLBuffer;
  private bufEdgeCorner!: WebGLBuffer;
  private skyKey = '';

  private n = 0;
  private m = 0;
  private rows = 1;
  private posData = new Float32Array(TEXW * 3);
  private attrData = new Float32Array(TEXW * 4);
  private metaData = new Float32Array(TEXW * 4);
  private stateData = new Uint8Array(TEXW * 4);
  private order: Uint32Array = new Uint32Array(0);
  private ends: Uint32Array = new Uint32Array(0);
  private rw: Float32Array = new Float32Array(0);
  private rb: Float32Array = new Float32Array(0);
  private hullData: Float32Array = new Float32Array(0);
  private hullVerts = 0;
  private hullCap = 0;
  private orderCap = 0;
  private cloudData: Float32Array = new Float32Array(0);
  private cloudCount = 0;
  private readonly dustData = galaxyDust();
  private readonly noiseData = noiseTexture(NOISE_SIZE);
  lost = false;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, premultipliedAlpha: true, powerPreference: 'high-performance' });
    if (!gl) throw new GraphUnsupportedError('WebGL2 is not available in this browser.');
    this.gl = gl;
    this.init();
  }

  /** (Re)creates every GL object and re-uploads the CPU copies. */
  init(): void {
    const gl = this.gl;
    this.bg = this.program(BG_VS, BG_FS);
    this.sky = this.program(SKY_VS, SKY_FS);
    this.cloud = this.program(CLOUD_VS, CLOUD_FS);
    this.dust = this.program(DUST_VS, DUST_FS);
    this.hull = this.program(HULL_VS, HULL_FS);
    this.edge = this.program(EDGE_VS, EDGE_FS);
    this.node = this.program(NODE_VS, NODE_FS);
    this.texPos = this.texture();
    this.texAttr = this.texture();
    this.texMeta = this.texture();
    this.texState = this.texture();

    this.texNoise = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.texNoise);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, NOISE_SIZE, NOISE_SIZE, 0, gl.RED, gl.UNSIGNED_BYTE, this.noiseData);

    this.texSky = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.texSky);
    gl.texStorage2D(gl.TEXTURE_CUBE_MAP, 1, gl.RGBA8, SKY_SIZE, SKY_SIZE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.fbo = gl.createFramebuffer()!;
    this.skyKey = '';

    this.vaoBg = gl.createVertexArray()!;

    this.bufCorner = this.buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
    this.bufEdgeCorner = this.buffer(new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]));

    this.vaoNode = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoNode);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufCorner);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.bufOrder = gl.createBuffer()!;
    this.orderCap = 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufOrder);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
    gl.vertexAttribDivisor(1, 1);

    this.vaoEdge = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoEdge);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufEdgeCorner);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.bufEnds = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufEnds);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 2, gl.UNSIGNED_INT, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    this.bufRw = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufRw);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(2, 1);
    this.bufRb = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufRb);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(3, 1);

    this.vaoHull = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoHull);
    this.bufHull = gl.createBuffer()!;
    this.hullCap = 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufHull);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    this.vaoCloud = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoCloud);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufCorner);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.bufCloud = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufCloud);
    const cs = CLOUD_STRIDE * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, cs, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, cs, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, cs, 32);
    gl.vertexAttribDivisor(3, 1);

    this.vaoDust = gl.createVertexArray()!;
    gl.bindVertexArray(this.vaoDust);
    this.buffer(this.dustData);
    const ds = DUST_STRIDE * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, ds, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, ds, 12);
    gl.bindVertexArray(null);

    this.uploadTextures();
    this.uploadEdges();
    this.uploadOrder();
    this.uploadHulls();
    this.uploadClouds();
    this.lost = false;
  }

  private program(vs: string, fs: string): Prog {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(s) ?? ''}`);
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`Program link failed: ${gl.getProgramInfoLog(p) ?? ''}`);
    const u: Uniforms = {};
    const count = (gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number) ?? 0;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(p, i);
      if (info) u[info.name] = gl.getUniformLocation(p, info.name);
    }
    // Uniforms the compiler optimised away resolve to null, which WebGL ignores.
    return { p, u: new Proxy(u, { get: (o, k) => o[k as string] ?? null }) };
  }

  private texture(): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  private buffer(data: Float32Array): WebGLBuffer {
    const gl = this.gl;
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return b;
  }

  private uploadTextures(): void {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, this.texPos);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB32F, TEXW, this.rows, 0, gl.RGB, gl.FLOAT, this.posData);
    gl.bindTexture(gl.TEXTURE_2D, this.texAttr);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, TEXW, this.rows, 0, gl.RGBA, gl.FLOAT, this.attrData);
    gl.bindTexture(gl.TEXTURE_2D, this.texMeta);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, TEXW, this.rows, 0, gl.RGBA, gl.FLOAT, this.metaData);
    gl.bindTexture(gl.TEXTURE_2D, this.texState);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, TEXW, this.rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, this.stateData);
  }

  private uploadEdges(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufEnds);
    gl.bufferData(gl.ARRAY_BUFFER, this.ends.length ? this.ends : new Uint32Array(2), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufRw);
    gl.bufferData(gl.ARRAY_BUFFER, this.rw.length ? this.rw : new Float32Array(2), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufRb);
    gl.bufferData(gl.ARRAY_BUFFER, this.rb.length ? this.rb : new Float32Array(2), gl.STATIC_DRAW);
  }

  /** Runs every frame while the camera moves, so the buffer is only reallocated when it grows. */
  private uploadOrder(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufOrder);
    if (this.order.length > this.orderCap || this.orderCap === 0) {
      this.orderCap = Math.max(this.order.length, 1);
      gl.bufferData(gl.ARRAY_BUFFER, this.orderCap * 4, gl.DYNAMIC_DRAW);
    }
    if (this.order.length) gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.order);
  }

  private uploadHulls(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufHull);
    if (this.hullData.length > this.hullCap) {
      this.hullCap = Math.max(this.hullData.length, this.hullCap * 2, 1024);
      gl.bufferData(gl.ARRAY_BUFFER, this.hullCap * 4, gl.DYNAMIC_DRAW);
    }
    if (this.hullData.length) gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.hullData);
  }

  private uploadClouds(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufCloud);
    gl.bufferData(gl.ARRAY_BUFFER, this.cloudData.length ? this.cloudData : new Float32Array(CLOUD_STRIDE), gl.DYNAMIC_DRAW);
  }

  /** Sizes the node textures and loads static attributes: rgb + radius, and fresh/flags/createdT/phase. */
  setNodes(n: number, attr: Float32Array, meta: Float32Array): void {
    this.n = n;
    this.rows = Math.max(1, Math.ceil(n / TEXW));
    const cells = TEXW * this.rows;
    this.posData = new Float32Array(cells * 3);
    this.attrData = new Float32Array(cells * 4);
    this.attrData.set(attr);
    this.metaData = new Float32Array(cells * 4);
    this.metaData.set(meta);
    this.stateData = new Uint8Array(cells * 4);
    if (!this.lost) this.uploadTextures();
  }

  setAttr(attr: Float32Array): void {
    this.attrData.set(attr);
    if (this.lost) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texAttr);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TEXW, this.rows, gl.RGBA, gl.FLOAT, this.attrData);
  }

  /** x, y, z per node. */
  setPositions(pos: Float32Array): void {
    this.posData.set(pos.length > this.posData.length ? pos.subarray(0, this.posData.length) : pos);
    if (this.lost) return;
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, this.texPos);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TEXW, this.rows, gl.RGB, gl.FLOAT, this.posData);
  }

  setState(state: Uint8Array): void {
    this.stateData.set(state);
    if (this.lost) return;
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, this.texState);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TEXW, this.rows, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, this.stateData);
  }

  /** Node draw order, back to front. */
  setOrder(order: Uint32Array): void {
    this.order = order;
    if (!this.lost) this.uploadOrder();
  }

  /** Per edge: its two nodes; relation code and weight; rank (0 shows first) and basis (types.ts BASIS). */
  setEdges(ends: Uint32Array, rw: Float32Array, rb: Float32Array): void {
    this.ends = ends;
    this.rw = rw;
    this.rb = rb;
    this.m = rw.length / 2;
    if (!this.lost) this.uploadEdges();
  }

  /** Interleaved x, y (CSS px), r, g, b, a (premultiplied) triangles. */
  setHulls(data: Float32Array, verts: number): void {
    this.hullData = data;
    this.hullVerts = verts;
    if (!this.lost) this.uploadHulls();
  }

  /** CLOUD_STRIDE floats per cloud. */
  setClouds(data: Float32Array, count: number): void {
    this.cloudData = data;
    this.cloudCount = count;
    if (!this.lost) this.uploadClouds();
  }

  resize(width: number, height: number): void {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  /** Paints the nebula into the sky cube; once per theme (and after a lost context). */
  private renderSky(t: ThemeSpec): void {
    const gl = this.gl;
    this.skyKey = t.name;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, SKY_SIZE, SKY_SIZE);
    gl.disable(gl.BLEND);
    gl.useProgram(this.sky.p);
    const u = this.sky.u;
    gl.uniform1f(u.u_size!, SKY_SIZE);
    gl.uniform3fv(u.u_nebA!, t.nebulaA);
    gl.uniform3fv(u.u_nebB!, t.nebulaB);
    gl.uniform3fv(u.u_band!, t.band);
    gl.bindVertexArray(this.vaoBg);
    for (let f = 0; f < 6; f++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, this.texSky, 0);
      gl.uniform1i(u.u_face!, f);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  draw(f: Frame): void {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return;
    const t = f.theme;
    const c = f.cam;
    if (this.skyKey !== t.name) this.renderSky(t);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.bindTextures();

    gl.useProgram(this.bg.p);
    const ub = this.bg.u;
    gl.uniform2f(ub.u_res!, this.canvas.width, this.canvas.height);
    gl.uniform2f(ub.u_view!, f.width, f.height);
    gl.uniform2f(ub.u_principal!, c.px, c.py);
    gl.uniform1f(ub.u_focal!, c.focal);
    gl.uniform1f(ub.u_dpr!, f.dpr);
    gl.uniformMatrix3fv(ub.u_rot!, false, c.rot);
    gl.uniform3fv(ub.u_inner!, t.bgInner);
    gl.uniform3fv(ub.u_outer!, t.bgOuter);
    gl.uniform1f(ub.u_nebula!, t.nebula);
    gl.uniform1f(ub.u_additive!, t.additive);
    gl.uniform1f(ub.u_stars!, t.stars);
    gl.uniform1f(ub.u_time!, f.now);
    gl.uniform1f(ub.u_twinkle!, f.twinkle);
    gl.uniform1i(ub.u_sky!, 5);
    gl.bindVertexArray(this.vaoBg);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    if (this.cloudCount > 0) {
      gl.useProgram(this.cloud.p);
      const u = this.cloud.u;
      this.camera(u, f);
      gl.uniform1f(u.u_pitch!, c.pitch);
      gl.uniform1f(u.u_spin!, c.yaw);
      gl.uniform1f(u.u_additive!, t.additive);
      gl.uniform1i(u.u_noise!, 4);
      gl.bindVertexArray(this.vaoCloud);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.cloudCount);
    }

    if (t.dust > 0 && f.dustScale > 0) {
      gl.useProgram(this.dust.p);
      const u = this.dust.u;
      this.camera(u, f);
      gl.uniform3fv(u.u_dustCenter!, f.dustCenter);
      gl.uniform1f(u.u_dustScale!, f.dustScale);
      gl.uniform1f(u.u_dustAlpha!, t.dust);
      gl.uniform1f(u.u_hazeAlpha!, t.haze);
      gl.uniform3fv(u.u_dustA!, t.dustA);
      gl.uniform3fv(u.u_dustB!, t.dustB);
      gl.uniform3fv(u.u_dustCore!, t.additive ? t.core : t.dustA);
      gl.uniform1f(u.u_time!, f.now);
      gl.uniform1f(u.u_twinkle!, f.twinkle);
      gl.uniform1f(u.u_additive!, t.additive);
      gl.bindVertexArray(this.vaoDust);
      gl.drawArrays(gl.POINTS, 0, DUST_COUNT);
    }

    if (this.hullVerts > 0) {
      gl.useProgram(this.hull.p);
      gl.uniform2f(this.hull.u.u_view!, f.width, f.height);
      gl.bindVertexArray(this.vaoHull);
      gl.drawArrays(gl.TRIANGLES, 0, this.hullVerts);
    }

    if (this.m > 0 && f.relMask !== 0) {
      gl.useProgram(this.edge.p);
      const u = this.edge.u;
      this.camera(u, f);
      this.textureUniforms(u);
      gl.uniform2f(u.u_time!, f.timeLo, f.timeHi);
      gl.uniform1f(u.u_tfade!, f.timeFade);
      gl.uniform1i(u.u_mask!, f.relMask);
      gl.uniform1f(u.u_inferred!, f.inferred);
      gl.uniform1f(u.u_cut!, f.edgeCut);
      gl.uniform1f(u.u_edgeFade!, f.edgeFade);
      gl.uniform3fv(u.u_contra!, t.contra);
      gl.uniform3fv(u.u_thread!, t.thread);
      gl.uniform1f(u.u_threadMix!, t.threadMix);
      gl.uniform1f(u.u_similarA!, t.edgeSimilar);
      gl.uniform1f(u.u_linkA!, t.edgeLink);
      gl.uniform1f(u.u_dim!, t.dim);
      gl.uniform1f(u.u_additive!, t.additive);
      gl.uniform3fv(u.u_fogColor!, t.fog);
      gl.bindVertexArray(this.vaoEdge);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.m);
    }

    if (this.n > 0) {
      gl.useProgram(this.node.p);
      const u = this.node.u;
      this.camera(u, f);
      this.textureUniforms(u);
      gl.uniform2f(u.u_time!, f.timeLo, f.timeHi);
      gl.uniform1f(u.u_tfade!, f.timeFade);
      gl.uniform1f(u.u_glow!, t.glow * f.glow);
      gl.uniform1f(u.u_detail!, f.detail);
      gl.uniform1f(u.u_dim!, t.dim);
      gl.uniform1f(u.u_birth!, f.birth);
      gl.uniform1f(u.u_now!, f.now);
      gl.uniform1f(u.u_shimmer!, f.shimmer);
      gl.uniform1f(u.u_additive!, t.additive);
      gl.uniform3fv(u.u_fogColor!, t.fog);
      gl.uniform3fv(u.u_violet!, t.violet);
      gl.uniform3fv(u.u_amber!, t.amber);
      gl.uniform3fv(u.u_rim!, t.rim);
      gl.uniform3fv(u.u_select!, t.select);
      gl.uniform3fv(u.u_match!, t.match);
      gl.uniform3fv(u.u_lasso!, t.lasso);
      gl.bindVertexArray(this.vaoNode);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, Math.min(this.order.length, this.n));
    }
    gl.bindVertexArray(null);
  }

  private camera(u: Uniforms, f: Frame): void {
    const gl = this.gl;
    const c = f.cam;
    gl.uniformMatrix3fv(u.u_rot ?? null, false, c.rot);
    gl.uniform3fv(u.u_target ?? null, c.target);
    gl.uniform2f(u.u_view ?? null, f.width, f.height);
    gl.uniform2f(u.u_principal ?? null, c.px, c.py);
    gl.uniform1f(u.u_zoom ?? null, c.zoom);
    gl.uniform1f(u.u_dist ?? null, c.dist);
    gl.uniform1f(u.u_dpr ?? null, f.dpr);
    gl.uniform1f(u.u_range ?? null, c.range);
    gl.uniform1f(u.u_zscale ?? null, c.zscale);
  }

  private bindTextures(): void {
    const gl = this.gl;
    const list = [this.texPos, this.texAttr, this.texMeta, this.texState, this.texNoise];
    list.forEach((t, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
    });
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.texSky);
    gl.activeTexture(gl.TEXTURE0);
  }

  private textureUniforms(u: Uniforms): void {
    const gl = this.gl;
    gl.uniform1i(u.u_pos ?? null, 0);
    gl.uniform1i(u.u_attr ?? null, 1);
    gl.uniform1i(u.u_meta ?? null, 2);
    gl.uniform1i(u.u_state ?? null, 3);
  }
}
