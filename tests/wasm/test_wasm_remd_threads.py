"""WASM pthreads gates: parallel T-REMD replicas and intra-replica threads (Emscripten -pthread build).

The pthread build replaces the native OpenMP constructs (src/upside_pthreads.h). Each replica keeps its own
counter-based RNG stream and the swap logic stays on the main thread between rounds, so the threaded run must
match the serial run (same build, same seed) bit for bit. The same holds for intra-replica threading, which
only splits loops whose iterations write disjoint outputs.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import numpy as np
import pytest
import tables as tb

from tests.conftest import build_config_from_fasta

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
WASM_DIST = REPO_ROOT / "wasm" / "dist"
WASM_BRIDGE = REPO_ROOT / "tests" / "wasm" / "run_wasm_bridge.mjs"

PEPTIDE_28 = "GSWTEHKSPDGRTYYYNTETKQSTWEKP"
REMD_TEMPS = [0.80, 0.85, 0.90, 0.95]


def _require_wasm_artifacts() -> None:
    if not (WASM_DIST / "upside.wasm").exists() or not (WASM_DIST / "upside.mjs").exists():
        pytest.skip("WASM artifacts not built in wasm/dist/ (run wasm/Containerfile first)")


@pytest.fixture(scope="module")
def peptide28_up(tmp_path_factory: pytest.TempPathFactory) -> Path:
    work_dir = tmp_path_factory.mktemp("peptide28")
    fasta = work_dir / "pep28.fasta"
    fasta.write_text(f">PEP28\n{PEPTIDE_28}\n", encoding="ascii")
    return build_config_from_fasta(fasta_path=fasta, output_up=work_dir / "pep28.up")


def _run_remd(up: Path, out_dir: Path, threads: int, duration: float, seed: int = 7) -> dict:
    cmd = [
        "node",
        str(WASM_BRIDGE),
        "remd",
        str(out_dir),
        str(threads),
        str(duration),
        "10",  # frame interval
        "10",  # replica (swap) interval
        str(seed),
        ",".join(str(t) for t in REMD_TEMPS),
        *[str(up)] * len(REMD_TEMPS),
    ]
    res = subprocess.run(cmd, check=True, capture_output=True, text=True)
    return json.loads(res.stdout.strip().splitlines()[-1])


def _output_arrays(up: Path) -> dict[str, np.ndarray]:
    with tb.open_file(str(up), "r") as h5:
        return {
            node._v_pathname: node[:]
            for node in h5.root.output._f_walknodes("Leaf")
            if isinstance(node, tb.Array)
        }


def _assert_bit_identical(a: Path, b: Path) -> int:
    arr_a, arr_b = _output_arrays(a), _output_arrays(b)
    assert sorted(arr_a) == sorted(arr_b), f"different output datasets: {sorted(arr_a)} vs {sorted(arr_b)}"
    for name in arr_a:
        assert np.array_equal(arr_a[name], arr_b[name]), f"{a.name}: {name} differs between serial and threaded"
    return len(arr_a)


# ---------------------------------------------------------------------------
# 4-replica T-REMD of a 28-residue peptide: threaded == serial, swaps happen, speedup measured
# ---------------------------------------------------------------------------
def test_wasm_remd_threads_match_serial(peptide28_up: Path, tmp_path: Path) -> None:
    _require_wasm_artifacts()
    n_rep = len(REMD_TEMPS)
    duration = 200.0

    serial = _run_remd(peptide28_up, tmp_path / "serial", threads=1, duration=duration)
    threaded = _run_remd(peptide28_up, tmp_path / "threaded", threads=n_rep, duration=duration)

    for run in (serial, threaded):
        assert run["exitCode"] == 0, run["stderr"]
        assert run["progressSystems"] == list(range(n_rep))
    assert serial["threads"] == 1 and threaded["threads"] == n_rep

    # Swaps were attempted (and recorded per replica in /output/replica_cumulative_swaps).
    total_attempts = total_success = 0
    visited = set()
    for i in range(n_rep):
        with tb.open_file(str(tmp_path / "threaded" / f"replica_{i}.up"), "r") as h5:
            cum = h5.root.output.replica_cumulative_swaps[-1]  # (n_swap_partners, [success, attempt])
            total_success += int(cum[:, 0].sum())
            total_attempts += int(cum[:, 1].sum())
            visited.update(int(x) for x in h5.root.output.replica_index[:, 0])
    assert total_attempts > 0, "no replica-exchange swaps were attempted"

    # Bit-identical to the serial run: per-replica RNG streams and the main-thread swap step are unchanged.
    n_arrays = 0
    for i in range(n_rep):
        n_arrays += _assert_bit_identical(
            tmp_path / "serial" / f"replica_{i}.up", tmp_path / "threaded" / f"replica_{i}.up"
        )

    speedup = serial["wallSeconds"] / threaded["wallSeconds"]
    print(
        f"\n[WASM T-REMD 4x{len(PEPTIDE_28)}-res] serial {serial['wallSeconds']:.2f} s "
        f"({serial['usPerStep']:.1f} us/system/step), {n_rep} threads {threaded['wallSeconds']:.2f} s "
        f"({threaded['usPerStep']:.1f} us/system/step): speedup {speedup:.2f}x; "
        f"swaps {total_success}/{total_attempts} accepted, replica indices seen {sorted(visited)}; "
        f"{n_arrays} output arrays bit-identical"
    )
    if (os.cpu_count() or 1) >= n_rep:
        assert speedup > 1.5, f"threaded T-REMD speedup only {speedup:.2f}x on {os.cpu_count()} CPUs"


# ---------------------------------------------------------------------------
# Single replica with intra-replica threads: deterministic, and timing reported
# ---------------------------------------------------------------------------
def _run_single(in_up: Path, out_up: Path, threads: int, duration: float) -> dict:
    cmd = ["node", str(WASM_BRIDGE), "run", str(in_up), str(out_up), str(duration), "10", "0.85", "42"]
    env = {**os.environ, "UPSIDE_WASM_THREADS": str(threads)}
    res = subprocess.run(cmd, check=True, capture_output=True, text=True, env=env)
    return json.loads(res.stdout.strip().splitlines()[-1])


def test_wasm_single_replica_intra_threads_deterministic(ubq_native_up: Path, tmp_path: Path) -> None:
    _require_wasm_artifacts()
    serial = _run_single(ubq_native_up, tmp_path / "ubq_t1.up", threads=1, duration=100.0)
    threaded = _run_single(ubq_native_up, tmp_path / "ubq_t4.up", threads=4, duration=100.0)
    assert serial["exitCode"] == 0 and threaded["exitCode"] == 0
    n_arrays = _assert_bit_identical(tmp_path / "ubq_t1.up", tmp_path / "ubq_t4.up")
    print(
        f"\n[WASM Ubiquitin single replica] 1 thread {serial['usPerStep']:.1f} us/step, "
        f"4 threads {threaded['usPerStep']:.1f} us/step "
        f"({serial['usPerStep'] / threaded['usPerStep']:.2f}x); {n_arrays} output arrays bit-identical"
    )
