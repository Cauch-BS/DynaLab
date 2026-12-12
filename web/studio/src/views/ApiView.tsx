import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppApi } from "../App";
import { CopyButton, RateLimitNotice } from "../components/ui";
import { ApiError, CLOUD_WORKERS_ENABLED, absoluteApiBase, errorText, getJson, request } from "../lib/api";
import { fmt } from "../lib/spec";
import type { ApiKeyRow } from "../lib/types";

const SCOPES: { id: string; hint: string }[] = [
  { id: "jobs:read", hint: "who-am-I, estimates, read jobs, ledgers and seeding runs" },
  { id: "jobs:write", hint: "submit and cancel jobs, launch T-REMD from seeds" },
  { id: "bg:write", hint: "start Boltzmann-generator seeding runs" },
];
const MAX_KEYS = 10;

// From docs/API.md ("Rate limits"). Every request must fit both the per-IP and the per-tier budget.
const LIMITS: [string, string, string, string, string, string][] = [
  ["read", "GET requests", "120/min · 5000/day", "60/min", "300/min", "600/min"],
  ["write", "cancel, key revoke", "30/min · 500/day", "20/min", "60/min", "120/min"],
  ["compute", "submit, estimate, BYOC, launch", "10/min · 200/day", "5/min · 50/day", "30/min · 1000/day", "60/min · 5000/day"],
  ["bg", "start seeding run", "3/hour · 10/day", "2/hour · 5/day", "10/hour · 50/day", "30/hour · 200/day"],
  ["signup", "create user, create API key", "5/hour · 20/day", "3/hour", "10/hour", "20/hour"],
];

const UBQ =
  "MQIFVKTLTGKTITLEVEPSDTIENVKAKIQDKEGIPPDQQRLIFAGKQLEDGRTLSDYNIQKESTLHLVLRLRGG";

function snippets(base: string) {
  const curl = `export DYNALAB_API_URL="${base}"
export DYNALAB_API_KEY="dlk_..."   # the key you created above

# Who am I? (any scope)
curl -s "$DYNALAB_API_URL/public/v1/me" \\
  -H "Authorization: Bearer $DYNALAB_API_KEY"

# Estimate the credit hold for a job (jobs:read, no side effects)
curl -s -X POST "$DYNALAB_API_URL/public/v1/estimate" \\
  -H "Authorization: Bearer $DYNALAB_API_KEY" \\
  -H "content-type: application/json" \\
  -d '{"spec": {"name": "ubq_api", "fasta": "${UBQ}",
       "duration": 1000, "frame_interval": 10, "temperatures": [0.85]},
       "execution_mode": "cloud_batch"}'`;

  const python = `# pip install httpx
import os, time
import httpx

API = os.environ.get("DYNALAB_API_URL", "${base}")
client = httpx.Client(
    base_url=f"{API}/public/v1",
    headers={"Authorization": f"Bearer {os.environ['DYNALAB_API_KEY']}"},
    timeout=60,
)

def call(method, path, **kw):
    r = client.request(method, path, **kw)
    if r.status_code == 429:
        raise SystemExit(f"rate limited: retry in {r.headers.get('Retry-After')} s")
    r.raise_for_status()
    return r.json()

spec = {"name": "ubq_api", "fasta": "${UBQ}",
        "duration": 1000, "frame_interval": 10, "temperatures": [0.85]}

est = call("POST", "/estimate", json={"spec": spec, "execution_mode": "cloud_batch"})
print("holds", est["reserved_vcpu_min"], "vCPU-min; affordable:", est["affordable"])

job = call("POST", "/jobs", json={"spec": spec, "execution_mode": "cloud_batch"})
print("submitted", job["id"])
for _ in range(60):  # poll for up to 10 minutes
    job = call("GET", f"/jobs/{job['id']}")
    print(job["status"], job["elapsed_sim_time"], "/", job["target_duration"])
    if job["status"] not in ("queued", "running"):
        break
    time.sleep(10)`;

  const mcp = JSON.stringify(
    {
      mcpServers: {
        dynalab: {
          command: "uv",
          args: ["run", "--no-project", "--with", "mcp>=2.3", "--with", "httpx", "--directory", "/path/to/DynaLab", "python", "-m", "dynalab_mcp"],
          env: { DYNALAB_API_URL: base, DYNALAB_API_KEY: "dlk_..." },
        },
      },
    },
    null,
    2
  );
  return { curl, python, mcp };
}

type Tab = "curl" | "python" | "mcp";
const TABS: { id: Tab; label: string }[] = [
  { id: "curl", label: "curl" },
  { id: "python", label: "Python" },
  { id: "mcp", label: "MCP" },
];

