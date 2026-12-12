/**
 * Data preparation for in-browser Boltzmann seeding. Each function mirrors the server code it names
 * (api/bg_service.py, worker/checkpoint.py), so browser runs see the same training data as server runs.
 */

/** Same cap as api/bg_service.py MAX_TRAIN_FRAMES. */
export const MAX_TRAIN_FRAMES = 2000;
/** Same burn-in as BGRunner._job_frames: drop the first 10% of each replica. */
export const BURN_IN_FRACTION = 0.1;

/** One trajectory: frames[t] = flat Float32Array [x0,y0,z0,x1,…] of n_atom backbone atoms (N, CA, C per residue). */
export interface Frames {
  nAtom: number;
  frames: Float32Array[];
}

/** numpy's round(): halves go to the nearest even integer. */
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** _subsample: np.linspace(0, n-1, max).round() indices when there are more than `max` frames. */
export function subsample<T>(frames: T[], max: number): T[] {
  const n = frames.length;
  if (n <= max) return frames;
  const out: T[] = [];
  for (let k = 0; k < max; k++) {
    const v = max === 1 ? 0 : (k * (n - 1)) / (max - 1);
    out.push(frames[roundHalfEven(v)]);
  }
  return out;
}

/** _job_frames for one replica: drop int(0.1 * T) leading frames. */
export function dropBurnIn<T>(frames: T[]): T[] {
  return frames.slice(Math.floor(BURN_IN_FRACTION * frames.length));
}

/**
 * BGRunner._job_frames: for each replica in index order, drop its first int(0.1 * T) frames, then concatenate.
 * Browser runs and server jobs alike pass every replica (a single-replica run is just its own burn-in drop).
 */
export function jobFrames<T>(replicas: T[][]): T[] {
  const out: T[] = [];
  for (const r of replicas) out.push(...dropBurnIn(r));
  return out;
}

/** Training frames for one source: _subsample(_job_frames(...), max), where max is 2000 (or 2000 / n sources). */
export function sourceFrames<T>(replicas: T[][], max: number): T[] {
  return subsample(jobFrames(replicas), max);
}

/** Nested [[x,y,z], …] per frame: the layout upside-bg expects for traj_coords. */
export function toNested(f: Float32Array): number[][] {
  const out: number[][] = new Array(f.length / 3);
  for (let i = 0; i < out.length; i++) out[i] = [f[3 * i], f[3 * i + 1], f[3 * i + 2]];
  return out;
}

/** numpy.percentile with the default linear interpolation. */
function percentile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * (q / 100);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

/** _histogram: 24 bins between the 1st and 99th percentile, raw counts vs importance weights, each normalised. */
export function energyHistogram(
  energies: number[],
  weights: number[],
  nBins = 24
): { edges: number[]; raw: number[]; reweighted: number[] } | null {
  if (weights.length !== energies.length) return null;
  const e: number[] = [];
  const w: number[] = [];
  for (let i = 0; i < energies.length; i++) {
    if (Number.isFinite(energies[i]) && Number.isFinite(weights[i])) {
      e.push(energies[i]);
      w.push(weights[i]);
    }
  }
  if (e.length < 2) return null;
  const sorted = [...e].sort((a, b) => a - b);
  const lo = percentile(sorted, 1);
  let hi = percentile(sorted, 99);
  if (!(hi > lo)) hi = lo + 1;
  const edges = Array.from({ length: nBins + 1 }, (_, i) => lo + ((hi - lo) * i) / nBins);
  const raw = new Array(nBins).fill(0);
  const rw = new Array(nBins).fill(0);
  for (let i = 0; i < e.length; i++) {
    const x = Math.min(hi, Math.max(lo, e[i]));
    // np.histogram: half-open bins, the last bin also includes its right edge.
    let b = nBins - 1;
    for (let k = 0; k < nBins; k++) {
      if (x < edges[k + 1]) {
        b = k;
        break;
      }
    }
    raw[b] += 1;
    rw[b] += w[i];
  }
  const rs = Math.max(raw.reduce((a, b) => a + b, 0), 1);
  const ws = Math.max(rw.reduce((a, b) => a + b, 0), 1e-300);
  return {
    edges: edges.map((x) => round(x, 4)),
    raw: raw.map((x) => round(x / rs, 6)),
    reweighted: rw.map((x) => round(x / ws, 6)),
  };
}
