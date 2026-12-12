/**
 * Isomorphic JS runner & differentiable energy oracle for upside.wasm (Browser Worker & Node.js).
 */

const PROGRESS_RE =
  /^\s*([0-9.]+)\s*\/\s*([0-9.]+)\s+elapsed\s+(\d+)\s+system\s+([0-9.]+)\s+temp\s+([0-9.+-]+)\s+hbonds,\s+Rg\s+([0-9.+-]+)\s+A,\s+potential\s+([0-9.+-]+)/;
const PERF_RE =
  /finished in [0-9.]+ seconds \(([0-9eE.+-]+) us\/systems\/step, ([0-9eE.+-]+) simulation_time_unit\/hour\)/;
const KIN_RE = /avg_kinetic_energy\/1\.5kT\s+([0-9eE.+-]+)/;

/**
 * Instantiate upside.wasm.
 *
 * `threads` (optional, default 0) sizes the pthread pool: that many Web Workers (Node: worker_threads)
 * are spawned and loaded before the factory promise resolves, and OMP_NUM_THREADS is set to the same
 * value so the engine's replica team uses them. Threads cannot be added later during a run (the build uses
 * PTHREAD_POOL_SIZE_STRICT=2), so the pool must be sized up front. 0 or 1 means serial.
 */
export async function createUpsideModule(factory, { onStdout, onStderr, threads = 0 } = {}) {
  const nThreads = Math.max(0, Math.floor(Number(threads) || 0));
  return await factory({
    print: (text) => {
      if (onStdout) onStdout(String(text));
    },
    printErr: (text) => {
      if (onStderr) onStderr(String(text));
    },
    // Read by the PTHREAD_POOL_SIZE expression in wasm/Containerfile.
    pthreadPoolSize: nThreads > 1 ? nThreads : 0,
    preRun: [
      (mod) => {
        // Equivalent of OMP_NUM_THREADS for the native OpenMP build (read by src/upside_pthreads.h).
        if (mod && mod.ENV) mod.ENV.OMP_NUM_THREADS = String(Math.max(1, nThreads));
      },
    ],
  });
}

function parseProgressLine(line) {
  const m = PROGRESS_RE.exec(line);
  if (!m) return null;
  return {
    elapsedTime: Number(m[1]),
    totalDuration: Number(m[2]),
    systemIndex: Number(m[3]),
    temperature: Number(m[4]),
    hbonds: Number(m[5]),
    rgAngstrom: Number(m[6]),
    potential: Number(m[7]),
  };
}

/** Swap sets for a linear N-replica temperature ladder (same strings as worker/runner.py). */
export function linearChainSwapSets(nReplicas) {
  const even = [];
  const odd = [];
  for (let i = 0; i + 1 < nReplicas; i += 2) even.push(`${i}-${i + 1}`);
  for (let i = 1; i + 1 < nReplicas; i += 2) odd.push(`${i}-${i + 1}`);
  return [even, odd].filter((s) => s.length > 0).map((s) => s.join(","));
}

/** Default thread count for N replicas: one per replica, capped by the logical core count. */
export function defaultRemdThreads(nReplicas) {
  const hw =
    (typeof navigator !== "undefined" && navigator.hardwareConcurrency) ||
    (typeof globalThis.process !== "undefined" ? 4 : 1);
  return Math.max(1, Math.min(nReplicas, hw));
}

/**
 * Run a single-replica Upside MD simulation in Emscripten MEMFS.
 *
 * `threads` (optional, default 0 = serial, as before) lets the engine split the pairwise-interaction
 * loops of the force evaluation across that many threads. Results are bit-identical for any value.
 * About 3-4 threads give the full benefit, roughly 1.2x on ubiquitin. Helper threads busy-wait
 * between loops, so they keep their cores busy for the whole run.
 */
