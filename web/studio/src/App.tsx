import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Header } from "./components/Header";
import { NewRunView } from "./views/NewRunView";
import { RunView } from "./views/RunView";
import { RunsView } from "./views/RunsView";
import { AtlasView } from "./views/AtlasView";
import { BillingView } from "./views/BillingView";
import { LoginView } from "./views/LoginView";
import { compileUp, compileUpAll, extractTrajectory } from "./lib/serverTools";
import { upsideThreadCount } from "./lib/threads";
import { ApiView } from "./views/ApiView";
import { RateLimitNotice } from "./components/ui";
import { ApiError, errorText, getJson, request, triggerDownload } from "./lib/api";
import { DEFAULT_DRAFT, buildJobSpec, draftFromSpec } from "./lib/spec";
import type { ByocTarget, Draft, JobResponse, JobSpec, LocalReplica, LocalRun, RunEvent } from "./lib/types";
import type { ProgressSample, WasmRunPayload, WasmRunResult } from "./workers/upsideWorker";

/** Simulation time units per hour, e.g. 1.2e4 → "12,000". */
function fmtRate(v: number): string {
  return v >= 100 ? Math.round(v).toLocaleString("en-US") : v.toPrecision(3);
}

export type Route =
  | { page: "new" }
  | { page: "runs" }
  | { page: "run"; id: string }
  | { page: "atlas" }
  | { page: "api" }
  | { page: "login" }
  | { page: "billing"; checkout?: "success" | "cancel" };

function parseHash(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const params = new URLSearchParams(query);
  const parts = path.split("/").filter(Boolean);
  switch (parts[0]) {
    case "runs":
      return { page: "runs" };
    case "run":
      return parts[1] ? { page: "run", id: decodeURIComponent(parts[1]) } : { page: "runs" };
    case "atlas":
      return { page: "atlas" };
    case "billing": {
      const c = params.get("checkout");
      return { page: "billing", checkout: c === "success" || c === "cancel" ? c : undefined };
    }
    case "api":
      return { page: "api" };
    case "login":
      return { page: "login" };
    default:
      return { page: "new" };
  }
}

export function href(r: Route): string {
  if (r.page === "run") return `#/run/${encodeURIComponent(r.id)}`;
  if (r.page === "billing" && r.checkout) return `#/billing?checkout=${r.checkout}`;
  return `#/${r.page}`;
}

const LS_USER = "dynalab.userId"; // legacy (round 1): anonymous user id
const LS_SESSION = "dynalab.session";
const LS_ACCOUNTS = "dynalab.accounts"; // email -> user id created in this browser
const LS_SPECS = "dynalab.jobSpecs";

export interface Session {
  userId: string;
  email: string | null; // null = guest
}

function loadSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(LS_SESSION) || "null");
    if (s && typeof s.userId === "string") return { userId: s.userId, email: s.email ?? null };
  } catch {
    /* fall through */
  }
  const legacy = localStorage.getItem(LS_USER);
  return legacy ? { userId: legacy, email: null } : null;
}

function saveSession(s: Session | null) {
  try {
    if (s) localStorage.setItem(LS_SESSION, JSON.stringify(s));
    else localStorage.removeItem(LS_SESSION);
    localStorage.removeItem(LS_USER);
  } catch {
    /* storage unavailable: session lasts for this page only */
  }
}

function loadAccounts(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LS_ACCOUNTS) || "{}");
  } catch {
    return {};
  }
}

function rememberAccount(email: string, userId: string) {
  const m = loadAccounts();
  m[email] = userId;
  try {
    localStorage.setItem(LS_ACCOUNTS, JSON.stringify(m));
  } catch {
    /* ignore */
  }
}

function forgetAccount(email: string) {
  const m = loadAccounts();
  delete m[email];
  try {
    localStorage.setItem(LS_ACCOUNTS, JSON.stringify(m));
  } catch {
    /* ignore */
  }
}

export interface Purchase {
  at: number;
  label: string;
  credits: number;
  priceUsd: number;
  balanceAfter: number | null;
}

interface UserResp {
  id: string;
  email: string;
  tier: string;
  credit_balance_vcpu_min: number;
}

function loadSpecs(): Record<string, JobSpec> {
  try {
    return JSON.parse(localStorage.getItem(LS_SPECS) || "{}");
  } catch {
    return {};
  }
}

