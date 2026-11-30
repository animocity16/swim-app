// Natrix rain nowcast: optical-flow style extrapolation of NEA radar frames.
//
// How it works
//   1. Each radar picture is turned into a grid of rain levels (0 = dry, 1-33).
//   2. We measure how the rain moved over the last ~30 minutes by matching
//      blocks of one frame against a later one (a simple optical flow).
//   3. The newest frame is pushed along that motion to draw the future.
//
// What it can NOT do: it never grows, weakens or creates rain. A thunderstorm
// that builds right on top of Singapore will not be predicted.
//
// Pure functions only (no browser or Node APIs) so it can be back-tested.

// Rain levels: 0 = dry, 1-33 = rain, -1 = unknown. Whole numbers are stored one byte
// per pixel to keep phone memory low.
export type Grid = {
  w: number;
  h: number;
  data: Int8Array | Float32Array;
};

export type MotionField = {
  cols: number;
  rows: number;
  spacing: number; // pixels between vectors
  u: Float32Array; // pixels per 5-minute step, +x = east
  v: Float32Array; // pixels per 5-minute step, +y = south
  matchScore: number; // 0..1, how well the blocks matched
  trackedBlocks: number;
  spread: number; // how much the blocks disagree, pixels per 5 minutes
};

// MSS colour scale, lightest to heaviest. Index + 1 = rain level.
export const RADAR_COLOURS: [number, number, number][] = [
  [0, 255, 255], [0, 239, 239], [0, 209, 213], [0, 186, 191], [0, 151, 154],
  [0, 131, 125], [0, 128, 69], [0, 137, 56], [0, 162, 53], [0, 183, 41],
  [0, 202, 17], [0, 218, 13], [0, 245, 7], [0, 255, 0], [67, 255, 65],
  [72, 255, 70], [255, 255, 59], [255, 255, 0], [255, 240, 0], [255, 220, 0],
  [255, 198, 0], [255, 178, 0], [255, 165, 0], [255, 138, 0], [255, 114, 0],
  [255, 73, 0], [255, 31, 0], [229, 0, 0], [193, 0, 0], [182, 0, 106],
  [210, 0, 165], [212, 0, 170], [255, 0, 255],
];

export const LEVEL_MODERATE = 15;
export const LEVEL_HEAVY = 23;

// A pixel counts as rain only if it is (almost) exactly one of the official colours.
// The small allowance covers browsers that nudge pixel values by a step or two.
const COLOUR_TOLERANCE = 2;
const colourCache = new Map<number, number>();

function levelForColour(r: number, g: number, b: number): number {
  const key = (r << 16) | (g << 8) | b;
  const hit = colourCache.get(key);
  if (hit !== undefined) return hit;
  const i = RADAR_COLOURS.findIndex(
    (c) =>
      Math.abs(c[0] - r) <= COLOUR_TOLERANCE &&
      Math.abs(c[1] - g) <= COLOUR_TOLERANCE &&
      Math.abs(c[2] - b) <= COLOUR_TOLERANCE
  );
  const level = i < 0 ? -1 : i + 1; // unrecognised colour = unknown, never rain
  if (colourCache.size < 5000) colourCache.set(key, level);
  return level;
}

/** Throws if too much of the picture is in colours we do not know (the scale may have changed). */
export function gridFromRgba(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Grid {
  if (rgba.length !== w * h * 4) throw new Error("Radar picture has an unexpected size");
  const data = new Int8Array(w * h);
  let opaque = 0;
  let unrecognised = 0;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128) continue;
    opaque++;
    data[i] = levelForColour(rgba[o], rgba[o + 1], rgba[o + 2]);
    if (data[i] < 0) unrecognised++;
  }
  if (unrecognised > Math.max(20, opaque * 0.005)) throw new Error("Radar picture uses unrecognised colours");
  return despeckle({ w, h, data });
}

// The official picture contains stray single dots (radar noise, not rain). At 1 km per
// pixel a real shower covers more than this, so tiny isolated clusters are removed.
export const MIN_CLUSTER = 4;