export const ApiView: React.FC<{ app: AppApi }> = ({ app }) => {
  const { userId } = app;
  const base = useMemo(() => absoluteApiBase(), []);
  const code = useMemo(() => snippets(base), [base]);
  const [keys, setKeys] = useState<ApiKeyRow[] | null>(null);
  const [listErr, setListErr] = useState("");
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(SCOPES.map((s) => s.id));
  const [busy, setBusy] = useState<"" | "create" | string>("");
  const [created, setCreated] = useState<ApiKeyRow | null>(null);
  const [error, setError] = useState("");
  const [retryAfter, setRetryAfter] = useState<number | null | undefined>(undefined);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("curl");
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ curl: null, python: null, mcp: null });

  const load = useCallback(async () => {
    if (!userId) return;
    try {
      const rows = await getJson<ApiKeyRow[]>(`/v1/users/${encodeURIComponent(userId)}/api-keys`, { userId });
      setKeys(Array.isArray(rows) ? rows : []);
      setListErr("");
    } catch (err) {
      setKeys([]);
      setListErr(err instanceof ApiError && err.notDeployed ? "This server does not support API keys yet." : errorText(err));
    }
  }, [userId]);
  useEffect(() => {
    void load();
  }, [load]);

  const isRevoked = (k: ApiKeyRow) => Boolean(k.revoked || k.revoked_at);
  const active = (keys ?? []).filter((k) => !isRevoked(k)).length;

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userId) return;
    setError("");
    setRetryAfter(undefined);
    if (!scopes.length) return setError("Pick at least one scope.");
    setBusy("create");
    try {
      const k = await getJson<ApiKeyRow>(`/v1/users/${encodeURIComponent(userId)}/api-keys`, {
        userId,
        json: { name: name.trim() || "Untitled key", scopes },
      });
      setCreated(k);
      setName("");
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.rateLimited) setRetryAfter(err.retryAfter);
      else if (err instanceof ApiError && err.status === 409) setError(`${err.detail}. Revoke a key you no longer use first.`);
      else setError(`Could not create the key: ${errorText(err)}`);
    } finally {
      setBusy("");
    }
  };

  const revoke = async (id: string) => {
    if (!userId) return;
    setBusy(id);
    setError("");
    try {
      await request(`/v1/users/${encodeURIComponent(userId)}/api-keys/${encodeURIComponent(id)}`, { userId, method: "DELETE" });
      setConfirming(null);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.rateLimited) setRetryAfter(err.retryAfter);
      else setError(`Could not revoke: ${errorText(err)}`);
    } finally {
      setBusy("");
    }
  };

  const onTabKey = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = TABS[(i + d + TABS.length) % TABS.length].id;
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="api-page" data-testid="api-page">
      <div className="title-row">
        <h1>API</h1>
        <span className="m sub">{base}</span>
        <div className="title-actions">
          <a className="btn btn-quiet" href={`${base}/docs`} target="_blank" rel="noreferrer" data-testid="api-docs-link">
            OpenAPI reference
          </a>
        </div>
      </div>

      <div className="api-grid">
        <section className="card" aria-labelledby="keys-title">
          <div className="sec">
            <div className="sec-head">
              <h2 id="keys-title" className="lbl">
                API keys
              </h2>
              <span className="m muted small">
                {active} of {MAX_KEYS} active
              </span>
            </div>
            <p className="muted small flush">
              Keys authenticate <span className="m">/public/v1</span> with <span className="m">Authorization: Bearer dlk_…</span>.
              They act as {app.session?.email ?? "this guest account"} and spend its credits.
            </p>

            {created?.api_key ? (
              <div className="new-key" role="status" data-testid="api-new-key">
                <div className="strong">Key “{created.name}” created</div>
                <div className="key-row">
                  <code className="m key key-secret">{created.api_key}</code>
                  <CopyButton text={created.api_key} label="Copy API key" />
                </div>
                <div className="notice notice-warn small">
                  Copy it now. This is the only time the full key is shown; the server keeps only a hash. If you lose it,
                  revoke it and create a new one.
                </div>
                <div>
                  <button type="button" className="btn btn-sm" onClick={() => setCreated(null)}>
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form className="key-form" onSubmit={create}>
                <label className="field">
                  <span>Name</span>
                  <input
                    value={name}
                    maxLength={64}
                    placeholder="laptop, CI, notebook…"
                    onChange={(e) => setName(e.target.value)}
                    data-testid="api-key-name"
                  />
                </label>
                <fieldset className="radio-set">
                  <legend className="ink2">Scopes</legend>
                  {SCOPES.map((s) => (
                    <label key={s.id} className="check">
                      <input
                        type="checkbox"
                        checked={scopes.includes(s.id)}
                        onChange={(e) => setScopes((prev) => (e.target.checked ? [...prev, s.id] : prev.filter((x) => x !== s.id)))}
                      />
                      <span>
                        <span className="m">{s.id}</span>
                        <span className="muted small block">{s.hint}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
                <div>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={busy === "create" || active >= MAX_KEYS || !userId}
                    data-testid="api-create-btn"
                  >
                    {busy === "create" ? "Creating…" : "Create key"}
                  </button>
                </div>
                <p className="muted small flush">Key creation shares the sign-up rate limit: 5 per hour per network.</p>
              </form>
            )}
            {retryAfter !== undefined && <RateLimitNotice retryAfter={retryAfter} what="key changes" testId="api-rate-limit" />}
            {error && (
              <div className="notice notice-warn" role="alert">
                {error}
              </div>
            )}
          </div>

          <div className="sec sec-table">
            <div className="table-box">
              <table className="t" data-testid="api-keys-table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Prefix</th>
                    <th scope="col">Scopes</th>
                    <th scope="col">Created</th>
                    <th scope="col">Last used</th>
                    <th scope="col" className="r">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {keys === null && (
                    <tr>
                      <td colSpan={6} className="muted">
                        Loading…
                      </td>
                    </tr>
                  )}
                  {keys !== null && keys.length === 0 && (
                    <tr>
                      <td colSpan={6} className="muted" data-testid="api-keys-empty">
                        {listErr || "No keys yet."}
                      </td>
                    </tr>
                  )}
                  {(keys ?? []).map((k) => {
                    const revoked = isRevoked(k);
                    return (
                      <tr key={k.id} className={revoked ? "row-muted" : ""}>
                        <th scope="row">{k.name}</th>
                        <td className="m">{k.prefix}…</td>
                        <td className="m small">{k.scopes.join(" ")}</td>
                        <td className="m">{k.created_at ? fmtDate(k.created_at) : "—"}</td>
                        <td className="m">{k.last_used_at ? fmtDate(k.last_used_at) : "never"}</td>
                        <td className="r nowrap">
                          {revoked ? (
                            <span className="muted">revoked</span>
                          ) : confirming === k.id ? (
                            <span className="confirm">
                              <button type="button" className="btn btn-sm btn-stop" disabled={busy === k.id} onClick={() => void revoke(k.id)}>
                                {busy === k.id ? "Revoking…" : "Confirm revoke"}
                              </button>
                              <button type="button" className="btn btn-sm" onClick={() => setConfirming(null)}>
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm btn-stop"
                              aria-label={`Revoke key ${k.name}`}
                              onClick={() => setConfirming(k.id)}
                            >
                              Revoke
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <div className="api-side">
          <section className="card" aria-labelledby="qs-title">
            <div className="sec">
              <h2 id="qs-title" className="lbl">
                Quickstart
              </h2>
              <div role="tablist" aria-label="Quickstart language" className="tabs" onKeyDown={onTabKey}>
                {TABS.map((t) => (
                  <button
                    key={t.id}
                    ref={(el) => (tabRefs.current[t.id] = el)}
                    type="button"
                    role="tab"
                    id={`tab-${t.id}`}
                    aria-selected={tab === t.id}
                    aria-controls={`panel-${t.id}`}
                    tabIndex={tab === t.id ? 0 : -1}
                    onClick={() => setTab(t.id)}
                    data-testid={`api-tab-${t.id}`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="code-wrap">
                <pre className="m code" tabIndex={0} data-testid="api-snippet">
                  {code[tab]}
                </pre>
                <div className="code-copy">
                  <CopyButton text={code[tab]} label={`Copy ${tab} snippet`} />
                </div>
              </div>
              <p className="muted small flush">
                {tab === "curl" && "GET /me works with any scope; /estimate needs jobs:read and spends nothing."}
                {tab === "python" &&
                  (CLOUD_WORKERS_ENABLED
                    ? "Submitting with cloud_batch holds credits until the job settles."
                    : "Cloud workers are not enabled on this test server, so submitted jobs stay queued. Cancel them to release the hold.")}
                {tab === "mcp" &&
                  "dynalab_mcp ships in the DynaLab repository; point --directory at your checkout. Credit-spending tools require a max_vcpu_min budget."}
              </p>
            </div>
          </section>

          <section className="card" aria-labelledby="rl-title">
            <div className="sec">
              <h2 id="rl-title" className="lbl">
                Rate limits
              </h2>
              <p className="muted small flush">
                Every request must fit both the per-IP budget and the key owner’s tier. Limited responses are{" "}
                <span className="m">429</span> with <span className="m">Retry-After</span>.
              </p>
            </div>
            <div className="table-box">
              <table className="t t-limits" data-testid="api-limits-table">
                <thead>
                  <tr>
                    <th scope="col">Class</th>
                    <th scope="col">Per IP</th>
                    <th scope="col">free</th>
                    <th scope="col">pro</th>
                    <th scope="col">lab</th>
                  </tr>
                </thead>
                <tbody>
                  {LIMITS.map(([cls, what, ip, free, pro, lab]) => (
                    <tr key={cls}>
                      <th scope="row">
                        <span className="m">{cls}</span>
                        <span className="muted small block">{what}</span>
                      </th>
                      <td className="m small">{ip}</td>
                      <td className="m small">{free}</td>
                      <td className="m small">{pro}</td>
                      <td className="m small">{lab}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};

function fmtDate(iso: string): string {
  const t = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`);
  if (!Number.isFinite(t)) return iso;
  const d = new Date(t);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? fmt.time(t)
    : d.toLocaleDateString("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });
}
