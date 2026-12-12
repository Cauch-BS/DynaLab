/// <reference lib="webworker" />
/**
 * In-browser Boltzmann seeding (upside-bg compiled to WebAssembly).
 *
 * Pipeline, the same as the server's BGRunner._execute + the native CLI:
 *   read N/CA/C frames from the training runs' .up files (drop 10% burn-in, subsample to ≤ 2000)
 *   → train_sample (flow fit + samples, upside_bg_wasm)
 *   → score every sample with Upside's energy (upside.wasm deriv engine on a one-temperature oracle .up)
 *   → reweight_select (importance weights, ESS, one seed per replica temperature)
 * Timings come from performance.now(); the wasm modules have no clock.
 */
import { MAX_TRAIN_FRAMES, energyHistogram, sourceFrames, toNested } from "../lib/bgPrep";
import { AA3 } from "../lib/geometry";
import { wasmThreadCount } from "../lib/threads";

export interface BGSourceRun {
  label: string;
  /** One-letter sequence; empty = read it from the first replica's input/sequence. */
  fasta: string;
  /** One .up per replica, in replica-index order. */
  upBytesList: Uint8Array[];
}

export interface BGWorkerRequest {
  tier: "tier2" | "tier3";
  oracleUp: Uint8Array;
  sources: BGSourceRun[];
  targetFasta: string;
  targetTemperature: number;
  /** Sorted replica temperatures when the spec has more than one, else null (one seed). */
  ladder: number[] | null;
  nSamples: number;
  epochs: number;
  seed: number;
  /** Thread count override (benchmarks); default wasmThreadCount(). 1 forces the single-threaded build. */
  threads?: number;
}

export type BGPhase = "loading" | "reading" | "training" | "scoring" | "reweighting";

export interface BGWorkerResult {
  backend: "flex-wasm";
  metrics: Record<string, number>;
  seeds: { replica_index: number; temperature: number; energy: number; rg: number }[];
  seed_coords: number[][][];
  energy_histogram: { edges: number[]; raw: number[]; reweighted: number[] } | null;
  n_train_frames: number;
  energy_nonfinite: number;
}

interface TrainOut {
  n_res: number;
  n_atom: number;
  torsion_dim: number;
  initial_nll: number;
  final_nll: number;
  best_val_nll: number;
  sample_coords: number[][];
  rg: number[];
  log_q: number[];
}

interface ReweightOut {
  ess: number;
  ess_fraction: number;
  ess_raw: number;
  ess_fraction_raw: number;
  n_clipped: number;
  mean_energy_raw: number;
  mean_energy_reweighted: number;
  min_energy: number;
  seed_indices: number[];
  normalized_weights: number[];
}