export function despeckle(g: Grid, minCluster = MIN_CLUSTER): Grid {
  const { w, h } = g;
  const data = g.data.slice();
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const cluster: number[] = [];
  for (let start = 0; start < data.length; start++) {
    if (seen[start] || g.data[start] <= 0) continue;
    stack.push(start);
    seen[start] = 1;
    cluster.length = 0;
    while (stack.length) {
      const i = stack.pop()!;
      cluster.push(i);
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (!seen[j] && g.data[j] > 0) {
            seen[j] = 1;
            stack.push(j);
          }
        }
      }
    }
    if (cluster.length < minCluster) for (const i of cluster) data[i] = 0;
  }
  return { w, h, data };
}

function halve(g: Grid): Grid {
  const w = g.w >> 1;
  const h = g.h >> 1;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = 2 * y * g.w + 2 * x;
      data[y * w + x] =
        (Math.max(0, g.data[i]) + Math.max(0, g.data[i + 1]) + Math.max(0, g.data[i + g.w]) + Math.max(0, g.data[i + g.w + 1])) / 4;
    }
  }
  return { w, h, data };
}

// Normalised cross-correlation between a block in `a` and the same block moved by (dx,dy) in `b`.
function correlate(a: Grid, b: Grid, x0: number, y0: number, size: number, dx: number, dy: number): number {
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  for (let y = y0; y < y0 + size; y++) {
    const by = y + dy;
    if (y < 0 || y >= a.h || by < 0 || by >= b.h) continue;
    for (let x = x0; x < x0 + size; x++) {
      const bx = x + dx;
      if (x < 0 || x >= a.w || bx < 0 || bx >= b.w) continue;
      const va = a.data[y * a.w + x];
      const vb = b.data[by * b.w + bx];
      sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb; n++;
    }
  }
  if (n < (size * size) / 2) return -1;
  const cov = sab - (sa * sb) / n;
  const va = saa - (sa * sa) / n;
  const vb = sbb - (sb * sb) / n;
  if (va <= 1e-6 || vb <= 1e-6) return -1;
  return cov / Math.sqrt(va * vb);
}

/**
 * frames: oldest first, evenly spaced 5 minutes apart (all the same size).
 * Returns null when there is not enough rain to measure movement.
 */
