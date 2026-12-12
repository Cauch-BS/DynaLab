//! Browser build of upside-bg (Burn CPU backend, compiled to wasm32).
//!
//! The pipeline is split around energy scoring, which needs Upside's force field:
//!   1. `train_sample`    fit the torsional flow (Tier 2: one run; Tier 3: a corpus) and draw samples, as backbone coords.
//!   2. (JavaScript)      score each sample with Upside's WASM engine (`evaluate_energy`), already loaded by the Studio.
//!   3. `reweight_select` Boltzmann importance weights, ESS, and per-temperature seed selection.
//! Steps 1 and 3 call the same library functions as the native `upside-bg` CLI, with the same defaults and seeds.

use burn::prelude::Device;
use serde::{Deserialize, Serialize};
use upside_bg::geometry::{fasta_to_aa_tokens, flatten_coords, radius_of_gyration, BackboneTemplate, Vec3};
use upside_bg::trainer::{
    importance_reweight, sample_flow, sample_tier3_flow, select_multitemp_seeds, systematic_resample, train_mle,
    train_tier3_mle, ProteinTorsionDataset, Tier3TrainConfig, TrainConfig,
};
use wasm_bindgen::prelude::*;

/// `await initThreadPool(n)` once after `init()`, inside a Worker, to train on n threads.
/// Only present in the threaded build (dist-threads/); the single-threaded build has no pool.
#[cfg(all(feature = "threads", target_arch = "wasm32"))]
pub use wasm_bindgen_rayon::init_thread_pool;

/// Whether this build was compiled with the thread pool (so callers can report it).
#[wasm_bindgen]
pub fn threaded() -> bool {
    cfg!(feature = "threads")
}

#[derive(Deserialize)]
pub struct TrainProtein {
    pub fasta: String,
    pub traj_coords: Vec<Vec<Vec3>>,
}

/// Mirrors the CLI's Tier2CliInput / Tier3CliInput minus the oracle paths. `mode` is "tier2" or "tier3".
#[derive(Deserialize)]
pub struct TrainSampleInput {
    pub mode: String,
    #[serde(default)]
    pub traj_coords: Vec<Vec<Vec3>>,
    #[serde(default)]
    pub train_proteins: Vec<TrainProtein>,
    #[serde(default)]
    pub target_fasta: Option<String>,
    #[serde(default)]
    pub target_template_coords: Option<Vec<Vec<Vec3>>>,
    pub n_samples: usize,
    #[serde(default)]
    pub epochs: Option<usize>,
    #[serde(default = "d_hidden")]
    pub hidden_dim: usize,
    #[serde(default)]
    pub n_layers: Option<usize>,
    #[serde(default = "d_bins")]
    pub n_bins: usize,
    #[serde(default = "d_model")]
    pub d_model: usize,
    #[serde(default = "d_heads")]
    pub n_heads: usize,
    #[serde(default = "d_ff")]
    pub ff_dim: usize,
    #[serde(default = "d_lr")]
    pub learning_rate: f64,
    #[serde(default = "d_wd")]
    pub weight_decay: f32,
    #[serde(default = "d_noise")]
    pub train_noise_std: f32,
    #[serde(default = "d_seed")]
    pub seed: u64,
}

// Same defaults as the native CLI (bg/upside-bg/src/main.rs).
fn d_hidden() -> usize { 128 }
fn d_bins() -> usize { 8 }
fn d_model() -> usize { 64 }
fn d_heads() -> usize { 4 }
fn d_ff() -> usize { 128 }
fn d_lr() -> f64 { 2e-3 }
fn d_wd() -> f32 { 1e-4 }
fn d_noise() -> f32 { 0.04 }
fn d_seed() -> u64 { 42 }
fn d_clip() -> f64 { 0.01 }

#[derive(Serialize, Debug)]
pub struct TrainSampleOutput {
    pub mode: String,
    pub backend: String,
    pub n_res: usize,
    pub n_atom: usize,
    pub torsion_dim: usize,
    pub initial_nll: f32,
    pub final_nll: f32,
    pub best_val_nll: f32,
    /// One flat [x0,y0,z0,x1,...] array of length 3*n_atom per sample (N, CA, C per residue), Upside's layout.
    pub sample_coords: Vec<Vec<f32>>,
    pub rg: Vec<f32>,
    pub log_q: Vec<f32>,
}

