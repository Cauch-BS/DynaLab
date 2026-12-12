/**
 * Main-thread side of in-browser Boltzmann seeding: compiles the oracle .up, runs workers/bgWorker.ts,
 * keeps a small history of local runs in localStorage, and builds the seeded JobSpec for launching.
 */
import { compileUp } from "./serverTools";
import { cleanFasta, parsePdb } from "./geometry";
import type { BGRun, JobSpec, LocalRun } from "./types";
import type { BGPhase, BGWorkerRequest, BGWorkerResult } from "../workers/bgWorker";

/** Tab guards for browser runs (the server applies per-tier caps instead). */
export const BROWSER_LIMITS = { maxSamples: 4096, maxEpochs: 300, maxFrames: 2000, defaultEpochs: 40 } as const;

export interface LocalBGRun extends BGRun {
  local: true;
  spec: JobSpec;
  seed_coords: number[][][] | null;
  n_train_frames?: number;
  energy_nonfinite?: number;
  source_label?: string;
}

export interface PhaseUpdate {
  phase: BGPhase | "compiling";
  detail: string;
  done?: number;
  total?: number;
}

export const PHASE_LABEL: Record<PhaseUpdate["phase"], string> = {
  compiling: "Compiling the energy model",
  loading: "Loading WebAssembly",
  reading: "Reading training frames",
  training: "Training & sampling",
  scoring: "Scoring samples",
  reweighting: "Reweighting & picking seeds",
};

export function sequenceOf(spec: JobSpec): string {
  if (spec.fasta) return cleanFasta(spec.fasta);
  return spec.pdb_content ? parsePdb(spec.pdb_content).sequence : "";
}

/** BGRunner._oracle_config: a one-temperature copy of the spec, no pulling, no seeds. */
export function oracleSpec(spec: JobSpec): JobSpec {
  const o: JobSpec = { ...spec, temperatures: [spec.temperatures[0]], replica_interval: 0, pulling: null };
  delete o.initial_structures;
  return o;
}

export function browserBGSupported(): boolean {
  return typeof Worker !== "undefined" && typeof WebAssembly === "object";
}

export function startBrowserBG(
  opts: {
    spec: JobSpec;
    tier: "tier2" | "tier3";
    sources: LocalRun[];
    targetTemperature: number;
    nSamples: number;
    epochs: number;
    seed: number;
  },
  onPhase: (p: PhaseUpdate) => void
): { promise: Promise<BGWorkerResult>; cancel: () => void } {
  let worker: Worker | null = null;
  let cancelled = false;
  let rejectFn: ((e: Error) => void) | null = null;
  const promise = new Promise<BGWorkerResult>((resolve, reject) => {
    rejectFn = reject;
    (async () => {
      onPhase({ phase: "compiling", detail: "" });
      const { upBytes: oracleUp } = await compileUp(oracleSpec(opts.spec));
      if (cancelled) return;
      const temps = opts.spec.temperatures;
      const payload: BGWorkerRequest = {
        tier: opts.tier,
        oracleUp,
        // Copies: the runs keep their own .up bytes for downloads.
        sources: opts.sources.map((r) => ({ label: r.id, fasta: sequenceOf(r.spec), upBytes: (r.upBytes as Uint8Array).slice() })),
        targetFasta: sequenceOf(opts.spec),
        targetTemperature: opts.targetTemperature,
        ladder: temps.length > 1 ? [...temps].sort((a, b) => a - b) : null,
        nSamples: opts.nSamples,
        epochs: opts.epochs,
        seed: opts.seed,
      };
      worker = new Worker(new URL("../workers/bgWorker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (ev: MessageEvent) => {
        const d = ev.data;
        if (d.type === "phase") onPhase({ phase: d.phase, detail: d.detail, done: d.done, total: d.total });
        else if (d.type === "done") {
          worker?.terminate();
          resolve(d.result);
        } else if (d.type === "error") {
          worker?.terminate();
          reject(new Error(d.message));
        }
      };
      worker.onerror = (e) => {
        worker?.terminate();
        reject(new Error(e.message || "Boltzmann worker crashed"));
      };
      worker.postMessage({ type: "run", payload }, [payload.oracleUp.buffer, ...payload.sources.map((s) => s.upBytes.buffer)]);
    })().catch(reject);
  });
  return {
    promise,
    cancel: () => {
      cancelled = true;
      worker?.terminate();
      rejectFn?.(new Error("Cancelled"));
    },
  };
}

/** BGRunner.seeded_spec: seeds become initial_structures (ladder order), seeder upside_bg, cache off. */
export function seededSpec(run: LocalBGRun, overrides: { duration: number; frame_interval: number; replica_interval: number }): JobSpec {
  let seeds = run.seed_coords ?? [];
  const nRep = run.spec.temperatures.length;
  if (seeds.length !== 1 && seeds.length !== nRep) seeds = seeds.slice(0, 1);
  if (!seeds.length) throw new Error("This seeding run produced no seeds");
  return {
    ...run.spec,
    initial_structures: seeds,
    seeder: "upside_bg",
    use_cached_if_available: false,
    name: `${run.spec.name}-bg`.slice(0, 128),
    duration: overrides.duration,
    frame_interval: overrides.frame_interval,
    replica_interval: overrides.replica_interval,
  };
}

// ---- local history (per user, capped) ----
const MAX_RUNS = 10;
const MAX_BYTES = 2_000_000;
const key = (userId: string | null) => `dynalab.bgLocalRuns.${userId ?? "anon"}`;

export function loadLocalBGRuns(userId: string | null): LocalBGRun[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(userId)) || "[]");
    return Array.isArray(v) ? v.filter((r) => r && r.local) : [];
  } catch {
    return [];
  }
}

export function saveLocalBGRuns(userId: string | null, runs: LocalBGRun[]): void {
  let keep = runs.slice(0, MAX_RUNS);
  let text = JSON.stringify(keep);
  // Drop the oldest runs (they carry seed coordinates and the spec) until the history fits.
  while (text.length > MAX_BYTES && keep.length > 1) {
    keep = keep.slice(0, -1);
    text = JSON.stringify(keep);
  }
  try {
    localStorage.setItem(key(userId), text);
  } catch {
    /* quota: history lasts for this page only */
  }
}
