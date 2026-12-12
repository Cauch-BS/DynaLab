/**
 * The one place that decides how many threads the WASM engines may use (main thread and workers alike).
 * Threads need SharedArrayBuffer, i.e. a crossOriginIsolated page (the Studio sends COOP/COEP).
 */
export const MAX_WASM_THREADS = 8;

/** Optional cap for benchmarking (`localStorage["dynalab.maxThreads"] = "1"`); main thread only. */
const MAX_THREADS_KEY = "dynalab.maxThreads";
/** "Use extra CPU cores for a single replica" (default on). */
const SINGLE_REPLICA_THREADS_KEY = "dynalab.singleReplicaThreads";
/** Intra-replica threading plateaus at 3–4 threads, and its helper threads spin while waiting. */
export const SINGLE_REPLICA_MAX_THREADS = 4;

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function wasmThreadCount(): number {
  const g = globalThis as unknown as { crossOriginIsolated?: boolean; navigator?: { hardwareConcurrency?: number } };
  if (!g.crossOriginIsolated) return 1;
  const hw = Math.floor(g.navigator?.hardwareConcurrency ?? 1);
  let n = Math.max(1, Math.min(MAX_WASM_THREADS, hw));
  const cap = Number(storage()?.getItem(MAX_THREADS_KEY) ?? "");
  if (Number.isInteger(cap) && cap >= 1) n = Math.min(n, cap);
  return n;
}

export function singleReplicaThreadsEnabled(): boolean {
  return storage()?.getItem(SINGLE_REPLICA_THREADS_KEY) !== "0";
}

export function setSingleReplicaThreadsEnabled(on: boolean): void {
  storage()?.setItem(SINGLE_REPLICA_THREADS_KEY, on ? "1" : "0");
}

/** Threads for a browser Upside run: one per replica for T-REMD, up to 4 helpers for a single replica. */
export function upsideThreadCount(nReplicas: number): number {
  const avail = wasmThreadCount();
  if (nReplicas > 1) return Math.max(1, Math.min(nReplicas, avail));
  return singleReplicaThreadsEnabled() ? Math.min(SINGLE_REPLICA_MAX_THREADS, avail) : 1;
}