fn check_frames(frames: &[Vec<Vec3>], what: &str) -> Result<usize, String> {
    let first = frames.first().ok_or_else(|| format!("{what}: no frames"))?;
    let n_atom = first.len();
    if n_atom < 9 || n_atom % 3 != 0 {
        return Err(format!("{what}: {n_atom} atoms per frame; expected 3 backbone atoms (N, CA, C) per residue, >= 3 residues"));
    }
    if frames.iter().any(|f| f.len() != n_atom) {
        return Err(format!("{what}: frames have different atom counts"));
    }
    if frames.iter().flatten().flatten().any(|v| !v.is_finite()) {
        return Err(format!("{what}: non-finite coordinates"));
    }
    Ok(n_atom)
}

fn samples_to_coords(tmpl: &BackboneTemplate, torsions: &[Vec<f32>]) -> (Vec<Vec<f32>>, Vec<f32>) {
    let mut coords = Vec::with_capacity(torsions.len());
    let mut rg = Vec::with_capacity(torsions.len());
    for t in torsions {
        let c = tmpl.abs_torsions_to_coords(t);
        rg.push(radius_of_gyration(&c));
        coords.push(flatten_coords(&c));
    }
    (coords, rg)
}

/// Train the flow and draw samples (no energies). Pure Rust: unit-tested natively, shipped as wasm.
pub fn train_sample_impl(input: &TrainSampleInput) -> Result<TrainSampleOutput, String> {
    if input.n_samples == 0 || input.n_samples > 8192 {
        return Err("n_samples must be in 1..=8192".into());
    }
    let device = Device::flex();
    match input.mode.as_str() {
        "tier2" => {
            check_frames(&input.traj_coords, "traj_coords")?;
            if input.traj_coords.len() < 2 {
                return Err("traj_coords: need at least 2 frames".into());
            }
            let tmpl = BackboneTemplate::from_ensemble(&input.traj_coords);
            let dataset: Vec<Vec<f32>> = input.traj_coords.iter().map(|f| tmpl.coords_to_abs_torsions(f)).collect();
            let cfg = TrainConfig {
                hidden_dim: input.hidden_dim,
                n_layers: input.n_layers.unwrap_or(6),
                n_bins: input.n_bins,
                epochs: input.epochs.unwrap_or(80),
                batch_size: 32,
                learning_rate: input.learning_rate,
                weight_decay: input.weight_decay,
                train_noise_std: input.train_noise_std,
                seed: input.seed,
            };
            let (model, summary) = train_mle(&dataset, &cfg, &device);
            let (torsions, log_q) = sample_flow(&model, input.n_samples, input.seed + 1000, &device);
            let (sample_coords, rg) = samples_to_coords(&tmpl, &torsions);
            Ok(TrainSampleOutput {
                mode: "tier2".into(),
                backend: "flex-wasm".into(),
                n_res: tmpl.n_res,
                n_atom: tmpl.n_res * 3,
                torsion_dim: tmpl.torsion_dim(),
                initial_nll: summary.initial_nll,
                final_nll: summary.final_nll,
                best_val_nll: summary.best_val_nll,
                sample_coords,
                rg,
                log_q,
            })
        }
        "tier3" => {
            let target_fasta = input.target_fasta.as_deref().ok_or("tier3: target_fasta is required")?;
            if input.train_proteins.is_empty() {
                return Err("tier3: train_proteins must not be empty".into());
            }
            let mut corpus = Vec::with_capacity(input.train_proteins.len());
            for (i, tp) in input.train_proteins.iter().enumerate() {
                check_frames(&tp.traj_coords, &format!("train_proteins[{i}]"))?;
                let tokens = fasta_to_aa_tokens(&tp.fasta);
                let tmpl = BackboneTemplate::from_ensemble(&tp.traj_coords);
                if tokens.len() != tmpl.n_res {
                    return Err(format!("train_proteins[{i}]: FASTA length {} != coordinate n_res {}", tokens.len(), tmpl.n_res));
                }
                let rows: Vec<Vec<f32>> = tp.traj_coords.iter().map(|f| tmpl.coords_to_abs_torsions(f)).collect();
                corpus.push(ProteinTorsionDataset::from_interleaved(tokens, &rows));
            }
            let target_tokens = fasta_to_aa_tokens(target_fasta);
            if target_tokens.len() < 3 {
                return Err("tier3: target_fasta needs at least 3 residues".into());
            }
            let target_tmpl = match &input.target_template_coords {
                Some(frames) if !frames.is_empty() => {
                    check_frames(frames, "target_template_coords")?;
                    BackboneTemplate::from_ensemble(frames)
                }
                _ => BackboneTemplate::idealized(target_tokens.len()),
            };
            let cfg = Tier3TrainConfig {
                d_model: input.d_model,
                n_heads: input.n_heads,
                ff_dim: input.ff_dim,
                n_layers: input.n_layers.unwrap_or(4),
                n_bins: input.n_bins,
                epochs: input.epochs.unwrap_or(40),
                batch_size: 32,
                learning_rate: input.learning_rate,
                weight_decay: input.weight_decay,
                train_noise_std: input.train_noise_std,
                seed: input.seed,
            };
            let (model, summary) = train_tier3_mle(&corpus, &cfg, &device);
            let (torsions, log_q) = sample_tier3_flow(&model, &target_tokens, input.n_samples, input.seed + 1000, &device);
            let (sample_coords, rg) = samples_to_coords(&target_tmpl, &torsions);
            Ok(TrainSampleOutput {
                mode: "tier3".into(),
                backend: "flex-wasm".into(),
                n_res: target_tmpl.n_res,
                n_atom: target_tmpl.n_res * 3,
                torsion_dim: target_tmpl.torsion_dim(),
                initial_nll: summary.initial_nll,
                final_nll: summary.final_nll,
                best_val_nll: summary.best_val_nll,
                sample_coords,
                rg,
                log_q,
            })
        }
        other => Err(format!("unknown mode '{other}' (expected tier2 or tier3)")),
    }
}