export function estimateMotion(frames: Grid[]): MotionField | null {
  if (frames.length < 3) return null;
  const small = frames.map(halve); // work at half resolution
  const LAG = Math.min(3, small.length - 1); // compare frames 15 minutes apart
  const BLOCK = 48;
  const STRIDE = 24;
  const SEARCH = 12; // half-res pixels per 15 min (about 100 km/h on the 240 km picture)
  const w = small[0].w;
  const h = small[0].h;
  const cols = Math.floor((w - BLOCK) / STRIDE) + 1;
  const rows = Math.floor((h - BLOCK) / STRIDE) + 1;
  const span = SEARCH * 2 + 1;

  const found: { col: number; row: number; dx: number; dy: number; weight: number; score: number }[] = [];

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x0 = col * STRIDE;
      const y0 = row * STRIDE;
      const total = new Float32Array(span * span);
      let pairs = 0;
      let rainy = 0;
      // Add up the match scores of several frame pairs: much steadier than one pair.
      for (let t = small.length - 1; t - LAG >= 0 && pairs < 4; t--) {
        const a = small[t - LAG];
        const b = small[t];
        let wet = 0;
        for (let y = y0; y < y0 + BLOCK; y++) {
          for (let x = x0; x < x0 + BLOCK; x++) if (a.data[y * w + x] > 0) wet++;
        }
        if (wet < BLOCK * BLOCK * 0.04) continue;
        for (let dy = -SEARCH; dy <= SEARCH; dy++) {
          for (let dx = -SEARCH; dx <= SEARCH; dx++) {
            total[(dy + SEARCH) * span + dx + SEARCH] += correlate(a, b, x0, y0, BLOCK, dx, dy);
          }
        }
        pairs++;
        rainy += wet;
      }
      if (!pairs) continue;

      let bi = 0;
      for (let i = 1; i < total.length; i++) if (total[i] > total[bi]) bi = i;
      const score = total[bi] / pairs;
      if (score < 0.3) continue;
      const ix = bi % span;
      const iy = Math.floor(bi / span);
      if (ix === 0 || iy === 0 || ix === span - 1 || iy === span - 1) continue; // hit the search edge

      // Sub-pixel refinement (fit a parabola through the best score and its neighbours).
      const sub = (l: number, c: number, r: number) => {
        const d = l - 2 * c + r;
        return Math.abs(d) < 1e-9 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / d));
      };
      const fx = ix + sub(total[bi - 1], total[bi], total[bi + 1]) - SEARCH;
      const fy = iy + sub(total[bi - span], total[bi], total[bi + span]) - SEARCH;

      found.push({
        col, row,
        dx: (fx * 2) / LAG, // full-res pixels per 5 minutes
        dy: (fy * 2) / LAG,
        weight: score * score * Math.sqrt(rainy / pairs),
        score,
      });
    }
  }

  if (found.length < 2) return null;

  // Typical movement across the whole picture, used to reject odd blocks.
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const mu = median(found.map((f) => f.dx));
  const mv = median(found.map((f) => f.dy));
  const good = found.filter((f) => Math.hypot(f.dx - mu, f.dy - mv) <= Math.max(2, Math.hypot(mu, mv)));
  if (good.length < 2) return null;

  let gu = 0, gv = 0, gw = 0;
  for (const f of good) { gu += f.dx * f.weight; gv += f.dy * f.weight; gw += f.weight; }
  gu /= gw;
  gv /= gw;
  const meanWeight = gw / good.length;

  // Smooth the vectors and fill empty areas, leaning towards the overall movement.
  const u = new Float32Array(cols * rows);
  const v = new Float32Array(cols * rows);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      let su = gu * meanWeight, sv = gv * meanWeight, sw = meanWeight;
      for (const f of good) {
        const d2 = (f.col - col) ** 2 + (f.row - row) ** 2;
        const wgt = f.weight * Math.exp(-d2 / 8);
        su += f.dx * wgt; sv += f.dy * wgt; sw += wgt;
      }
      u[row * cols + col] = su / sw;
      v[row * cols + col] = sv / sw;
    }
  }

  return {
    cols,
    rows,
    spacing: STRIDE * 2,
    u,
    v,
    matchScore: good.reduce((s, f) => s + f.score, 0) / good.length,
    trackedBlocks: good.length,
    spread: good.reduce((s, f) => s + Math.hypot(f.dx - gu, f.dy - gv), 0) / good.length,
  };
}

// Movement at a full-resolution pixel position (smooth between vectors).
export function motionAt(m: MotionField, x: number, y: number): [number, number] {
  const offset = m.spacing; // the first vector sits one stride in from the edge
  const gx = Math.max(0, Math.min(m.cols - 1, (x - offset) / m.spacing));
  const gy = Math.max(0, Math.min(m.rows - 1, (y - offset) / m.spacing));
  const x0 = Math.floor(gx), y0 = Math.floor(gy);
  const x1 = Math.min(m.cols - 1, x0 + 1), y1 = Math.min(m.rows - 1, y0 + 1);
  const ax = gx - x0, ay = gy - y0;
  const mix = (a: Float32Array) =>
    (a[y0 * m.cols + x0] * (1 - ax) + a[y0 * m.cols + x1] * ax) * (1 - ay) +
    (a[y1 * m.cols + x0] * (1 - ax) + a[y1 * m.cols + x1] * ax) * ay;
  return [mix(m.u), mix(m.v)];
}

/**
 * Push the latest frame forward. Returns one grid per requested lead time.
 * A value of -1 means "unknown": that rain would have to come from outside the radar picture.
 */
