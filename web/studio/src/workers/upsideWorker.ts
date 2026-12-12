/// <reference lib="webworker" />
/**
 * Runs Upside (upside.wasm, multithreaded build) in a dedicated worker: one replica, or every replica of a
 * T-REMD ladder in parallel on pthreads. callMain blocks, so this must never run on the page's main thread.
 * The run itself goes through wasm/upside_runner.mjs, the same runner the Node tests use.
 */
import { linearChainSwapSets, runUpsideRemd, runUpsideSimulation } from "../../../../wasm/upside_runner.mjs";

export interface WasmRunPayload {
  /** One .up per replica, in replica order (system i runs at temperatures[i]). */
  upBytesList: Uint8Array[];
  temperatures: number[];
  duration: number;
  frameInterval: number;
  /** Swap attempt interval; 0 = independent replicas. */
  replicaInterval: number;
  seed: number;
  /** pthreads for the engine (fixed for the module's lifetime); 1 = serial. */
  threads: number;
  extraArgs?: string[];
}

export interface ProgressSample {
  elapsedTime: number;
  totalDuration: number;
  hbonds: number;
  rgAngstrom: number;
  potential: number;
  /** Replica (system) index the line belongs to; 0 for single-replica runs. */
  systemIndex?: number;
}

export interface SwapStat {
  /** Lower replica index of the neighbouring pair (pair i ↔ i+1). */
  pair: number;
  accepted: number;
  attempted: number;
}

export interface WasmRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  outputUpBytesList: Uint8Array[];
  /** Frames written per replica (output/pos), read back from each .up. */
  framesPerReplica: number[];
  swaps: SwapStat[];
  threads: number;
  wallSeconds: number;
  usPerStep: number | null;
  timeUnitsPerHour: number | null;
}

// runUpsideSimulation has no JSDoc, so its inferred option types are too narrow (extraArgs: never[]).
const runSingle = runUpsideSimulation as unknown as (
  factory: unknown,
  opts: Record<string, unknown>
) => ReturnType<typeof runUpsideSimulation>;

interface RunnerProgress {
  elapsedTime: number;
  totalDuration: number;
  systemIndex: number;
  hbonds: number;
  rgAngstrom: number;
  potential: number;
}

/** Frames per replica, and neighbour swap counts from output/replica_cumulative_swaps (last frame). */
async function readOutputs(ups: Uint8Array[]): Promise<{ frames: number[]; swaps: SwapStat[] }> {
  const hdf5 = await import("jsfive");
  const files = ups.map((u) => new hdf5.File(u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer, "r.up"));
  const frames = files.map((f) => f.get("output/pos")?.shape?.[0] ?? 0);
  const swaps: SwapStat[] = [];
  for (let i = 0; i + 1 < files.length; i++) {
    const partners = files[i].get("output/replica_swap_partner");
    const cum = files[i].get("output/replica_cumulative_swaps");
    if (!partners || !cum || !cum.shape || cum.shape.length !== 3 || cum.shape[0] < 1) continue;
    const p = Array.from(partners.value as ArrayLike<number>, Number);
    const k = p.indexOf(i + 1);
    if (k < 0) continue;
    const vals = cum.value as ArrayLike<number>;
    const [T, nk] = cum.shape;
    const base = (T - 1) * nk * 2 + k * 2;
    swaps.push({ pair: i, accepted: Number(vals[base]), attempted: Number(vals[base + 1]) });
  }
  return { frames, swaps };
}

self.onmessage = async (event: MessageEvent<{ type: "run"; payload: WasmRunPayload }>) => {
  if (event.data.type !== "run") return;
  const p = event.data.payload;
  const n = p.upBytesList.length;

  try {
    // Load the Emscripten module from public/wasm/, honouring the app base path ("/" or "/upsidemd/").
    // Its pthread pool workers load upside.mjs from the same directory.
    const wasmBase = new URL(`${import.meta.env.BASE_URL}wasm/`, self.location.origin);
    const { default: createUpsideWasm } = await import(/* @vite-ignore */ new URL("upside.mjs", wasmBase).href);
    const factory = (opts: Record<string, unknown>) =>
      createUpsideWasm({ ...opts, locateFile: (file: string) => new URL(file, wasmBase).href });

    const onProgress = (ev: RunnerProgress) => {
      const sample: ProgressSample = {
        elapsedTime: ev.elapsedTime,
        totalDuration: ev.totalDuration,
        hbonds: ev.hbonds,
        rgAngstrom: ev.rgAngstrom,
        potential: ev.potential,
        systemIndex: ev.systemIndex,
      };
      self.postMessage({ type: "progress", sample });
    };
    const threads = Math.max(1, Math.floor(p.threads));

    let out: Omit<WasmRunResult, "framesPerReplica" | "swaps">;
    if (n === 1) {
      const t0 = performance.now();
      const r = await runSingle(factory, {
        upBytes: p.upBytesList[0],
        duration: p.duration,
        frameInterval: p.frameInterval,
        temperature: p.temperatures[0],
        seed: p.seed,
        extraArgs: p.extraArgs ?? [],
        onProgress,
        threads: threads > 1 ? threads : 0,
      });
      out = {
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
        outputUpBytesList: [r.outputUpBytes],
        threads,
        wallSeconds: (performance.now() - t0) / 1000,
        usPerStep: r.usPerStep,
        timeUnitsPerHour: r.timeUnitsPerHour,
      };
    } else {
      const r = await runUpsideRemd(factory, {
        upBytesList: p.upBytesList,
        temperatures: p.temperatures,
        duration: p.duration,
        frameInterval: p.frameInterval,
        replicaInterval: p.replicaInterval > 0 ? p.replicaInterval : undefined,
        swapSets: linearChainSwapSets(n),
        seed: p.seed,
        threads,
        extraArgs: p.extraArgs ?? [],
        onProgress,
      });
      out = {
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
        outputUpBytesList: r.outputUpBytesList,
        threads: r.threads,
        wallSeconds: r.wallSeconds,
        usPerStep: r.usPerStep,
        timeUnitsPerHour: r.timeUnitsPerHour,
      };
    }

    let framesPerReplica: number[] = [];
    let swaps: SwapStat[] = [];
    if (out.exitCode === 0) {
      try {
        const read = await readOutputs(out.outputUpBytesList);
        framesPerReplica = read.frames;
        swaps = p.replicaInterval > 0 ? read.swaps : [];
      } catch {
        // Diagnostics only; the trajectories themselves are still returned.
      }
    }
    const result: WasmRunResult = { ...out, framesPerReplica, swaps };
    self.postMessage({ type: "done", result }, out.outputUpBytesList.map((u) => u.buffer as ArrayBuffer));
  } catch (err) {
    self.postMessage({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