#[derive(Deserialize)]
pub struct ReweightInput {
    pub energies: Vec<f32>,
    pub log_q: Vec<f32>,
    pub temperature: f32,
    #[serde(default = "d_clip")]
    pub clip_fraction: f64,
    #[serde(default)]
    pub replica_temperatures: Option<Vec<f32>>,
    #[serde(default)]
    pub n_seeds_out: usize,
    #[serde(default = "d_seed")]
    pub seed: u64,
}

#[derive(Serialize, Debug)]
pub struct ReweightOutput {
    pub ess: f64,
    pub ess_fraction: f64,
    pub ess_raw: f64,
    pub ess_fraction_raw: f64,
    pub n_clipped: usize,
    pub mean_energy_raw: f64,
    pub mean_energy_reweighted: f64,
    pub min_energy: f32,
    /// Indices into the samples; one per replica temperature (or n_seeds_out without a ladder).
    pub seed_indices: Vec<usize>,
    pub normalized_weights: Vec<f64>,
}

/// Same reweighting and seed selection as the CLI's score_reweight_and_select (seed offset +2000 included).
pub fn reweight_select_impl(input: &ReweightInput) -> Result<ReweightOutput, String> {
    if input.energies.is_empty() || input.energies.len() != input.log_q.len() {
        return Err("energies and log_q must be non-empty and the same length".into());
    }
    if !(input.temperature > 0.0) {
        return Err("temperature must be > 0".into());
    }
    let rw = importance_reweight(&input.energies, &input.log_q, input.temperature, input.clip_fraction);
    let seed_indices = match &input.replica_temperatures {
        Some(temps) if !temps.is_empty() => {
            select_multitemp_seeds(&input.energies, &input.log_q, temps, input.clip_fraction, input.seed + 2000)
        }
        _ => systematic_resample(&rw.normalized_weights, input.n_seeds_out.max(1), input.seed + 2000),
    };
    let min_energy = input.energies.iter().copied().filter(|e| e.is_finite()).fold(f32::INFINITY, f32::min);
    Ok(ReweightOutput {
        ess: rw.ess,
        ess_fraction: rw.ess_fraction,
        ess_raw: rw.ess_raw,
        ess_fraction_raw: rw.ess_fraction_raw,
        n_clipped: rw.n_clipped,
        mean_energy_raw: rw.mean_energy_raw,
        mean_energy_reweighted: rw.mean_energy_reweighted,
        min_energy,
        seed_indices,
        normalized_weights: rw.normalized_weights,
    })
}

// ---- JS bindings: JSON string in, JSON string out (errors become thrown JS Errors) ----

#[wasm_bindgen]
pub fn train_sample(input_json: &str) -> Result<String, JsError> {
    let input: TrainSampleInput = serde_json::from_str(input_json).map_err(|e| JsError::new(&format!("bad input: {e}")))?;
    let out = train_sample_impl(&input).map_err(|e| JsError::new(&e))?;
    serde_json::to_string(&out).map_err(|e| JsError::new(&e.to_string()))
}

#[wasm_bindgen]
pub fn reweight_select(input_json: &str) -> Result<String, JsError> {
    let input: ReweightInput = serde_json::from_str(input_json).map_err(|e| JsError::new(&format!("bad input: {e}")))?;
    let out = reweight_select_impl(&input).map_err(|e| JsError::new(&e))?;
    serde_json::to_string(&out).map_err(|e| JsError::new(&e.to_string()))
}