export async function runUpsideSimulation(
  factory,
  { upBytes, duration, frameInterval, temperature, seed = 42, extraArgs = [], onProgress = null, threads = 0 }
) {
  const stdoutLines = [];
  const stderrLines = [];

  const mod = await createUpsideModule(factory, {
    threads,
    onStdout: (line) => {
      stdoutLines.push(line);
      if (onProgress) {
        const m = PROGRESS_RE.exec(line);
        if (m) {
          onProgress({
            elapsedTime: Number(m[1]),
            totalDuration: Number(m[2]),
            systemIndex: Number(m[3]),
            temperature: Number(m[4]),
            hbonds: Number(m[5]),
            rgAngstrom: Number(m[6]),
            potential: Number(m[7]),
          });
        }
      }
    },
    onStderr: (line) => stderrLines.push(line),
  });

  const workDir = "/work";
  try {
    mod.FS.mkdir(workDir);
  } catch (_) {
    // directory already exists
  }
  const upPath = `${workDir}/sim.up`;
  mod.FS.writeFile(upPath, upBytes);

  const args = [
    "--duration",
    String(duration),
    "--frame-interval",
    String(frameInterval),
    "--temperature",
    String(temperature),
    "--seed",
    String(seed),
    ...extraArgs,
    upPath,
  ];

  const exitCode = mod.callMain(args);
  const outputUpBytes = mod.FS.readFile(upPath);
  try {
    mod.FS.unlink(upPath);
  } catch (_) {}

  const stdout = stdoutLines.join("\n");
  const stderr = stderrLines.join("\n");
  const perfMatch = PERF_RE.exec(stdout);
  const kinMatch = KIN_RE.exec(stdout);

  return {
    exitCode,
    stdout,
    stderr,
    outputUpBytes,
    usPerStep: perfMatch ? Number(perfMatch[1]) : null,
    timeUnitsPerHour: perfMatch ? Number(perfMatch[2]) : null,
    avgKineticRatio: kinMatch ? Number(kinMatch[1]) : null,
  };
}

/**
 * Run a multi-replica (T-REMD) Upside simulation, replicas in parallel on pthreads.
 *
 * Same argument shape as the native multi-replica invocation in worker/runner.py:
 *   upside --duration D --frame-interval F --time-step dt --temperature T0,T1,... --seed S
 *          [--replica-interval R --swap-set ... --swap-set ...] rep0.up rep1.up ...
 *
 * Must run where blocking is allowed (a Web Worker or Node), never on a browser main thread, and in the
 * browser the page must be crossOriginIsolated (SharedArrayBuffer).
 *
 * @param {Function} factory  default export of upside.mjs
 * @param {object}   opts
 * @param {Uint8Array[]} opts.upBytesList  one .up config per replica (all with the same atom count)
 * @param {number[]} opts.temperatures     one temperature per replica (system 0 = lowest)
 * @param {number}   opts.duration
 * @param {number}   opts.frameInterval
 * @param {number}   [opts.replicaInterval]  swap attempt interval; 0/null = independent replicas
 * @param {string[]} [opts.swapSets]          defaults to linearChainSwapSets(n)
 * @param {number}   [opts.seed=42]
 * @param {number}   [opts.timeStep]         --time-step, omitted if null (engine default)
 * @param {number}   [opts.threads]          pthreads; default min(n, hardwareConcurrency); <=1 = serial
 * @param {string[]} [opts.extraArgs]
 * @param {Function} [opts.onProgress]       called with each parsed progress line (has systemIndex)
 */