function saveSpecs(specs: Record<string, JobSpec>) {
  const keys = Object.keys(specs).slice(-20);
  const trimmed: Record<string, JobSpec> = {};
  for (const k of keys) trimmed[k] = specs[k];
  try {
    localStorage.setItem(LS_SPECS, JSON.stringify(trimmed));
  } catch {
    /* quota: keep in memory only */
  }
}

export interface AppApi {
  userId: string | null;
  session: Session | null;
  tier: string | null;
  signIn: (email: string | null) => Promise<void>;
  signOut: () => void;
  purchases: Purchase[];
  addPurchase: (p: Purchase) => void;
  setCredits: (n: number) => void;
  credits: number | null;
  apiHealthy: boolean | null;
  isolated: boolean;
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft>>;
  localRuns: Record<string, LocalRun>;
  jobs: Record<string, JobResponse>;
  jobSpecs: Record<string, JobSpec>;
  navigate: (r: Route) => void;
  runWasm: (spec: JobSpec) => void;
  stopLocal: (id: string) => void;
  submitCloud: (spec: JobSpec, fromLocal?: string) => Promise<JobResponse>;
  cancelJob: (id: string) => Promise<void>;
  exportByoc: (target: ByocTarget, src: { spec: JobSpec } | { jobId: string }) => Promise<string>;
  registerJob: (job: JobResponse, spec?: JobSpec) => void;
  refreshJob: (id: string) => Promise<JobResponse | null>;
  refreshCredits: () => Promise<void>;
  forkSpec: (spec: JobSpec) => void;
  /** Replica index defaults to R0; multi-replica runs name files <name>_R<i>. */
  downloadUp: (run: LocalRun, replica?: number) => void;
  downloadVtf: (run: LocalRun, replica?: number) => void;
  /** Extract replica `i`'s trajectory for the viewer (no-op if loaded or loading). */
  loadReplicaTraj: (runId: string, replica: number) => void;
  saveToServer: (run: LocalRun) => Promise<JobResponse>;
}