#[wasm_bindgen]
pub fn version() -> String {
    format!("upside-bg-wasm {}", env!("CARGO_PKG_VERSION"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Small helical-ish ensemble built through the library's own geometry (no external data).
    fn toy_frames(n_res: usize, n_frames: usize) -> Vec<Vec<Vec3>> {
        let tmpl = BackboneTemplate::idealized(n_res);
        let dim = tmpl.torsion_dim();
        (0..n_frames)
            .map(|k| {
                let t: Vec<f32> = (0..dim)
                    .map(|i| {
                        let base = if i % 2 == 0 { -0.8 } else { -1.0 };
                        base + 0.15 * (((k * 7 + i * 13) % 11) as f32 / 11.0 - 0.5)
                    })
                    .collect();
                tmpl.abs_torsions_to_coords(&t)
            })
            .collect()
    }

    #[test]
    fn tier2_train_sample_shapes_and_reweight() {
        let frames = toy_frames(8, 40);
        let input = TrainSampleInput {
            mode: "tier2".into(), traj_coords: frames, train_proteins: vec![], target_fasta: None,
            target_template_coords: None, n_samples: 32, epochs: Some(3), hidden_dim: 32, n_layers: Some(2),
            n_bins: 8, d_model: 64, n_heads: 4, ff_dim: 128, learning_rate: 2e-3, weight_decay: 1e-4,
            train_noise_std: 0.04, seed: 7,
        };
        let out = train_sample_impl(&input).unwrap();
        assert_eq!((out.n_res, out.n_atom), (8, 24));
        assert_eq!(out.sample_coords.len(), 32);
        assert!(out.sample_coords.iter().all(|c| c.len() == 72 && c.iter().all(|v| v.is_finite())));
        assert!(out.log_q.iter().all(|v| v.is_finite()) && out.initial_nll.is_finite() && out.final_nll.is_finite());

        // Fake energies (Rg-based) through the same reweighting as the CLI.
        let energies: Vec<f32> = out.rg.iter().map(|r| 5.0 * r).collect();
        let temps = vec![0.8, 0.9, 1.0];
        let rw = reweight_select_impl(&ReweightInput {
            energies: energies.clone(), log_q: out.log_q.clone(), temperature: 0.85, clip_fraction: 0.01,
            replica_temperatures: Some(temps.clone()), n_seeds_out: 0, seed: 7,
        })
        .unwrap();
        let direct = importance_reweight(&energies, &out.log_q, 0.85, 0.01);
        assert_eq!(rw.ess, direct.ess);
        assert_eq!(rw.seed_indices, select_multitemp_seeds(&energies, &out.log_q, &temps, 0.01, 7 + 2000));
        assert_eq!(rw.seed_indices.len(), 3);
    }

    #[test]
    fn tier3_zero_shot_target() {
        let input = TrainSampleInput {
            mode: "tier3".into(), traj_coords: vec![],
            train_proteins: vec![TrainProtein { fasta: "ACDEFGHI".into(), traj_coords: toy_frames(8, 24) }],
            target_fasta: Some("GSWTEH".into()), target_template_coords: None, n_samples: 16, epochs: Some(2),
            hidden_dim: 32, n_layers: Some(1), n_bins: 8, d_model: 32, n_heads: 4, ff_dim: 64, learning_rate: 2e-3,
            weight_decay: 1e-4, train_noise_std: 0.04, seed: 3,
        };
        let out = train_sample_impl(&input).unwrap();
        assert_eq!((out.n_res, out.sample_coords.len()), (6, 16));
    }

    #[test]
    fn rejects_bad_input() {
        let bad = TrainSampleInput {
            mode: "tier2".into(), traj_coords: vec![vec![[0.0; 3]; 10]], train_proteins: vec![], target_fasta: None,
            target_template_coords: None, n_samples: 4, epochs: Some(1), hidden_dim: 8, n_layers: Some(1), n_bins: 8,
            d_model: 8, n_heads: 1, ff_dim: 8, learning_rate: 1e-3, weight_decay: 0.0, train_noise_std: 0.0, seed: 1,
        };
        assert!(train_sample_impl(&bad).unwrap_err().contains("3 backbone atoms"));
        assert!(reweight_select_impl(&ReweightInput {
            energies: vec![1.0], log_q: vec![], temperature: 1.0, clip_fraction: 0.01, replica_temperatures: None,
            n_seeds_out: 1, seed: 1
        })
        .is_err());
    }
}