export async function runUpsideRemd(
  factory,
  {
    upBytesList,
    temperatures,
    duration,
    frameInterval,
    replicaInterval = null,
    swapSets = null,
    seed = 42,
    timeStep = null,
    threads = null,
    extraArgs = [],
    onProgress = null,
  }
) {
  const n = upBytesList.length;
  if (n < 1) throw new Error("runUpsideRemd: upBytesList is empty");
  if (temperatures.length !== n) {
    throw new Error(`runUpsideRemd: ${temperatures.length} temperatures for ${n} replicas`);
  }
  const nThreads = threads == null ? defaultRemdThreads(n) : Math.max(1, Math.floor(threads));

  const stdoutLines = [];
  const stderrLines = [];
  const progress = [];
  const mod = await createUpsideModule(factory, {
    threads: nThreads,
    onStdout: (line) => {
      stdoutLines.push(line);
      const ev = parseProgressLine(line);
      if (ev) {
        progress.push(ev);
        if (onProgress) onProgress(ev);
      }
    },
    onStderr: (line) => stderrLines.push(line),
  });

  const workDir = "/work";
  try {
    mod.FS.mkdir(workDir);
  } catch (_) {}
  const upPaths = upBytesList.map((bytes, i) => {
    const p = `${workDir}/replica_${i}.up`;
    mod.FS.writeFile(p, bytes);
    return p;
  });

  const args = [
    "--duration",
    String(duration),
    "--frame-interval",
    String(frameInterval),
    ...(timeStep != null ? ["--time-step", String(timeStep)] : []),
    "--temperature",
    temperatures.map(String).join(","),
    "--seed",
    String(seed),
  ];
  if (replicaInterval) {
    args.push("--replica-interval", String(replicaInterval));
    for (const sw of swapSets ?? linearChainSwapSets(n)) args.push("--swap-set", sw);
  }
  args.push(...extraArgs, ...upPaths);

  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const exitCode = mod.callMain(args);
  const wallSeconds = ((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0) / 1000;

  const outputUpBytesList = upPaths.map((p) => {
    const bytes = mod.FS.readFile(p);
    try {
      mod.FS.unlink(p);
    } catch (_) {}
    return bytes;
  });

  const stdout = stdoutLines.join("\n");
  const stderr = stderrLines.join("\n");
  const perfMatch = PERF_RE.exec(stdout);
  const kinMatch = KIN_RE.exec(stdout);
  return {
    exitCode,
    stdout,
    stderr,
    outputUpBytesList,
    progress,
    threads: nThreads,
    wallSeconds,
    usPerStep: perfMatch ? Number(perfMatch[1]) : null, // per system per step, as printed by upside
    timeUnitsPerHour: perfMatch ? Number(perfMatch[2]) : null,
    avgKineticRatios: kinMatch
      ? stdout
          .slice(kinMatch.index)
          .split("\n")[0]
          .replace(/^.*avg_kinetic_energy\/1\.5kT/, "")
          .trim()
          .split(/\s+/)
          .map(Number)
      : null,
  };
}

/**
 * In-memory differentiable energy & gradient oracle (U(x), dU/dx) backed by upside.wasm.
 * Ready for M1 parity testing and M6 Browser Burn+WebGPU CG-BG integration.
 */
export class UpsideWasmEngine {
  constructor(mod, enginePtr, nAtom, upPath) {
    this.mod = mod;
    this.enginePtr = enginePtr;
    this.nAtom = nAtom;
    this.upPath = upPath;
    this.posPtr = mod._malloc(nAtom * 3 * 4);
    this.energyPtr = mod._malloc(4);
    this.gradPtr = mod._malloc(nAtom * 3 * 4);
    const nodeName = "pos";
    const len = mod.lengthBytesUTF8(nodeName) + 1;
    this.posNamePtr = mod._malloc(len);
    mod.stringToUTF8(nodeName, this.posNamePtr, len);
  }

  static async create(factory, upBytes, nAtom, quiet = true) {
    const mod = await createUpsideModule(factory);
    const workDir = "/work";
    try {
      mod.FS.mkdir(workDir);
    } catch (_) {}
    const upPath = `${workDir}/oracle_${Math.floor(Math.random() * 1e9)}.up`;
    mod.FS.writeFile(upPath, upBytes);

    const pathLen = mod.lengthBytesUTF8(upPath) + 1;
    const pathPtr = mod._malloc(pathLen);
    mod.stringToUTF8(upPath, pathPtr, pathLen);
    const enginePtr = mod._construct_deriv_engine(nAtom, pathPtr, quiet ? 1 : 0);
    mod._free(pathPtr);

    if (!enginePtr) {
      throw new Error(`construct_deriv_engine failed for nAtom=${nAtom}`);
    }
    return new UpsideWasmEngine(mod, enginePtr, nAtom, upPath);
  }

  /**
   * Compute both potential energy U(x) and gradient dU/dx in a single C++/WASM pass.
   * @param {Float32Array} posFlat Length nAtom * 3
   * @returns {{ energy: number, grad: Float32Array }}
   */
  energyAndGrad(posFlat) {
    if (posFlat.length !== this.nAtom * 3) {
      throw new Error(`Expected Float32Array of length ${this.nAtom * 3}, got ${posFlat.length}`);
    }
    this.mod.HEAPF32.set(posFlat, this.posPtr >> 2);
    const rc1 = this.mod._evaluate_energy(this.energyPtr, this.enginePtr, this.posPtr);
    if (rc1 !== 0) throw new Error(`evaluate_energy failed with code ${rc1}`);

    const rc2 = this.mod._get_sens(this.nAtom * 3, this.gradPtr, this.enginePtr, this.posNamePtr);
    if (rc2 !== 0) throw new Error(`get_sens('pos') failed with code ${rc2}`);

    const energy = this.mod.HEAPF32[this.energyPtr >> 2];
    const grad = new Float32Array(
      this.mod.HEAPF32.subarray(this.gradPtr >> 2, (this.gradPtr >> 2) + this.nAtom * 3)
    );
    return { energy, grad };
  }

  close() {
    if (this.enginePtr) {
      this.mod._free_deriv_engine(this.enginePtr);
      this.enginePtr = 0;
    }
    if (this.posPtr) {
      this.mod._free(this.posPtr);
      this.posPtr = 0;
    }
    if (this.energyPtr) {
      this.mod._free(this.energyPtr);
      this.energyPtr = 0;
    }
    if (this.gradPtr) {
      this.mod._free(this.gradPtr);
      this.gradPtr = 0;
    }
    if (this.posNamePtr) {
      this.mod._free(this.posNamePtr);
      this.posNamePtr = 0;
    }
    try {
      this.mod.FS.unlink(this.upPath);
    } catch (_) {}
  }
}