export function extrapolate(latest: Grid, m: MotionField, leadsMinutes: number[]): Grid[] {
  const { w, h } = latest;
  const maxSteps = Math.round(Math.max(...leadsMinutes) / 5);
  // Where did the air now at each pixel come from? Walk backwards step by step.
  const px = new Float32Array(w * h);
  const py = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { px[y * w + x] = x; py[y * w + x] = y; }

  const out: Grid[] = new Array(leadsMinutes.length);
  for (let step = 1; step <= maxSteps; step++) {
    for (let i = 0; i < px.length; i++) {
      const [du, dv] = motionAt(m, px[i], py[i]);
      px[i] -= du;
      py[i] -= dv;
    }
    for (let li = 0; li < leadsMinutes.length; li++) {
      if (Math.round(leadsMinutes[li] / 5) !== step) continue;
      const data = new Int8Array(w * h);
      for (let i = 0; i < data.length; i++) {
        const sx = Math.round(px[i]);
        const sy = Math.round(py[i]);
        data[i] = sx < 0 || sy < 0 || sx >= w || sy >= h ? -1 : latest.data[sy * w + sx];
      }
      out[li] = { w, h, data };
    }
  }
  return out;
}

// The area used to check recent accuracy: about 100 x 100 km around Singapore
// on the 480-pixel, 240 km radar picture.
export const CHECK_BOX = { x0: 175, y0: 190, x1: 275, y1: 290 };

/** Overlap of two rain maps inside the box: 1 = identical, 0 = no overlap. Null if no rain to compare. */
export function overlapScore(forecast: Grid, truth: Grid, box = CHECK_BOX): number | null {
  let hit = 0;
  let wrong = 0;
  for (let y = box.y0; y < box.y1; y++) {
    for (let x = box.x0; x < box.x1; x++) {
      const i = y * truth.w + x;
      if (forecast.data[i] < 0 || truth.data[i] < 0) continue;
      const a = forecast.data[i] > 0;
      const b = truth.data[i] > 0;
      if (a && b) hit++;
      else if (a || b) wrong++;
    }
  }
  return hit + wrong >= 100 ? hit / (hit + wrong) : null;
}

export type SelfCheck = {
  moved: number; // overlap of our 30-minute prediction made 30 minutes ago
  still: number; // overlap if we had assumed the rain did not move
};

/**
 * "How well did this method do just now?" Predicts the newest picture from the pictures
 * up to 30 minutes before it. frames: the past hour, oldest first, 5 minutes apart (13).
 */
export function selfCheck(frames: Grid[]): SelfCheck | null {
  if (frames.length < 10) return null;
  const earlier = frames.slice(0, -6);
  const motion = estimateMotion(earlier.slice(-7));
  if (!motion) return null;
  const start = earlier[earlier.length - 1];
  const truth = frames[frames.length - 1];
  const [predicted] = extrapolate(start, motion, [30]);
  const moved = overlapScore(predicted, truth);
  const still = overlapScore(start, truth);
  return moved === null || still === null ? null : { moved, still };
}

export type PointOutlook = {
  rainShare: number; // 0..1 share of nearby pixels with rain
  maxLevel: number;
  unknownShare: number;
};

/** Look at a circle around a point (pixels). Used for "will it rain at my pool". */
export function sampleAround(g: Grid, x: number, y: number, radius: number): PointOutlook {
  let n = 0, wet = 0, unknown = 0, maxLevel = 0;
  const r = Math.ceil(radius);
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > radius * radius) continue;
      const xi = Math.round(x) + dx;
      const yi = Math.round(y) + dy;
      n++;
      const val = xi < 0 || yi < 0 || xi >= g.w || yi >= g.h ? -1 : g.data[yi * g.w + xi];
      if (val < 0) unknown++;
      else if (val > 0) {
        wet++;
        if (val > maxLevel) maxLevel = val;
      }
    }
  }
  return {
    rainShare: n - unknown > 0 ? wet / (n - unknown) : 0,
    maxLevel,
    unknownShare: n ? unknown / n : 1,
  };
}
