/**
 * The one place that decides how many threads the WASM engines may use (main thread and workers alike).
 * Threads need SharedArrayBuffer, i.e. a crossOriginIsolated page (the Studio sends COOP/COEP).
 */
export const MAX_WASM_THREADS = 8;

export function wasmThreadCount(): number {
  const g = globalThis as unknown as { crossOriginIsolated?: boolean; navigator?: { hardwareConcurrency?: number } };
  if (!g.crossOriginIsolated) return 1;
  const hw = Math.floor(g.navigator?.hardwareConcurrency ?? 1);
  return Math.max(1, Math.min(MAX_WASM_THREADS, hw));
}
