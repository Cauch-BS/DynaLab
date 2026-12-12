import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppApi } from "../App";
import { ApiError, errorText, getJson } from "../lib/api";
import {
  BROWSER_LIMITS,
  PHASE_LABEL,
  browserBGSupported,
  loadLocalBGRuns,
  saveLocalBGRuns,
  seededSpec,
  sequenceOf,
  sourceKey,
  sourceLabel,
  startBrowserBG,
  type BGSource,
  type LocalBGRun,
  type PhaseUpdate,
} from "../lib/bgLocal";
import { replicaColors } from "../lib/colors";
import { fmt } from "../lib/spec";
import type { BGCapabilities, BGRun, ExecutionMode, JobResponse, JobSpec, LocalRun } from "../lib/types";
import { RateLimitNotice, Row, StatusPill, type Tone } from "./ui";

type CapState =
  | { kind: "loading" }
  | { kind: "unavailable"; reason: string }
  | { kind: "ratelimited"; retryAfter: number | null }
  | { kind: "ok"; caps: BGCapabilities };

/** "browser" runs upside-bg as WebAssembly in this tab; the rest are the server's `backend` values. */
type Hardware = "browser" | "auto" | "flex" | "wgpu";
type AnyRun = BGRun | LocalBGRun;
const isLocal = (r: AnyRun | null | undefined): r is LocalBGRun => Boolean(r && (r as LocalBGRun).local);

const STATUS_TONE: Record<BGRun["status"], Tone> = {
  queued: "muted",
  running: "accent",
  completed: "ink",
  failed: "stop",
  cancelled: "muted",
};

const PARITY_NOTE =
  "Energies come from Upside compiled to WebAssembly. They track the native server engine closely (median difference 0.2 %, correlation 0.9999 on a 256-sample test) but differ by more than 1 unit on about a fifth of strained samples, so browser and server runs can pick different seeds.";

function ranOn(r: AnyRun): string {
  if (isLocal(r)) return "your browser (WebAssembly)";
  return r.backend === "wgpu" ? "server — GPU (wgpu)" : r.backend === "flex" ? "server — CPU (flex)" : r.backend ? `server — ${r.backend}` : "—";
}