const post = (msg: unknown, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(msg, transfer);
const phase = (p: BGPhase, detail = "", done?: number, total?: number) => post({ type: "phase", phase: p, detail, done, total });

async function openUp(up: Uint8Array) {
  const hdf5 = await import("jsfive");
  const buf = up.buffer.slice(up.byteOffset, up.byteOffset + up.byteLength);
  return new hdf5.File(buf as ArrayBuffer, "run.up");
}

/** One-letter sequence from a .up's input/sequence (three-letter residue names). */
async function readSequence(up: Uint8Array): Promise<string> {
  const f = await openUp(up);
  const ds = f.get("input/sequence");
  if (!ds) throw new Error("The job's .up file has no input/sequence");
  const names = Array.from(ds.value as ArrayLike<unknown>, (v) => String(v).trim().toUpperCase());
  return names.map((n) => AA3[n] ?? "X").join("");
}

/** stitch_trajectory: output_previous_0…, then output; frame 0 of each continuation duplicates the last state. */
async function readBackbone(up: Uint8Array): Promise<Float32Array[]> {
  const f = await openUp(up);
  const groups: string[] = [];
  for (let i = 0; f.keys.includes(`output_previous_${i}`); i++) groups.push(`output_previous_${i}`);
  if (f.keys.includes("output")) groups.push("output");
  const out: Float32Array[] = [];
  let slices = 0;
  for (const g of groups) {
    const ds = f.get(`${g}/pos`);
    if (!ds) continue;
    const shape: number[] = ds.shape; // (T, 1, n_atom, 3)
    if (!shape || shape.length !== 4 || shape[0] === 0) continue;
    const per = shape[2] * 3;
    const flat = Float32Array.from(ds.value as ArrayLike<number>);
    for (let t = slices === 0 ? 0 : 1; t < shape[0]; t++) out.push(flat.subarray(t * shape[1] * per, t * shape[1] * per + per));
    slices += 1;
  }
  if (!out.length) throw new Error("The run's .up file has no trajectory frames");
  return out;
}

self.onmessage = async (event: MessageEvent<{ type: "run"; payload: BGWorkerRequest }>) => {
  if (event.data?.type !== "run") return;
  const req = event.data.payload;
  const t0 = performance.now();
  try {
    // ---- load both WASM modules (same base-path handling as upsideWorker) ----
    phase("loading");
    const base = new URL(import.meta.env.BASE_URL, self.location.origin);
    // Cross-origin-isolated pages get the multithreaded build (bg/threads/, wasm-bindgen-rayon);
    // anything else, or a failure to start its pool, falls back to the single-threaded build (bg/).
    const loadBg = async (dir: string) => {
      const m = await import(/* @vite-ignore */ new URL(`${dir}upside_bg_wasm.js`, base).href);
      await m.default({ module_or_path: new URL(`${dir}upside_bg_wasm_bg.wasm`, base).href });
      return m;
    };
    let threads = 1;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let bg: any = null;
    const want = req.threads ?? wasmThreadCount();
    if (want > 1) {
      try {
        bg = await loadBg("bg/threads/");
        await bg.initThreadPool(want);
        threads = want;
      } catch {
        bg = null; // fall through to the single-threaded build
      }
    }
    if (!bg) bg = await loadBg("bg/");
    const wasmBase = new URL("wasm/", base);
    const { default: createUpsideWasm } = await import(/* @vite-ignore */ new URL("upside.mjs", wasmBase).href);
    const mod = await createUpsideWasm({ locateFile: (file: string) => new URL(file, wasmBase).href, print: () => {}, printErr: () => {} });
    const tLoad = performance.now();

    // ---- training data, prepared like BGRunner._execute ----
    phase("reading", `${req.sources.length} run${req.sources.length > 1 ? "s" : ""}`);
    let nTrainFrames = 0;
    const input: Record<string, unknown> = { n_samples: req.nSamples, epochs: req.epochs, seed: req.seed };
    // Every replica of a source: stitch slices, drop 10% burn-in each, concatenate in index order, subsample.
    const readSource = async (s: BGSourceRun, max: number) => {
      const replicas: Float32Array[][] = [];
      for (const up of s.upBytesList) replicas.push(await readBackbone(up));
      return sourceFrames(replicas, max);
    };
    if (req.tier === "tier2") {
      const src = req.sources[0];
      if (!src.fasta) {
        // A job submitted elsewhere: its sequence is known only from the downloaded .up.
        const seq = await readSequence(src.upBytesList[0]);
        if (seq !== req.targetFasta)
          throw new Error(`Job ${src.label} is a different protein (${seq.length} residues) from this run (${req.targetFasta.length}). Use Transfer instead.`);
      }
      const frames = await readSource(src, MAX_TRAIN_FRAMES);
      nTrainFrames = frames.length;
      Object.assign(input, { mode: "tier2", traj_coords: frames.map(toNested) });
    } else {
      const perRun = Math.floor(MAX_TRAIN_FRAMES / Math.max(1, req.sources.length));
      const proteins = [];
      for (const s of req.sources) {
        const frames = await readSource(s, perRun);
        nTrainFrames += frames.length;
        const fasta = s.fasta || (await readSequence(s.upBytesList[0]));
        proteins.push({ fasta, traj_coords: frames.map(toNested) });
      }
      // The server does not pass target_template_coords (idealized template for the target).
      Object.assign(input, { mode: "tier3", train_proteins: proteins, target_fasta: req.targetFasta });
    }
    const tRead = performance.now();

    // ---- train the flow and draw samples (one synchronous wasm call) ----
    phase("training", `${nTrainFrames} frames · ${req.epochs} epochs · ${req.nSamples} samples`);
    const out: TrainOut = JSON.parse(bg.train_sample(JSON.stringify(input)));
    const tTrain = performance.now();

    // ---- score each sample with Upside's potential (one-temperature oracle .up, as on the server) ----
    const nAtom = out.n_atom;
    try {
      mod.FS.mkdir("/work");
    } catch {
      /* exists */
    }
    const upPath = "/work/oracle.up";
    mod.FS.writeFile(upPath, req.oracleUp);
    const pathLen = mod.lengthBytesUTF8(upPath) + 1;
    const pathPtr = mod._malloc(pathLen);
    mod.stringToUTF8(upPath, pathPtr, pathLen);
    const engine = mod._construct_deriv_engine(nAtom, pathPtr, 1);
    mod._free(pathPtr);
    if (!engine) throw new Error(`Upside could not build an energy oracle for ${nAtom} atoms`);
    const posPtr = mod._malloc(nAtom * 3 * 4);
    const ePtr = mod._malloc(4);
    const energies: number[] = new Array(out.sample_coords.length);
    let nonFinite = 0;
    const N = out.sample_coords.length;
    try {
      for (let i = 0; i < N; i++) {
        if (i % 16 === 0) phase("scoring", "", i, N);
        mod.HEAPF32.set(Float32Array.from(out.sample_coords[i]), posPtr >> 2);
        const rc = mod._evaluate_energy(ePtr, engine, posPtr);
        const e = rc === 0 ? mod.HEAPF32[ePtr >> 2] : NaN;
        if (!Number.isFinite(e)) nonFinite += 1;
        // JSON has no NaN/Infinity: a huge finite energy gives the sample ~zero weight instead.
        energies[i] = Number.isFinite(e) ? e : 3.0e38;
      }
    } finally {
      mod._free(posPtr);
      mod._free(ePtr);
      mod._free_deriv_engine(engine);
    }
    phase("scoring", "", N, N);
    const tScore = performance.now();

    // ---- importance reweighting + per-temperature seeds (the CLI's exact code) ----
    phase("reweighting");
    const temps = req.ladder ?? [req.targetTemperature];
    const rwIn: Record<string, unknown> = {
      energies,
      log_q: out.log_q,
      temperature: req.targetTemperature,
      n_seeds_out: temps.length,
      seed: req.seed,
    };
    if (req.ladder) rwIn.replica_temperatures = req.ladder;
    const rw: ReweightOut = JSON.parse(bg.reweight_select(JSON.stringify(rwIn)));
    const tDone = performance.now();

    const seedIdx = rw.seed_indices;
    const result: BGWorkerResult = {
      backend: "flex-wasm",
      metrics: {
        n_res: out.n_res,
        torsion_dim: out.torsion_dim,
        initial_nll: out.initial_nll,
        final_nll: out.final_nll,
        best_val_nll: out.best_val_nll,
        ess: rw.ess,
        ess_fraction: rw.ess_fraction,
        ess_raw: rw.ess_raw,
        ess_fraction_raw: rw.ess_fraction_raw,
        n_clipped: rw.n_clipped,
        mean_energy_raw: rw.mean_energy_raw,
        mean_energy_reweighted: rw.mean_energy_reweighted,
        min_energy: rw.min_energy,
        // train_sample fits and samples in one call, so its time is reported as training.
        train_seconds: (tTrain - tRead) / 1000,
        score_seconds: (tScore - tTrain) / 1000,
        load_seconds: (tLoad - t0) / 1000,
        read_seconds: (tRead - tLoad) / 1000,
        reweight_seconds: (tDone - tScore) / 1000,
        total_seconds: (tDone - t0) / 1000,
        threads,
      },
      seeds: seedIdx.map((k, i) => ({
        replica_index: i,
        temperature: i < temps.length ? temps[i] : req.targetTemperature,
        energy: energies[k],
        rg: out.rg[k],
      })),
      seed_coords: seedIdx.map((k) => toNested(Float32Array.from(out.sample_coords[k]))),
      energy_histogram: energyHistogram(energies, rw.normalized_weights),
      n_train_frames: nTrainFrames,
      energy_nonfinite: nonFinite,
    };
    for (const [k, v] of Object.entries(result.metrics)) if (!Number.isFinite(v)) delete result.metrics[k];
    post({ type: "done", result });
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
