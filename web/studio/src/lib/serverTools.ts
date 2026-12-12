/**
 * The one entry point for the server's light tools: JobSpec → .up (compile-up) and .up → viewer trajectory
 * (extract-trajectory). Both take about a second and stay on the server; heavy work (simulation, Boltzmann
 * training) runs in the browser. Keeping the calls here means any future move needs one edit.
 */
import { getJson, request } from "./api";
import type { JobSpec, Trajectory } from "./types";

/** Self-contained Upside .up input for `spec` (replica 0's file when the spec has several temperatures). */
export async function compileUp(spec: JobSpec): Promise<{ upBytes: Uint8Array; jobHash: string }> {
  const res = await request("/v1/tools/compile-up", { json: spec });
  return { upBytes: new Uint8Array(await res.arrayBuffer()), jobHash: res.headers.get("X-Job-Hash") || "" };
}

/** CA frames, energy/Rg series and a VMD .vtf from a finished .up. */
export async function extractTrajectory(upBytes: Uint8Array): Promise<Trajectory> {
  const fd = new FormData();
  fd.append("file", new Blob([upBytes.slice()], { type: "application/octet-stream" }), "run.up");
  return getJson<Trajectory>("/v1/tools/extract-trajectory", { body: fd });
}