export const BGPanel: React.FC<{ app: AppApi; spec: JobSpec; hasStructure: boolean }> = ({ app, spec, hasStructure }) => {
  const { userId } = app;
  const [cap, setCap] = useState<CapState>({ kind: "loading" });
  const [capTick, setCapTick] = useState(0);
  const [tier, setTier] = useState<"tier2" | "tier3">("tier2");
  const [hardware, setHardware] = useState<Hardware>(browserBGSupported() ? "browser" : "auto");
  const [sourceJob, setSourceJob] = useState<string>("");
  const [trainJobs, setTrainJobs] = useState<string[]>([]);
  const [sourceLocal, setSourceLocal] = useState<string>("");
  const [trainLocal, setTrainLocal] = useState<string[]>([]);
  const [targetT, setTargetT] = useState<number>(Math.min(...spec.temperatures));
  const [nSamples, setNSamples] = useState<number>(512);
  const [epochs, setEpochs] = useState<string>("");
  const [serverJobs, setServerJobs] = useState<JobResponse[] | null>(null);
  const [recent, setRecent] = useState<BGRun[]>([]);
  const [localHistory, setLocalHistory] = useState<LocalBGRun[]>(() => loadLocalBGRuns(userId));
  const [active, setActive] = useState<AnyRun | null>(null);
  const [error, setError] = useState<string>("");
  const [rateLimit, setRateLimit] = useState<{ retryAfter: number | null; what: string } | null>(null);
  const [busy, setBusy] = useState<"" | "start" | "launch">("");
  const [launchMode, setLaunchMode] = useState<ExecutionMode>("cloud_batch");
  const [job, setJob] = useState<{ phase: PhaseUpdate; startedAt: number; cancel: () => void } | null>(null);
  const [, setTick] = useState(0);
  const pollRef = useRef<number | null>(null);
  const onBrowser = hardware === "browser";
  // Server seeding only where the server may compute (never on the public site) and has upside-bg.
  const serverOk = cap.kind === "ok" && cap.caps.server_compute !== false && cap.caps.available;

  const handleErr = useCallback((err: unknown, what: string) => {
    if (err instanceof ApiError && err.rateLimited) {
      setRateLimit({ retryAfter: err.retryAfter, what });
      setError("");
    } else {
      setError(`${what}: ${errorText(err)}`);
    }
  }, []);

  // Server capabilities only gate the "DynaLab server" hardware; browser runs work without them.
  useEffect(() => {
    let cancelled = false;
    setCap({ kind: "loading" });
    getJson<BGCapabilities>("/v1/bg/capabilities")
      .then((caps) => {
        if (cancelled) return;
        if (!caps || typeof caps.available !== "boolean") {
          setCap({ kind: "unavailable", reason: "The server returned an unexpected capabilities response." });
        } else if (caps.server_compute === false) {
          setCap({ kind: "ok", caps });
        } else if (!caps.available) {
          const missing = [!caps.binary && "upside-bg binary", !caps.libupside && "libupside"].filter(Boolean);
          setCap({
            kind: "unavailable",
            reason: missing.length ? `Missing on the server: ${missing.join(", ")}.` : "The server reports the generator is disabled.",
          });
        } else {
          setCap({ kind: "ok", caps });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.rateLimited) setCap({ kind: "ratelimited", retryAfter: err.retryAfter });
        else
          setCap({
            kind: "unavailable",
            reason:
              err instanceof ApiError && err.notDeployed
                ? "This server does not expose the /v1/bg API."
                : `Could not reach the capabilities endpoint (${errorText(err)}).`,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [capTick]);

  // Fall back to the browser when the server cannot run the generator.
  useEffect(() => {
    if (cap.kind !== "loading" && !serverOk && !onBrowser) setHardware("browser");
  }, [cap.kind, serverOk, onBrowser]);

  useEffect(() => {
    if (!serverOk || !userId) return;
    getJson<BGRun[]>("/v1/bg/runs?limit=20", { userId })
      .then((rs) => setRecent(Array.isArray(rs) ? rs : []))
      .catch((err) => handleErr(err, "Listing seeding runs"));
  }, [serverOk, userId, handleErr]);
  // Completed server jobs are training sources for both hardware choices (browser downloads their replicas).
  useEffect(() => {
    if (!userId) return;
    getJson<JobResponse[]>("/v1/jobs?limit=20", { userId })
      .then((js) => setServerJobs(Array.isArray(js) ? js : []))
      .catch(() => setServerJobs(null));
  }, [userId]);

  // ---- training sources ----
  const targetSeq = useMemo(() => sequenceOf(spec), [spec]);
  const completedJobs = useMemo(() => {
    const byId: Record<string, JobResponse> = { ...app.jobs };
    for (const j of serverJobs ?? []) byId[j.id] = j;
    return Object.values(byId).filter((j) => j.status === "completed");
  }, [app.jobs, serverJobs]);
  const browserRuns = useMemo(
    () =>
      Object.values(app.localRuns)
        .filter((r): r is LocalRun & { upBytes: Uint8Array } => r.status === "completed" && Boolean(r.upBytes))
        .sort((a, b) => b.createdAt - a.createdAt),
    [app.localRuns]
  );
  // Browser-seeding sources: finished browser runs plus completed server jobs that have trajectories.
  const allSources = useMemo<BGSource[]>(
    () => [
      ...browserRuns.map((run): BGSource => ({ kind: "local", run })),
      ...completedJobs
        .filter((job) => job.replica_keys.length > 0)
        .map((job): BGSource => ({ kind: "job", job, spec: app.jobSpecs[job.id] ?? null })),
    ],
    [browserRuns, completedJobs, app.jobSpecs]
  );
  // "Train on this run" needs the same protein. A job's spec is known only if it was submitted from this browser;
  // other jobs are offered too and the worker checks their sequence after download.
  const sameProteinSources = useMemo(
    () =>
      allSources.filter((s) => {
        const sp = s.kind === "local" ? s.run.spec : s.spec;
        return sp ? Boolean(targetSeq && sequenceOf(sp) === targetSeq) : true;
      }),
    [allSources, targetSeq]
  );

  useEffect(() => {
    if (!sourceJob && completedJobs.length) setSourceJob(completedJobs[0].id);
    if (completedJobs.length) setTrainJobs((prev) => (prev.length ? prev : completedJobs.slice(0, 1).map((j) => j.id)));
  }, [completedJobs, sourceJob]);
  useEffect(() => {
    if (!sameProteinSources.some((s) => sourceKey(s) === sourceLocal))
      setSourceLocal(sameProteinSources[0] ? sourceKey(sameProteinSources[0]) : "");
  }, [sameProteinSources, sourceLocal]);
  useEffect(() => {
    if (allSources.length) setTrainLocal((prev) => (prev.length ? prev : [sourceKey(allSources[0])]));
  }, [allSources]);

  useEffect(() => {
    setTargetT((t) => (spec.temperatures.includes(t) ? t : Math.min(...spec.temperatures)));
  }, [spec.temperatures]);

  // Elapsed-time ticker while a browser run is in flight; terminate it if the panel unmounts.
  useEffect(() => {
    if (!job) return;
    const t = window.setInterval(() => setTick((n) => n + 1), 250);
    return () => window.clearInterval(t);
  }, [job]);
  const jobRef = useRef(job);
  jobRef.current = job;
  useEffect(() => () => jobRef.current?.cancel(), []);

  // Poll an active server run until it settles; back off on 429 using Retry-After.
  useEffect(() => {
    if (!active || isLocal(active) || active.status === "completed" || active.status === "failed") return;
    let cancelled = false;
    const tick = async () => {
      let delay = 2000;
      try {
        const r = await getJson<BGRun>(`/v1/bg/runs/${encodeURIComponent(active.id)}`, { userId });
        if (cancelled) return;
        setActive(r);
        setRecent((prev) => [r, ...prev.filter((p) => p.id !== r.id)]);
        setRateLimit(null);
        if (r.status === "completed" || r.status === "failed") return;
      } catch (err) {
        if (cancelled) return;
        handleErr(err, "Polling the seeding run");
        if (err instanceof ApiError && err.rateLimited) delay = Math.max(2, err.retryAfter ?? 5) * 1000;
        else delay = 5000;
      }
      pollRef.current = window.setTimeout(tick, delay);
    };
    pollRef.current = window.setTimeout(tick, 1500);
    return () => {
      cancelled = true;
      if (pollRef.current) window.clearTimeout(pollRef.current);
    };
    // Re-arm only when the run identity or its terminal state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id, active?.status === "completed" || active?.status === "failed"]);

  const remember = (r: LocalBGRun) =>
    setLocalHistory((prev) => {
      const next = [r, ...prev.filter((p) => p.id !== r.id)];
      saveLocalBGRuns(userId, next);
      return next;
    });

  const maxSamples = !onBrowser && cap.kind === "ok" ? cap.caps.max_samples : BROWSER_LIMITS.maxSamples;

  const startBrowser = () => {
    const sources =
      tier === "tier2"
        ? sameProteinSources.filter((s) => sourceKey(s) === sourceLocal)
        : allSources.filter((s) => trainLocal.includes(sourceKey(s))).slice(0, 8);
    if (tier === "tier2" && !sources.length) return setError("Pick a finished run of this protein to train on.");
    if (tier === "tier3" && !sources.length) return setError("Pick at least one finished run (up to 8) to transfer from.");
    const ep = epochs.trim() ? Number(epochs) : BROWSER_LIMITS.defaultEpochs;
    if (!Number.isInteger(ep) || ep < 1 || ep > BROWSER_LIMITS.maxEpochs)
      return setError(`Epochs must be a whole number from 1 to ${BROWSER_LIMITS.maxEpochs} for browser runs.`);
    if (!Number.isInteger(nSamples) || nSamples < 16 || nSamples > BROWSER_LIMITS.maxSamples)
      return setError(`Samples must be from 16 to ${BROWSER_LIMITS.maxSamples} for browser runs.`);
    const now = new Date().toISOString();
    const base: LocalBGRun = {
      local: true,
      id: `local-${Date.now().toString(36)}`,
      user_id: userId ?? "",
      status: "running",
      tier,
      backend: "flex-wasm",
      created_at: now,
      updated_at: now,
      metrics: null,
      seeds: null,
      energy_histogram: null,
      error_message: null,
      seeded_job_id: null,
      spec: { ...spec, seeder: "upside_bg" },
      seed_coords: null,
      source_label: sources.map(sourceLabel).join("; "),
    };
    setActive(base);
    const handle = startBrowserBG(
      { spec: base.spec, tier, sources, userId, targetTemperature: targetT, nSamples, epochs: ep, seed: spec.seed },
      (p) => setJob((j) => (j ? { ...j, phase: p } : j))
    );
    setJob({ phase: { phase: "compiling", detail: "" }, startedAt: performance.now(), cancel: handle.cancel });
    handle.promise
      .then((res) => {
        const done: LocalBGRun = {
          ...base,
          status: "completed",
          updated_at: new Date().toISOString(),
          metrics: res.metrics as unknown as LocalBGRun["metrics"],
          seeds: res.seeds,
          energy_histogram: res.energy_histogram,
          seed_coords: res.seed_coords,
          n_train_frames: res.n_train_frames,
          energy_nonfinite: res.energy_nonfinite,
        };
        setActive(done);
        remember(done);
      })
      .catch((err: Error) => {
        const cancelled = err.message === "Cancelled";
        const failed: LocalBGRun = {
          ...base,
          status: cancelled ? "cancelled" : "failed",
          updated_at: new Date().toISOString(),
          error_message: cancelled ? null : err instanceof ApiError && err.rateLimited ? errorText(err) : err.message,
        };
        setActive(failed);
        if (!cancelled) remember(failed);
        if (err instanceof ApiError && err.rateLimited) setRateLimit({ retryAfter: err.retryAfter, what: "compiling the energy model" });
      })
      .finally(() => setJob(null));
  };

  const startServer = async () => {
    if (tier === "tier2" && !sourceJob) return setError("Pick a finished server run of this protein to train on.");
    if (tier === "tier3" && trainJobs.length === 0) return setError("Pick at least one finished server run (up to 8) to transfer from.");
    setBusy("start");
    try {
      const body: Record<string, unknown> = {
        tier,
        spec: { ...spec, seeder: "upside_bg" },
        target_temperature: targetT,
        n_samples: nSamples,
        backend: hardware,
      };
      if (tier === "tier2") body.source_job_id = sourceJob;
      else body.train_job_ids = trainJobs;
      body.seed = spec.seed;
      if (epochs.trim()) body.epochs = Number(epochs);
      const r = await getJson<BGRun>("/v1/bg/runs", { userId, json: body });
      setActive(r);
      setRecent((prev) => [r, ...prev.filter((p) => p.id !== r.id)]);
    } catch (err) {
      handleErr(err, "Starting the seeding run");
    } finally {
      setBusy("");
    }
  };

  const start = () => {
    setError("");
    setRateLimit(null);
    if (!userId) return setError("Control plane unavailable: no user session.");
    if (!hasStructure) return setError("Load a structure first: the generator is built for this sequence.");
    if (onBrowser) startBrowser();
    else void startServer();
  };

  const launchOverrides = {
    duration: spec.duration,
    frame_interval: spec.frame_interval,
    replica_interval: spec.replica_interval > 0 ? spec.replica_interval : 20,
  };

  const launch = async () => {
    if (!active || !userId) return;
    setError("");
    setRateLimit(null);
    setBusy("launch");
    try {
      if (isLocal(active)) {
        const seeded = seededSpec(active, launchOverrides);
        if (launchMode === "wasm_client") {
          // Every replica runs in the browser, each from its own seed.
          app.runWasm(seeded);
          return;
        }
        const job = await app.submitCloud(seeded);
        const next = { ...active, seeded_job_id: job.id };
        setActive(next);
        remember(next);
        app.navigate({ page: "run", id: job.id });
        return;
      }
      const job = await getJson<JobResponse>(`/v1/bg/runs/${encodeURIComponent(active.id)}/launch`, {
        userId,
        json: { execution_mode: launchMode, ...launchOverrides },
      });
      const seeds = [...(active.seeds ?? [])].sort((a, b) => a.replica_index - b.replica_index);
      const launchedSpec: JobSpec = {
        ...spec,
        seeder: "upside_bg",
        temperatures: seeds.length ? seeds.map((s) => s.temperature) : spec.temperatures,
        replica_interval: launchOverrides.replica_interval,
      };
      app.registerJob(job, launchedSpec);
      setActive({ ...active, seeded_job_id: job.id });
      void app.refreshCredits();
      app.navigate({ page: "run", id: job.id });
    } catch (err) {
      handleErr(err, "Launching T-REMD");
    } finally {
      setBusy("");
    }
  };

  const m = active?.metrics ?? null;
  const seeds = active?.seeds ? [...active.seeds].sort((a, b) => a.replica_index - b.replica_index) : null;
  const seedColors = replicaColors(seeds?.length ?? 1);
  const runs: AnyRun[] = [...localHistory, ...(serverOk ? recent : [])].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const elapsed = job ? (performance.now() - job.startedAt) / 1000 : 0;

  return (
    <section className="card" aria-label="Boltzmann seeding" data-testid="bg-panel">
      <div className="sec">
        <div className="sec-head">
          <span className="lbl">Boltzmann seeding</span>
          <span className="m muted small">{onBrowser ? "runs in your browser" : "runs on the DynaLab server"}</span>
        </div>
        <fieldset className="radio-set">
          <legend className="ink2">Train the generator</legend>
          <label className="check">
            <input type="radio" name="bg-tier" checked={tier === "tier2"} onChange={() => setTier("tier2")} data-testid="bg-tier-tier2" />
            <span>
              Train on this run
              <span className="muted small block">Learns from a finished simulation of this same protein.</span>
            </span>
          </label>
          <label className="check">
            <input type="radio" name="bg-tier" checked={tier === "tier3"} onChange={() => setTier("tier3")} data-testid="bg-tier-tier3" />
            <span>
              Transfer from other runs
              <span className="muted small block">Learns from finished runs of other proteins and applies that to this sequence.</span>
            </span>
          </label>
        </fieldset>

        {tier === "tier2" && onBrowser && (
          <label className="field">
            <span>Finished run of this protein</span>
            <select value={sourceLocal} onChange={(e) => setSourceLocal(e.target.value)} data-testid="bg-source-local">
              {sameProteinSources.length === 0 && <option value="">No finished runs of this protein yet</option>}
              {sameProteinSources.map((s) => (
                <option key={sourceKey(s)} value={sourceKey(s)}>
                  {sourceLabel(s)}
                  {s.kind === "local" ? ` · ${s.run.traj?.n_frames ?? "?"} frames` : s.spec ? "" : " · sequence checked after download"}
                </option>
              ))}
            </select>
          </label>
        )}
        {tier === "tier2" && !onBrowser && (
          <label className="field">
            <span>Finished server run of this protein</span>
            <select value={sourceJob} onChange={(e) => setSourceJob(e.target.value)} data-testid="bg-source-job">
              {completedJobs.length === 0 && <option value="">No finished server runs yet</option>}
              {completedJobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.name} · {j.id}
                </option>
              ))}
            </select>
          </label>
        )}
        {tier === "tier3" && (
          <fieldset className="radio-set" data-testid="bg-train-jobs">
            <legend className="ink2">
              Runs to learn from · {(onBrowser ? trainLocal : trainJobs).length} of 8
            </legend>
            {(onBrowser ? allSources.length : completedJobs.length) === 0 && <span className="muted small">No finished runs yet.</span>}
            {onBrowser
              ? allSources.slice(0, 20).map((s) => {
                  const k = sourceKey(s);
                  const sp = s.kind === "local" ? s.run.spec : s.spec;
                  return (
                    <label key={k} className="check">
                      <input
                        type="checkbox"
                        checked={trainLocal.includes(k)}
                        disabled={!trainLocal.includes(k) && trainLocal.length >= 8}
                        onChange={(e) => setTrainLocal((prev) => (e.target.checked ? [...prev, k] : prev.filter((x) => x !== k)))}
                      />
                      <span>
                        {sourceLabel(s)}
                        {sp && <span className="m muted small"> · {sequenceOf(sp).length} res</span>}
                      </span>
                    </label>
                  );
                })
              : completedJobs.slice(0, 20).map((j) => (
                  <label key={j.id} className="check">
                    <input
                      type="checkbox"
                      checked={trainJobs.includes(j.id)}
                      disabled={!trainJobs.includes(j.id) && trainJobs.length >= 8}
                      onChange={(e) => setTrainJobs((prev) => (e.target.checked ? [...prev, j.id] : prev.filter((x) => x !== j.id)))}
                    />
                    <span>
                      {j.name} <span className="m muted small">{j.id}</span>
                    </span>
                  </label>
                ))}
          </fieldset>
        )}
        {onBrowser && (tier === "tier2" ? sameProteinSources.length === 0 : allSources.length === 0) && (
          <p className="muted small flush">
            Finish a run first: “Run in browser · free” in this tab (kept in memory until you reload), or a completed cloud job.
          </p>
        )}
        {!onBrowser && completedJobs.length === 0 && (
          <p className="muted small flush">
            Finish a cloud run, or use “Save to server” in a browser run’s Run log, to train on the server.
          </p>
        )}
        <div className="form-grid">
          <label className="field">
            <span>Target T</span>
            <select className="m" value={targetT} onChange={(e) => setTargetT(Number(e.target.value))} data-testid="bg-target-t">
              {spec.temperatures.map((t) => (
                <option key={t} value={t}>
                  {t.toFixed(2)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Samples</span>
            <input
              type="number"
              className="m"
              min={16}
              max={maxSamples}
              value={nSamples}
              onChange={(e) => setNSamples(Number(e.target.value))}
              data-testid="bg-samples"
            />
          </label>
        </div>
        <details className="advanced" data-testid="bg-advanced">
          <summary>Advanced</summary>
          <div className="advanced-body">
            <label className="field narrow">
              <span>Epochs</span>
              <input
                type="number"
                className="m"
                min={1}
                max={onBrowser ? BROWSER_LIMITS.maxEpochs : undefined}
                placeholder={onBrowser ? `default ${BROWSER_LIMITS.defaultEpochs}` : "server default"}
                value={epochs}
                onChange={(e) => setEpochs(e.target.value)}
                data-testid="bg-epochs"
              />
            </label>
            <HardwarePicker cap={cap} serverOk={serverOk} value={hardware} onChange={setHardware} onRetry={() => setCapTick((t) => t + 1)} />
          </div>
        </details>
        {job ? (
          <div className="bg-progress" role="status" aria-live="polite" data-testid="bg-progress">
            <span className="spinner" aria-hidden="true" />
            <span data-testid="bg-phase">
              {PHASE_LABEL[job.phase.phase]}
              {(job.phase.phase === "scoring" || job.phase.phase === "downloading") && job.phase.total
                ? ` ${Math.min((job.phase.done ?? 0) + (job.phase.phase === "downloading" ? 1 : 0), job.phase.total)} / ${job.phase.total}`
                : ""}
              {job.phase.detail ? <span className="muted"> · {job.phase.detail}</span> : null}
            </span>
            <span className="m muted" data-testid="bg-elapsed">
              {elapsed.toFixed(1)} s
            </span>
            <button type="button" className="btn btn-sm btn-stop" onClick={() => job.cancel()} data-testid="bg-cancel-btn">
              Cancel
            </button>
          </div>
        ) : (
          <button type="button" className="btn btn-primary" onClick={start} disabled={busy === "start" || !userId} data-testid="bg-start-btn">
            {busy === "start" ? "Starting…" : onBrowser ? "Train & sample seeds in this browser" : "Train & sample seeds on the server"}
          </button>
        )}
        {rateLimit && <RateLimitNotice retryAfter={rateLimit.retryAfter} what={rateLimit.what.toLowerCase()} testId="bg-rate-limit" />}
        {error && (
          <div className="notice notice-warn" role="alert" data-testid="bg-error">
            {error}
          </div>
        )}
      </div>

      {active && (
        <div className="sec" data-testid="bg-run">
          <div className="sec-head">
            <span className={`strong ${isLocal(active) ? "" : "m"}`}>{isLocal(active) ? "Local run" : active.id}</span>
            <StatusPill tone={STATUS_TONE[active.status]} testId="bg-status">
              {active.status === "queued"
                ? "Queued"
                : active.status === "running"
                  ? isLocal(active)
                    ? "Running"
                    : "Training & sampling"
                  : active.status === "completed"
                    ? "Seeds ready"
                    : active.status === "cancelled"
                      ? "Cancelled"
                      : "Failed"}
            </StatusPill>
          </div>
          {active.error_message && <div className="notice notice-warn">{active.error_message}</div>}
          {m && (
            <dl className="dl" data-testid="bg-metrics">
              <div className="dl-row">
                <dt>Ran on</dt>
                <dd data-testid="bg-ran-on" title={isLocal(active) ? PARITY_NOTE : undefined}>
                  {ranOn(active)}
                  {isLocal(active) && (
                    <span className="muted small block">WASM energies can differ slightly from the server’s; seeds may differ.</span>
                  )}
                </dd>
              </div>
              {isLocal(active) && active.source_label && <Row k="Trained on" v={active.source_label} />}
              <Row k="Residues · torsions" v={`${m.n_res} · ${m.torsion_dim}`} mono />
              <Row k="NLL" v={`${fmt.n(m.initial_nll)} → ${fmt.n(m.final_nll)} (best val ${fmt.n(m.best_val_nll)})`} mono />
              <Row
                k="ESS, clipped weights"
                v={`${fmt.n(m.ess_fraction * 100, 1)} % · ${fmt.int(m.ess)} · ${m.n_clipped} clipped`}
                mono
              />
              <Row k="ESS, raw weights" v={`${fmt.n(m.ess_fraction_raw * 100, 1)} % · ${fmt.int(m.ess_raw)}`} mono />
              <Row k="⟨E⟩ raw → reweighted" v={`${fmt.n(m.mean_energy_raw, 1)} → ${fmt.n(m.mean_energy_reweighted, 1)}`} mono />
              <Row k="Min energy" v={fmt.n(m.min_energy, 1)} mono />
              {isLocal(active) ? (
                <Row
                  k="Train+sample · score · total"
                  v={`${fmt.n(m.train_seconds, 1)} s · ${fmt.n(m.score_seconds, 1)} s · ${fmt.n(m.total_seconds, 1)} s${
                    m.threads && m.threads > 1 ? ` · ${m.threads} threads` : ""
                  }`}
                  mono
                />
              ) : (
                <Row k="Train · sample" v={`${fmt.n(m.train_seconds, 1)} s · ${fmt.n(m.sample_seconds, 1)} s`} mono />
              )}
            </dl>
          )}
          {m && (m.ess < 5 || m.ess_fraction < 0.01) && (
            <div className="notice notice-warn" role="status" data-testid="bg-low-ess">
              Low effective sample size ({fmt.n(m.ess, 1)} of {Math.round(m.ess / Math.max(m.ess_fraction, 1e-9))} samples):
              the reweighted ensemble is dominated by a few structures, so the seeds may be near-duplicates. Train on a
              longer source run, or raise samples.
              {m.best_val_nll - m.final_nll > 10 ? " Training NLL is far below validation NLL, which suggests the flow overfit a short trajectory." : ""}
            </div>
          )}
          {active.energy_histogram && <EnergyHistogram h={active.energy_histogram} />}
          {seeds && seeds.length > 0 && (
            <div className="table-box">
              <table className="t" data-testid="bg-seeds-table">
                <caption className="lbl cap">Per-replica seeds</caption>
                <thead>
                  <tr>
                    <th scope="col">Replica</th>
                    <th scope="col" className="r">
                      T
                    </th>
                    <th scope="col" className="r">
                      Energy
                    </th>
                    <th scope="col" className="r">
                      Rg (Å)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {seeds.map((s, i) => (
                    <tr key={s.replica_index}>
                      <th scope="row">
                        <span className="swatch-label">
                          <span className="swatch" style={{ background: seedColors[i] }} />R{s.replica_index}
                        </span>
                      </th>
                      <td className="m r">{s.temperature.toFixed(2)}</td>
                      <td className="m r">{fmt.n(s.energy, 1)}</td>
                      <td className="m r">{fmt.n(s.rg, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {active.status === "completed" && (
            <div className="inline-form">
              <label className="field grow">
                <span>Execute on</span>
                <select value={launchMode} onChange={(e) => setLaunchMode(e.target.value as ExecutionMode)} data-testid="bg-launch-mode">
                  <option value="cloud_batch">Cloud Batch</option>
                  {!isLocal(active) && <option value="byoc">Bring your own compute</option>}
                  <option value="wasm_client">{isLocal(active) ? "This browser (every replica, from its seed)" : "Browser client"}</option>
                </select>
              </label>
              {active.seeded_job_id ? (
                <a className="btn" href={`#/run/${encodeURIComponent(active.seeded_job_id)}`}>
                  Open seeded run
                </a>
              ) : (
                <button type="button" className="btn btn-primary" onClick={launch} disabled={busy === "launch" || !seeds?.length} data-testid="bg-launch-btn">
                  {busy === "launch" ? "Launching…" : "Launch T-REMD from these seeds"}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {runs.length > 0 && (
        <div className="sec">
          <span className="lbl">Recent seeding runs</span>
          <ul className="plain-list" data-testid="bg-recent">
            {runs.slice(0, 8).map((r) => (
              <li key={r.id}>
                <button type="button" className="link-btn" aria-pressed={active?.id === r.id} onClick={() => !job && setActive(r)}>
                  <span className={isLocal(r) ? "" : "m"}>{isLocal(r) ? "Local run" : r.id}</span>
                </button>
                <span className="muted small">
                  {r.tier === "tier2" ? "Trained on this run" : "Transferred"} · {isLocal(r) ? "browser" : "server"} · {r.status} ·{" "}
                  {fmt.iso(r.created_at)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};

/** Raw vs reweighted sample-energy distribution (both normalised to share of samples). */
const EnergyHistogram: React.FC<{ h: { edges: number[]; raw: number[]; reweighted: number[] } }> = ({ h }) => {
  const [hover, setHover] = useState<number | null>(null);
  const n = Math.min(h.raw.length, h.reweighted.length, h.edges.length - 1);
  if (n <= 0) return null;
  const share = (a: number[]) => {
    const s = a.slice(0, n).reduce((x, y) => x + Math.max(0, y), 0) || 1;
    return a.slice(0, n).map((v) => Math.max(0, v) / s);
  };
  const raw = share(h.raw);
  const rw = share(h.reweighted);
  const ymax = Math.max(...raw, ...rw, 1e-9);
  const W = 300;
  const H = 90;
  const bw = W / n;
  const y = (v: number) => H - (v / ymax) * H;
  const step = rw.map((v, i) => `${(i * bw).toFixed(1)},${y(v).toFixed(1)} ${((i + 1) * bw).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <figure className="hist" data-testid="bg-histogram">
      <figcaption className="hist-head">
        <span className="strong">Sample energy</span>
        <span className="hist-legend">
          <span>
            <i className="raw" />
            raw
          </span>
          <span>
            <i className="rw" />
            reweighted
          </span>
        </span>
      </figcaption>
      <div className="hist-box" onPointerLeave={() => setHover(null)}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`Energy histogram of generator samples, raw versus reweighted, from ${fmt.n(h.edges[0], 1)} to ${fmt.n(h.edges[n], 1)}`}
        >
          {raw.map((v, i) => (
            <rect key={i} x={i * bw + 0.5} width={Math.max(0.5, bw - 1)} y={y(v)} height={H - y(v)} fill={hover === i ? "#B9B4AA" : "#DCD9D2"} />
          ))}
          <polyline points={step} fill="none" stroke="#0F6E5C" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          {raw.map((_, i) => (
            <rect key={`h${i}`} x={i * bw} width={bw} y={0} height={H} fill="transparent" onPointerEnter={() => setHover(i)} />
          ))}
        </svg>
        {hover != null && (
          <div className={`plot-tip m ${hover / n > 0.6 ? "left" : ""}`} style={{ left: `${((hover + 0.5) / n) * 100}%` }}>
            {fmt.n(h.edges[hover], 1)} … {fmt.n(h.edges[hover + 1], 1)} · raw {fmt.n(raw[hover] * 100, 1)} % · rw {fmt.n(rw[hover] * 100, 1)} %
          </div>
        )}
      </div>
      <div className="m hist-axis">
        <span>{fmt.n(h.edges[0], 1)}</span>
        <span>energy (Upside units) · share of samples</span>
        <span>{fmt.n(h.edges[n], 1)}</span>
      </div>
    </figure>
  );
};

/** "Hardware": this browser (default) or the DynaLab server; plain meaning first, the API value in small mono. */
const HardwarePicker: React.FC<{
  cap: CapState;
  serverOk: boolean;
  value: Hardware;
  onChange: (v: Hardware) => void;
  onRetry: () => void;
}> = ({ cap, serverOk, value, onChange, onRetry }) => {
  const caps = cap.kind === "ok" ? cap.caps : null;
  const allowed = new Set(caps?.backends ?? []);
  const autoTo = caps?.auto_backend ?? "flex";
  const autoHint = autoTo === "wgpu" ? "GPU, falling back to CPU" : `on this server: ${autoTo === "flex" ? "CPU" : autoTo}`;
  const browserOk = browserBGSupported();
  const opts: { v: Hardware; label: string; tech: string; hint: string; enabled: boolean; why?: string }[] = [
    {
      v: "browser",
      label: "Your browser (WebAssembly, CPU)",
      tech: "flex-wasm",
      hint: "runs in this tab; no server queue, no credits. A ubiquitin-sized protein takes seconds to about a minute.",
      enabled: browserOk,
      why: "this browser lacks Web Workers or WebAssembly",
    },
    { v: "auto", label: "DynaLab server — Automatic", tech: "auto", hint: autoHint, enabled: Boolean(caps), why: "server unavailable" },
    {
      v: "flex",
      label: "DynaLab server — CPU",
      tech: "flex",
      hint: "multithreaded CPU; fastest for proteins this size",
      enabled: allowed.has("flex"),
      why: "server unavailable",
    },
    {
      v: "wgpu",
      label: "DynaLab server — GPU",
      tech: "wgpu",
      hint: "graphics card via Vulkan/Metal",
      enabled: allowed.has("wgpu"),
      why: "not enabled on this server",
    },
  ];
  // Server options appear only where the server may compute (local dev); then every one stays listed so it is
  // discoverable, and unavailable ones are disabled with the reason. The public site shows the browser only.
  const shown = serverOk ? opts : opts.filter((o) => o.v === "browser");
  const serverNote = cap.kind === "ok" && cap.caps.server_compute !== false && !cap.caps.available;
  return (
    <fieldset className="radio-set" data-testid="bg-hardware">
      <legend className="ink2">Hardware</legend>
      {shown.map((o) => (
        <label key={o.v} className={`check ${o.enabled ? "" : "is-disabled"}`}>
          <input
            type="radio"
            name="bg-hardware"
            value={o.v}
            checked={value === o.v}
            disabled={!o.enabled}
            onChange={() => onChange(o.v)}
            data-testid={`bg-hw-${o.v}`}
          />
          <span>
            {o.label} <span className="m muted small">({o.tech})</span>
            <span className="muted small block">{o.enabled ? o.hint : `${o.hint} · ${o.why}`}</span>
          </span>
        </label>
      ))}
      {serverNote && (
        <div className="notice small" role="status" data-testid="bg-unavailable">
          Server seeding is unavailable here (upside-bg or libupside is missing). Browser seeding still works.{" "}
          <button type="button" className="link-btn" onClick={onRetry}>
            Check again
          </button>
        </div>
      )}
      <p className="muted small flush">
        {serverOk
          ? "Training runs in seconds on CPU at this scale; GPU start-up costs outweigh its speed for small proteins."
          : "Training, sampling and scoring run in this tab; the server only compiles the energy model (about a second)."}
      </p>
    </fieldset>
  );
};
