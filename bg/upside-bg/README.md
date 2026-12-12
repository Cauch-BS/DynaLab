# `upside-bg` — Coarse-Grained Boltzmann Generators for DynaLab (Rust Burn 0.22 + WGPU)

`upside-bg` implements **Tier 2** (per-system) and **Tier 3** (variable-length sequence-conditioned) **Coarse-Grained Boltzmann Generators (CG-BGs)** targeting the Upside `(N, CA, C)` backbone Potential of Mean Force (`libupside.so`), aligned with the theoretical framework of Chen, Zhao, Eckwert & Zavadlav (*"Coarse-Grained Boltzmann Generators"*, [arXiv:2602.10637](https://arxiv.org/abs/2602.10637), ICML 2026).

## Architecture (Concrete v1)

- **Exact Periodic Torus Flow (`src/spline.rs`, `src/flow.rs`)**:
  - Uses **Circular Rational Quadratic Splines (CRQS)** (Durkan et al. 2019; Rezende et al. 2020) with $C^1$ boundary slope matching ($d_K = d_0$) and a learned circular phase shift on $[-\pi, \pi]^{2(N_{\text{res}}-1)}$.
  - Base distribution is $\text{Uniform}[-\pi, \pi]^D$ ($\log p_0 = -D \ln(2\pi)$), eliminating $\pm\pi$ branch-cut wrap bias and light-tailed importance-weight degeneracy.
  - Analytical $\log|\det J|$ is computed in $O(1)$ forward/inverse passes (no ODE solver or autodiff divergence blowup), making local WGPU and future browser WebGPU execution practical.
- **Tier 2 (`TorsionalFlow`)**:
  - Alternating checkerboard $(\psi \leftrightarrow \phi)$ CRQS coupling stack with periodic `(sin, cos)` `MlpConditioner` (`src/conditioner.rs`).
- **Tier 3 (`TransferableTorsionalFlow`)**:
  - Variable-length sequence-conditioned CRQS coupling stack using residue-pair amino-acid embeddings `(aa_r, aa_{r+1})`, periodic `(sin, cos)` angle features, sinusoidal positional encoding, and multi-head self-attention. Trains jointly across multiple protein lengths and supports zero-shot generation via idealized Engh-Huber peptide geometry (`BackboneTemplate::idealized`).
- **TAB Geometry & Upside PMF Oracle (`src/geometry.rs`, `src/oracle.rs`)**:
  - Exact NeRF/TAB reconstruction (`< 1e-4` Å zero-delta round-trip), equilibrium-averaged `BackboneTemplate::from_ensemble`, and dynamic `libloading` FFI into `obj/libupside.so` (Upside's rotamer-marginalized CG PMF).
- **Deterministic Training, Clipped Reweighting & Multi-T T-REMD Seeding (`src/trainer.rs`, `src/main.rs`)**:
  - Burn 0.22 `device.autodiff()` MLE trainer with AdamW weight decay, cosine LR decay, periodic angular smoothing (`train_noise_std`), 90/10 train/val split, and per-epoch best-validation checkpointing.
  - Deterministically seeds Burn's backend RNG (`device.seed(seed)`) and eagerly materializes Burn's lazy `Param::uninitialized` weights under a seed lock, guaranteeing identical outputs for identical seeds on both Flex CPU and RTX A2000 WGPU.
  - Exact Boltzmann importance reweighting $w_i \propto \exp(-\beta U_i - \log q_i)$ with **top-1% log-weight clipping** (Chen et al. Algorithm 3 & Appendix G.2) and log-space deduplicated **multi-temperature systematic resampling** for T-REMD `JobSpec.initial_structures[]`.

## CLI Usage

```bash
# Build with WGPU (GPU) + Flex (CPU) backends
cd bg/upside-bg && cargo build --release

# Tier 2 per-system CRQS training, sampling, reweighting & multi-T seeding
./target/release/upside-bg train-sample input_t2.json output_t2.json --backend wgpu

# Tier 3 multi-protein sequence-conditioned CRQS training & target sampling
./target/release/upside-bg train-sample-tier3 input_t3.json output_t3.json --backend wgpu
```

## Measured v1 Benchmark Results (4-Seed Mean ± Std, NVIDIA RTX A2000 12GB, Burn 0.22.1 WGPU)

All numbers below are measured across **4 distinct seeds (`42, 101, 202, 303`)** on the same deterministic Upside trajectories. Repeating `seed=42` twice on WGPU reproduced `initNLL`, `finalNLL`, `ESS`, `JS`, and `PMF` identically to 5 decimal places.

| Benchmark | Regime & Scope | Train / Sample (WGPU) | Measured Metrics (4-Seed Mean ± Std) |
| :--- | :--- | ---: | :--- |
| **Test #17 Unit Suite** (TAB, 8×8 Jacobian, Tier 3 unseen `L=20`, 1% clip, determinism, WGPU vs Flex parity) | Exact math & backend parity | `1.59s` total | **6/6 passed**, bit-for-bit same-seed determinism, `< 1e-4` WGPU-vs-Flex parity |
| **Test #18a — AGDA Tetrapeptide (6 DOFs)** Biased $T=1.10 \to$ Target $T=0.60$ vs. 4-rep T-REMD Ref | **One-shot equilibrium CG-BG** | `~19.5s` / `~62ms` (2,048 samples) | **ESS(1%) = `7.2 ± 1.3%`** (`~146` eff. samples; raw `2.4 ± 0.3%`); **JS `0.1044 ± 0.0059 → 0.0220 ± 0.0041` (-78.9%, 4/4 seeds)**; **PMF err** (`p ≥ 1e-3` bins) **`2.047 ± 0.058 → 0.630 ± 0.107` (-69.2%, 4/4 seeds)**; Mean E `7.76 → 2.68` |
| **Test #18b — Ubiquitin `1ubq.pdb` (76 res, 150 DOFs)** Tier 2 CRQS → 4-rep T-REMD (`T=0.65..0.95`) | **Fast T-REMD warm-starter** *(not one-shot 150D equilibrium reweighting)* | `~11.5s` / `~11ms` (96 samples) | `minE = -40.4 ± 30.0` (range `-4.6` to `-79.7`, `seed=42`: `-58.4`); **ESS(1%) = `1.02 ± 0.02` of 96**; 4/4 multi-T resampled T-REMD replicas stable (0 NaNs) |
| **Test #18c — Tier 3 Multi-Length (`L=14 + L=76`)** Joint training → zero-shot idealized target (`L=14`, 26 DOFs) | **Smoke-scale architecture proof** (2 proteins, ~120 frames, 30 epochs) | `~4.6s` / `~8ms` (64 samples) | Per-DOF NLL `1.62 → 0.32`; **ESS(1%) = `1.8 ± 0.3%`**; `minE = 19.28 ± 2.24` (idealized Engh-Huber template) |

### Explicit Scope & Limitations of v1

- **High-dimensional ESS (Ubiquitin, 150 DOFs)**: One-shot MLE importance sampling in 150 dimensions from 242 MD frames naturally collapses to `ESS ≈ 1` (single sample carries most weight). For globular proteins at this scale, v1 Tier 2 serves as a **fast neural proposal generator** to seed diverse multi-temperature Upside T-REMD replicas in ~11 ms. Achieving high equilibrium ESS at 150 DOFs requires reverse-KL / energy-guided training with Upside forces and/or short AIS/SMC/MCMC refinement steps (planned for v1.1+).
- **Tier 3 ESS**: Test #18c validates variable-length multi-protein training and idealized zero-shot sampling on a tiny 2-protein smoke corpus (~120 frames). High zero-shot ESS across unseen proteins requires pretraining on a large multi-protein Upside trajectory corpus.
- **PMF Error Definition**: Free-energy profile squared error in Test #18a is evaluated over populated reference bins (`p ≥ 1e-3`) to prevent single-count sparse tail bins (`-log(1e-6)²`) from dominating variance; JS divergence is evaluated over the full 24-bin support.

## Licensing

`bg/upside-bg/` is decoupled from the GPLv2 Upside C++ engine and communicates exclusively via JSON CLI payloads and runtime dynamic loading (`libloading`) of `libupside.so`.