/** The dynamics flags worker/runner.py passes to native upside, so browser runs match server runs. */
function upsideDynamicsArgs(spec: JobSpec): string[] {
  const x = spec as JobSpec & { time_step?: number; monte_carlo_interval?: number; disable_recentering?: boolean };
  const args = ["--time-step", String(x.time_step ?? 0.009)];
  if (x.disable_recentering || spec.pulling) args.push("--disable-recentering");
  if ((x.monte_carlo_interval ?? 0) > 0) args.push("--monte-carlo-interval", String(x.monte_carlo_interval));
  return args;
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [userId, setUserId] = useState<string | null>(null);
  const [credits, setCredits] = useState<number | null>(null);
  const [apiHealthy, setApiHealthy] = useState<boolean | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [tier, setTier] = useState<string | null>(null);
  const [authState, setAuthState] = useState<"checking" | "anon" | "ready">("checking");
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [draft, setDraft] = useState<Draft>(DEFAULT_DRAFT);
  const [localRuns, setLocalRuns] = useState<Record<string, LocalRun>>({});
  const localRunsRef = useRef(localRuns);
  localRunsRef.current = localRuns;
  const [jobs, setJobs] = useState<Record<string, JobResponse>>({});
  const [jobSpecs, setJobSpecs] = useState<Record<string, JobSpec>>(loadSpecs);
  const workers = useRef<Record<string, Worker>>({});
  const runCounter = useRef(0);
  const stopped = useRef(new Set<string>());
  const isolated = typeof window !== "undefined" ? Boolean(window.crossOriginIsolated) : false;

  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const navigate = useCallback((r: Route) => {
    const h = href(r);
    if (window.location.hash !== h) window.location.hash = h;
    else setRoute(r);
    window.scrollTo({ top: 0 });
  }, []);

  // ---- session bootstrap: resume a stored session, otherwise show #/login ----
  const [sessionError, setSessionError] = useState<{ text: string; retryAfter?: number | null } | null>(null);
  const [bootTick, setBootTick] = useState(0);
  const bootedFor = useRef(-1);
  const adopt = useCallback((u: UserResp, email: string | null) => {
    const s: Session = { userId: u.id, email };
    setUserId(u.id);
    setCredits(u.credit_balance_vcpu_min);
    setTier(u.tier);
    setSession(s);
    saveSession(s);
    setAuthState("ready");
    setSessionError(null);
  }, []);
  useEffect(() => {
    // Run once per attempt (StrictMode re-runs effects in dev; signups are rate limited server-side).
    if (bootedFor.current === bootTick) return;
    bootedFor.current = bootTick;
    (async () => {
      try {
        await request("/health");
      } catch {
        setApiHealthy(false);
        // Offline API: keep a stored session (the app shows "API offline"); otherwise show sign-in.
        const stored = loadSession();
        if (stored) {
          setUserId(stored.userId);
          setSession(stored);
        }
        setAuthState((a) => (a === "checking" ? (stored ? "ready" : "anon") : a));
        return;
      }
      setApiHealthy(true);
      setSessionError(null);
      const stored = loadSession();
      if (!stored) {
        setAuthState("anon");
        return;
      }
      try {
        const u = await getJson<UserResp>(`/v1/users/${encodeURIComponent(stored.userId)}/credits`);
        adopt(u, stored.email);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          // The server no longer knows this user (e.g. a reset test database).
          saveSession(null);
          if (stored.email) forgetAccount(stored.email);
          setAuthState("anon");
        } else if (err instanceof ApiError && err.rateLimited) {
          // Keep the stored session; balance refreshes later.
          setUserId(stored.userId);
          setSession(stored);
          setAuthState("ready");
          setSessionError({ text: "loading your account", retryAfter: err.retryAfter });
        } else {
          setAuthState("anon");
          setSessionError({ text: `Could not load your session: ${errorText(err)}` });
        }
      }
    })();
  }, [bootTick, adopt]);

  /** Sign in with an email (resume or create) or as a guest (email null). Throws ApiError on 409/429. */
  const signIn = useCallback(
    async (email: string | null) => {
      if (email) {
        const known = loadAccounts()[email];
        if (known) {
          try {
            const u = await getJson<UserResp>(`/v1/users/${encodeURIComponent(known)}/credits`);
            adopt(u, email);
            return;
          } catch (err) {
            if (!(err instanceof ApiError && err.status === 404)) throw err;
            forgetAccount(email);
          }
        }
      }
      const u = await getJson<UserResp>("/v1/users", {
        json: {
          email: email ?? `studio_${Math.floor(Math.random() * 1e9)}@dynalab.io`,
          // Tier and starting credits are the server's call (free tier, signup grant).
        },
      });
      if (email) rememberAccount(email, u.id);
      adopt(u, email);
    },
    [adopt]
  );

  const signOut = useCallback(() => {
    Object.values(workers.current).forEach((w) => w.terminate());
    workers.current = {};
    saveSession(null);
    setSession(null);
    setUserId(null);
    setCredits(null);
    setTier(null);
    setJobs({});
    setLocalRuns({});
    setPurchases([]);
    setAuthState("anon");
    window.location.hash = "#/login";
  }, []);

  const addPurchase = useCallback((p: Purchase) => setPurchases((prev) => [p, ...prev]), []);
  useEffect(() => () => Object.values(workers.current).forEach((w) => w.terminate()), []);

  const refreshCredits = useCallback(async () => {
    if (!userId) return;
    try {
      const u = await getJson<{ credit_balance_vcpu_min: number }>(`/v1/users/${userId}/credits`);
      setCredits(u.credit_balance_vcpu_min);
    } catch {
      /* keep last known */
    }
  }, [userId]);

  const patchRun = useCallback((id: string, patch: Partial<LocalRun> | ((r: LocalRun) => Partial<LocalRun>)) => {
    setLocalRuns((prev) => {
      const r = prev[id];
      if (!r) return prev;
      const p = typeof patch === "function" ? patch(r) : patch;
      return { ...prev, [id]: { ...r, ...p } };
    });
  }, []);

  const logEvent = useCallback(
    (id: string, msg: string, warn = false) => {
      const ev: RunEvent = { at: Date.now(), msg, warn };
      patchRun(id, (r) => ({ events: [ev, ...r.events].slice(0, 100) }));
    },
    [patchRun]
  );

  const registerJob = useCallback((job: JobResponse, spec?: JobSpec) => {
    setJobs((prev) => ({ ...prev, [job.id]: { ...prev[job.id], ...job } }));
    if (spec) {
      setJobSpecs((prev) => {
        const next = { ...prev, [job.id]: spec };
        saveSpecs(next);
        return next;
      });
    }
  }, []);

  const refreshJob = useCallback(
    async (id: string) => {
      try {
        const job = await getJson<JobResponse>(`/v1/jobs/${encodeURIComponent(id)}`);
        registerJob(job);
        setLocalRuns((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const r of Object.values(prev)) {
            if (r.cloudJob?.id === id) {
              next[r.id] = { ...r, cloudJob: job };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        return job;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    [registerJob]
  );

  // ---- in-browser WASM run ----
  const runWasm = useCallback(
    (spec: JobSpec) => {
      runCounter.current += 1;
      const id = `wasm-${runCounter.current}`;
      const run: LocalRun = {
        id,
        spec,
        createdAt: Date.now(),
        status: "compiling",
        statusMsg: "Compiling .up input config...",
        perf: "",
        usPerStep: null,
        jobHash: "",
        samples: [],
        traj: null,
        upBytes: null,
        events: [{ at: Date.now(), msg: "Compiling JobSpec to self-contained .up via /v1/tools/compile-up" }],
        cloudJob: null,
        savedJob: null,
      };
      setLocalRuns((prev) => ({ ...prev, [id]: run }));
      navigate({ page: "run", id });

      (async () => {
        try {
          // Every replica runs in the browser: T-REMD replicas in parallel on pthreads, one per thread.
          const temps = spec.temperatures;
          const n = temps.length;
          const seeds = spec.initial_structures?.length ?? 0;
          let upBytesList: Uint8Array[];
          let jobHash: string;
          if (n > 1 && seeds === n) {
            // One starting structure per replica (Boltzmann seeds): each replica gets its own .up.
            ({ upBytesList, jobHash } = await compileUpAll(spec));
          } else {
            // Unseeded (or single-seed) replicas are identical inputs; the temperature is a run argument.
            const c = await compileUp(spec);
            upBytesList = Array.from({ length: n }, (_, i) => (i === 0 ? c.upBytes : c.upBytes.slice()));
            jobHash = c.jobHash;
          }
          if (upBytesList.length !== n) throw new Error(`compile-up returned ${upBytesList.length} replica files for ${n} temperatures`);
          if (stopped.current.has(id)) return;
          const threads = upsideThreadCount(n);
          patchRun(id, {
            jobHash,
            threads,
            status: "running",
            statusMsg:
              n > 1
                ? `Running ${n} replicas in parallel · ${threads} ${threads === 1 ? "thread" : "threads"}`
                : `Running Upside WASM in a Web Worker · ${threads} ${threads === 1 ? "thread" : "threads"}`,
          });
          const mb = upBytesList.reduce((a, u) => a + u.byteLength, 0) / 1024 / 1024;
          logEvent(id, `Compiled ${n} .up ${n === 1 ? "file" : "files"} · ${mb.toFixed(2)} MB${jobHash ? ` · hash ${jobHash.slice(0, 12)}…` : ""}`);

          const worker = new Worker(new URL("./workers/upsideWorker.ts", import.meta.url), { type: "module" });
          workers.current[id] = worker;
          logEvent(
            id,
            n > 1
              ? `Worker started · T-REMD ${n} replicas (T ${temps.join(", ")})${spec.replica_interval > 0 ? ` · swaps every ${spec.replica_interval} τ` : " · no exchange"} · ${threads} threads · seed ${spec.seed}`
              : `Worker started · T ${temps[0]} · ${threads} ${threads === 1 ? "thread" : "threads"} · seed ${spec.seed}`
          );

          const payload: WasmRunPayload = {
            upBytesList,
            temperatures: temps,
            duration: spec.duration,
            frameInterval: spec.frame_interval,
            replicaInterval: n > 1 ? spec.replica_interval : 0,
            seed: spec.seed,
            threads,
            extraArgs: upsideDynamicsArgs(spec),
          };
          const result = await new Promise<WasmRunResult>((resolve, reject) => {
            worker.onmessage = (ev: MessageEvent) => {
              if (ev.data.type === "progress") {
                const smp: ProgressSample = ev.data.sample;
                patchRun(id, (r) => ({ samples: [...r.samples, smp] }));
              } else if (ev.data.type === "done") resolve(ev.data.result);
              else if (ev.data.type === "error") reject(new Error(ev.data.message));
            };
            worker.onerror = (err) => reject(new Error(err.message || "Worker error"));
            worker.postMessage({ type: "run", payload }, upBytesList.map((u) => u.buffer as ArrayBuffer));
          });
          worker.terminate();
          delete workers.current[id];

          if (result.exitCode !== 0) {
            throw new Error(`upside.wasm exited with code ${result.exitCode}: ${result.stderr}`);
          }
          const perf = [
            result.timeUnitsPerHour ? `${fmtRate(result.timeUnitsPerHour)} τ/h` : "",
            result.usPerStep ? `${result.usPerStep.toFixed(1)} µs/step` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          const replicas: LocalReplica[] = result.outputUpBytesList.map((u, i) => ({
            temperature: temps[i],
            upBytes: u,
            frames: result.framesPerReplica[i] ?? 0,
            traj: null,
            trajState: "idle",
          }));
          patchRun(id, {
            upBytes: result.outputUpBytesList[0],
            replicas,
            usPerStep: result.usPerStep,
            timeUnitsPerHour: result.timeUnitsPerHour,
            wallSeconds: result.wallSeconds,
            threads: result.threads,
            swaps: result.swaps,
            perf,
            status: "extracting",
            statusMsg: "Extracting 3D trajectory & VMD .vtf...",
          });
          logEvent(
            id,
            `WASM finished in ${result.wallSeconds.toFixed(1)} s on ${result.threads} ${result.threads === 1 ? "thread" : "threads"}${perf ? ` · ${perf}` : ""}${
              n > 1 ? ` · frames per replica ${result.framesPerReplica.join(", ")}` : ""
            }`
          );
          if (result.swaps.length)
            logEvent(
              id,
              `Swap acceptance ${result.swaps.map((w) => `R${w.pair}↔R${w.pair + 1} ${w.attempted ? Math.round((100 * w.accepted) / w.attempted) : 0} %`).join(" · ")}`
            );

          // R0 now; other replicas are extracted when first viewed (each extraction is a server call).
          const traj = await extractTrajectory(result.outputUpBytesList[0]);
          patchRun(id, (r) => ({
            traj,
            replicas: r.replicas?.map((rep, i) => (i === 0 ? { ...rep, traj } : rep)),
            status: "completed",
            statusMsg:
              n > 1
                ? `WASM complete (${n} replicas, ${traj.n_frames} frames)`
                : `WASM complete (${traj.n_frames} frames, ${traj.n_residues} residues)`,
          }));
          logEvent(id, `Loaded R0 · ${traj.n_frames} frames (${traj.n_residues} residues) · VTF export ${traj.vtf ? "ready" : "unavailable"}`);
        } catch (err) {
          if (stopped.current.has(id)) return;
          workers.current[id]?.terminate();
          delete workers.current[id];
          const msg = errorText(err);
          patchRun(id, { status: "failed", statusMsg: `Error: ${msg}` });
          logEvent(id, `ERROR: ${msg}`, true);
        }
      })();
    },
    [navigate, patchRun, logEvent]
  );

  const stopLocal = useCallback(
    (id: string) => {
      stopped.current.add(id);
      const w = workers.current[id];
      if (w) {
        w.terminate();
        delete workers.current[id];
      }
      patchRun(id, (r) =>
        r.status === "running" || r.status === "compiling" ? { status: "stopped", statusMsg: "Stopped by user" } : {}
      );
      logEvent(id, "Stopped by user · worker terminated", true);
    },
    [patchRun, logEvent]
  );

  const submitCloud = useCallback(
    async (spec: JobSpec, fromLocal?: string) => {
      if (!userId) throw new Error("Control plane unavailable: cannot dispatch to Cloud Batch.");
      const job = await getJson<JobResponse>("/v1/jobs", {
        userId,
        json: { spec, execution_mode: "cloud_batch" },
      });
      registerJob(job, spec);
      if (fromLocal) {
        patchRun(fromLocal, { cloudJob: job });
        logEvent(
          fromLocal,
          job.cache_hit
            ? `Escalated: cloud cache HIT (${job.id}, 0 credits)`
            : `Escalated to Cloud Batch (${job.id}, reserved ${job.reserved_vcpu_min} vCPU·min)`
        );
      }
      void refreshCredits();
      return job;
    },
    [userId, registerJob, patchRun, logEvent, refreshCredits]
  );

  const cancelJob = useCallback(
    async (id: string) => {
      if (!userId) return;
      const job = await getJson<JobResponse>(`/v1/jobs/${encodeURIComponent(id)}/cancel`, {
        userId,
        method: "POST",
      });
      registerJob(job);
      void refreshCredits();
    },
    [userId, registerJob, refreshCredits]
  );

  const exportByoc = useCallback(
    async (target: ByocTarget, src: { spec: JobSpec } | { jobId: string }) => {
      if (!userId) throw new Error("Control plane unavailable: cannot generate BYOC bundle.");
      let jobId: string;
      if ("jobId" in src) jobId = src.jobId;
      else {
        const job = await getJson<JobResponse>("/v1/jobs", { userId, json: { spec: src.spec, execution_mode: "byoc" } });
        registerJob(job, src.spec);
        jobId = job.id;
      }
      const bundle = await getJson<{ script_content: string; script_filename: string; spec_json: string; run_command: string }>(
        `/v1/jobs/${encodeURIComponent(jobId)}/export-byoc?target=${target}`,
        { userId, method: "POST" }
      );
      triggerDownload(new Blob([bundle.script_content], { type: "text/plain" }), bundle.script_filename);
      triggerDownload(new Blob([bundle.spec_json], { type: "application/json" }), "job_spec.json");
      return `Exported BYOC ${target.toUpperCase()} bundle (${bundle.script_filename}) · ${bundle.run_command}`;
    },
    [userId, registerJob]
  );

  const forkSpec = useCallback(
    (spec: JobSpec) => {
      setDraft(draftFromSpec(spec, draft.pdbFilename));
      navigate({ page: "new" });
    },
    [draft.pdbFilename, navigate]
  );

  const replicaFileName = (run: LocalRun, i: number, ext: string) =>
    (run.replicas?.length ?? 1) > 1 ? `${run.spec.name}_R${i}.${ext}` : `${run.spec.name}.${ext}`;
  const downloadUp = useCallback((run: LocalRun, replica = 0) => {
    const bytes = run.replicas?.[replica]?.upBytes ?? (replica === 0 ? run.upBytes : null);
    if (bytes) triggerDownload(new Blob([bytes.slice()], { type: "application/octet-stream" }), replicaFileName(run, replica, "up"));
  }, []);
  const downloadVtf = useCallback((run: LocalRun, replica = 0) => {
    const traj = run.replicas?.[replica]?.traj ?? (replica === 0 ? run.traj : null);
    if (traj?.vtf) triggerDownload(new Blob([traj.vtf], { type: "text/plain" }), replicaFileName(run, replica, "vtf"));
  }, []);

  const loadReplicaTraj = useCallback(
    (runId: string, replica: number) => {
      const run = localRunsRef.current[runId];
      const rep = run?.replicas?.[replica];
      if (!run || !rep || rep.traj || rep.trajState === "loading") return;
      const setRep = (patch: Partial<LocalReplica>) =>
        patchRun(runId, (r) => ({ replicas: r.replicas?.map((x, i) => (i === replica ? { ...x, ...patch } : x)) }));
      setRep({ trajState: "loading" });
      extractTrajectory(rep.upBytes)
        .then((traj) => {
          setRep({ traj, trajState: "idle" });
          logEvent(runId, `Loaded R${replica} · ${traj.n_frames} frames`);
        })
        .catch((err) => {
          setRep({ trajState: "failed" });
          logEvent(runId, `Could not extract R${replica}: ${errorText(err)}`, true);
        });
    },
    [patchRun, logEvent]
  );

  /** Register the browser run as a BYOC job and upload its .up, so the server holds a completed run. */
  const saveToServer = useCallback(
    async (run: LocalRun) => {
      if (!userId) throw new Error("Control plane unavailable: no user session.");
      if (!run.upBytes) throw new Error("This run has no .up output yet.");
      // Register exactly what was simulated: every replica of the spec (older single-replica runs: R0 only).
      const ups = run.replicas?.map((r) => r.upBytes) ?? [run.upBytes];
      const simSpec: JobSpec =
        ups.length === run.spec.temperatures.length
          ? run.spec
          : { ...run.spec, temperatures: [run.spec.temperatures[0]], replica_interval: 0 };
      const job = await getJson<JobResponse>("/v1/jobs", { userId, json: { spec: simSpec, execution_mode: "byoc" } });
      let saved = job;
      if (job.status !== "completed") {
        const bundle = await getJson<{ upload_token: string }>(
          `/v1/jobs/${encodeURIComponent(job.id)}/export-byoc?target=podman`,
          { userId, method: "POST" }
        );
        for (let i = 0; i < ups.length; i++) {
          const fd = new FormData();
          fd.append("file", new Blob([ups[i].slice()], { type: "application/octet-stream" }), `replica_${i}.up`);
          saved = await getJson<JobResponse>(`/v1/jobs/${encodeURIComponent(job.id)}/upload-byoc?replica_index=${i}`, {
            body: fd,
            headers: { "X-Upload-Token": bundle.upload_token },
          });
        }
      }
      registerJob(saved, simSpec);
      patchRun(run.id, { savedJob: saved });
      logEvent(run.id, `Saved to server as ${saved.id} (${saved.status}${saved.cache_hit ? ", cache hit" : ""})`);
      void refreshCredits();
      return saved;
    },
    [userId, registerJob, patchRun, logEvent, refreshCredits]
  );

  const app: AppApi = {
    userId,
    session,
    tier,
    signIn,
    signOut,
    purchases,
    addPurchase,
    setCredits,
    credits,
    apiHealthy,
    isolated,
    draft,
    setDraft,
    localRuns,
    jobs,
    jobSpecs,
    navigate,
    runWasm,
    stopLocal,
    submitCloud,
    cancelJob,
    exportByoc,
    registerJob,
    refreshJob,
    refreshCredits,
    forkSpec,
    downloadUp,
    downloadVtf,
    loadReplicaTraj,
    saveToServer,
  };

  const crumb = useMemo(() => {
    if (route.page === "run") {
      const lr = localRuns[route.id];
      const project = lr?.spec.name ?? jobSpecs[route.id]?.name ?? jobs[route.id]?.name ?? "Run";
      return { project, id: route.id };
    }
    if (route.page === "new") return { project: draft.name || "Untitled", id: "new run" };
    const names = { runs: "Runs", atlas: "Atlas", billing: "Billing", api: "API", login: "Sign in" } as const;
    return { project: names[route.page], id: null };
  }, [route, localRuns, jobSpecs, jobs, draft.name]);

  const showApp = authState === "ready" && route.page !== "login";

  // No session: send the visitor to #/login and come back to where they were going afterwards.
  const returnTo = useRef<Route | null>(null);
  useEffect(() => {
    if (authState === "anon" && route.page !== "login") {
      returnTo.current = route;
      window.location.replace("#/login");
    } else if (authState === "ready" && parseHash(window.location.hash).page === "login") {
      window.location.replace("#/new");
    }
  }, [authState, route]);

  // Preserve the composer's spec builder for views that need the current spec.
  const currentSpec = useMemo(() => buildJobSpec(draft), [draft]);

  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Header app={app} route={route} crumb={crumb} authed={showApp} />
      <main id="main" className={`main ${showApp ? "" : "main-login"}`}>
        {sessionError && (
          <div className="session-error">
            {sessionError.retryAfter !== undefined ? (
              <RateLimitNotice retryAfter={sessionError.retryAfter} what={sessionError.text} testId="session-rate-limit" />
            ) : (
              <div className="notice notice-warn" role="alert">
                {sessionError.text}
              </div>
            )}
            <button type="button" className="btn btn-sm" onClick={() => setBootTick((t) => t + 1)}>
              Retry
            </button>
          </div>
        )}
        {authState === "checking" && (
          <div className="muted" role="status">
            Connecting…
          </div>
        )}
        {authState !== "checking" && !showApp && (
          <LoginView
            app={app}
            apiOffline={apiHealthy === false}
            onDone={() => {
              const to = returnTo.current;
              returnTo.current = null;
              navigate(to && to.page !== "login" ? to : { page: "new" });
            }}
          />
        )}
        {showApp && route.page === "new" && <NewRunView app={app} spec={currentSpec} />}
        {showApp && route.page === "run" && <RunView key={route.id} app={app} id={route.id} />}
        {showApp && route.page === "runs" && <RunsView app={app} />}
        {showApp && route.page === "atlas" && <AtlasView app={app} />}
        {showApp && route.page === "api" && <ApiView app={app} />}
        {showApp && route.page === "billing" && <BillingView key={route.checkout ?? "plain"} app={app} checkout={route.checkout} />}
      </main>
    </div>
  );
}
