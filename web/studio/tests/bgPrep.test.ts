/**
 * Browser Boltzmann seeding must prepare training frames exactly like the server (api/bg_service.py):
 *   BGRunner._job_frames: per replica in index order, drop int(0.1 * T) leading frames, then concatenate;
 *   _subsample:           np.linspace(0, n - 1, max).round() indices (numpy rounds halves to even).
 * Expected values below were generated with numpy from those exact rules.
 * Run: npm run test:unit   (Node >= 23 strips the TypeScript types natively)
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_TRAIN_FRAMES, dropBurnIn, jobFrames, sourceFrames, subsample } from "../src/lib/bgPrep.ts";

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

test("subsample matches np.linspace(0, n-1, max).round()", () => {
  const cases: [number, number, number[]][] = [
    [57, 10, [0, 6, 12, 19, 25, 31, 37, 44, 50, 56]],
    [57, 8, [0, 8, 16, 24, 32, 40, 48, 56]],
    [15, 4, [0, 5, 9, 14]],
    [54, 10, [0, 6, 12, 18, 24, 29, 35, 41, 47, 53]],
    // Exact halves: numpy rounds to even (1.5 -> 2, 2.5 -> 2).
    [4, 3, [0, 2, 3]],
    [6, 5, [0, 1, 2, 4, 5]],
  ];
  for (const [n, m, want] of cases) assert.deepEqual(subsample(range(n), m), want, `n=${n} max=${m}`);
  const big = subsample(range(4001), MAX_TRAIN_FRAMES);
  assert.equal(big.length, 2000);
  assert.deepEqual([0, 1, 2, 999, 1000, 1997, 1998, 1999].map((i) => big[i]), [0, 2, 4, 1999, 2001, 3996, 3998, 4000]);
  assert.deepEqual(subsample(range(7), 10), range(7), "no subsampling at or below the cap");
});

test("burn-in drops int(0.1 * T) frames per replica", () => {
  assert.deepEqual(dropBurnIn(range(25)), range(25).slice(2));
  assert.deepEqual(dropBurnIn(range(9)), range(9)); // int(0.9) = 0
  assert.deepEqual(dropBurnIn(range(10)), range(10).slice(1));
});

test("jobFrames: burn-in per replica, then concatenation in replica-index order", () => {
  const lens = [25, 31, 7];
  const replicas = lens.map((T, r) => range(T).map((t) => `${r}:${t}`));
  const frames = jobFrames(replicas);
  assert.equal(frames.length, 58);
  assert.deepEqual(frames.slice(0, 2), ["0:2", "0:3"]);
  assert.deepEqual(frames.slice(22, 25), ["0:24", "1:3", "1:4"]);
  assert.deepEqual(frames.slice(-2), ["2:5", "2:6"]);
  // _subsample(_job_frames(...), 10), as numpy computes it.
  assert.deepEqual(sourceFrames(replicas, 10), ["0:2", "0:8", "0:15", "0:21", "1:5", "1:12", "1:18", "1:24", "2:0", "2:6"]);
});

test("a single-replica run is just its own burn-in drop", () => {
  const one = [range(11).map((t) => `0:${t}`)];
  assert.deepEqual(sourceFrames(one, MAX_TRAIN_FRAMES), range(11).slice(1).map((t) => `0:${t}`));
});
