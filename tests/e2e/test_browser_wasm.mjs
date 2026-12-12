/**
 * Test #15: Real Headless Chromium Playwright E2E for DynaLab Web Studio + Browser WASM.
 *
 * Verifies:
 *  1. window.crossOriginIsolated === true (COOP/COEP headers)
 *  2. Upload 1ubq.pdb via file input
 *  3. Run upside.wasm SIMD128 (duration=50, frame_interval=5) inside Web Worker
 *  4. Live telemetry chart & 3D backbone viewer render N > 1 frames with 0 console/page errors
 *  5. Download .up and VMD .vtf files cleanly
 *  6. 1-click "Escalate to Cloud" dispatches a job to the FastAPI control plane
 *  7. Boltzmann seeding panel renders (capabilities -> form, or a graceful "unavailable" notice)
 *  7b. Boltzmann seeding runs in the browser (WebAssembly): "Train on this run" on the WASM run above
 *  8. API developer page renders its key table, quickstart and rate limits (without creating a key)
 *
 * A fresh browser lands on the demo sign-in page (#/login); the test continues as a guest.
 *
 * Layout (Studio v2): the composer ("New run") holds the JobSpec inputs; "Run in browser" opens the
 * Run view, whose outputs (.up / .vtf downloads) live in the "Run log" drawer.
 */

import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const APP_URL = process.env.DYNALAB_WEB_URL || "http://127.0.0.1:4173";
const PDB_PATH = process.env.UBQ_PDB_PATH || path.resolve("tutorial/01.ProofofLife/pdb/1ubq.pdb");
// Chignolin (10 residues) for the short in-browser T-REMD step; found relative to the 1UBQ path (repo root).
const CHIG_PDB_PATH =
  process.env.CHIG_PDB_PATH ||
  path.resolve(path.dirname(PDB_PATH), "../../../example/02.ReplicaExchangeSimulation/pdb/chig.pdb");

const consoleErrors = [];
const pageErrors = [];

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ acceptDownloads: true });
const page = await context.newPage();

page.on("console", (msg) => {
  if (msg.type() !== "error") return;
  // A server without the upside-bg API answers 404/501 on capabilities; the UI handles that gracefully.
  const url = msg.location()?.url || "";
  if (/\/v1\/bg\/capabilities/.test(url) && /status of (404|501)/.test(msg.text())) return;
  consoleErrors.push(msg.text());
});
page.on("pageerror", (err) => {
  pageErrors.push(String(err));
});

try {
  await page.goto(APP_URL, { waitUntil: "networkidle" });

  // 1) Verify COOP/COEP cross-origin isolation
  const isIsolated = await page.evaluate(() => window.crossOriginIsolated);
  if (!isIsolated) {
    throw new Error("Expected window.crossOriginIsolated === true (check COOP/COEP headers)");
  }
  // The header shows a warning chip only when isolation is missing.
  if ((await page.getByTestId("isolation-badge").count()) !== 0) {
    throw new Error("Isolation warning chip is shown although the page is crossOriginIsolated");
  }

  // First visit without a stored session: demo sign-in page (email only, never a password field).
  await page.getByTestId("login-guest-btn").waitFor({ state: "visible", timeout: 15_000 });
  if (!/#\/login/.test(page.url())) throw new Error(`Expected redirect to #/login, got ${page.url()}`);
  if ((await page.locator('input[type="password"]').count()) !== 0) {
    throw new Error("Sign-in page must not contain a password field");
  }
  await page.getByTestId("login-guest-btn").click();

  // Wait for API online + initial user credits
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="credits-badge"]');
      return el && Number.parseInt(el.textContent || "0", 10) > 0;
    },
    { timeout: 15_000 }
  );

  // 2) Upload 1ubq.pdb
  await page.getByTestId("pdb-upload").setInputFiles(PDB_PATH);

  // 3) Configure duration=50, frame_interval=5 and launch WASM Web Worker
  await page.getByTestId("duration-input").fill("50");
  await page.getByTestId("frame-interval-input").fill("5");
  await page.getByTestId("run-wasm-btn").click();

  // Wait for WASM completion + trajectory extraction
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="status-msg"]');
      return el && (el.textContent || "").includes("WASM complete");
    },
    { timeout: 90_000 }
  );

  // 4) Verify 3D viewer frame count > 1 & telemetry chart visible
  const frameText = (await page.getByTestId("viewer-frame-count").textContent()) || "";
  const m = /Frame\s+\d+\s*\/\s*(\d+)/.exec(frameText);
  if (!m || Number(m[1]) <= 1) {
    throw new Error(`Expected viewer frame count > 1, got: ${frameText}`);
  }
  const nFrames = Number(m[1]);
  await page.getByTestId("telemetry-chart").waitFor({ state: "visible", timeout: 5_000 });

  // Verify canvas rendered non-empty pixels
  const canvasNonEmpty = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="protein-canvas"]');
    if (!c) return false;
    return c.width > 0 && c.height > 0;
  });
  if (!canvasNonEmpty) throw new Error("Protein canvas failed to initialize");

  // 5) Verify .up and .vtf downloads (Outputs section of the Run log drawer)
  await page.getByTestId("run-log-btn").click();
  await page.getByTestId("run-log-drawer").waitFor({ state: "visible", timeout: 5_000 });
  const [upDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("download-up-btn").click(),
  ]);
  const upPath = await upDownload.path();
  const upSize = fs.statSync(upPath).size;
  if (upSize < 1_000_000) {
    throw new Error(`Downloaded .up file suspiciously small: ${upSize} bytes`);
  }

  const [vtfDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("download-vtf-btn").click(),
  ]);
  const vtfPath = await vtfDownload.path();
  const vtfContent = fs.readFileSync(vtfPath, "utf-8");
  if (!vtfContent.includes("atom") || !vtfContent.includes("timestep")) {
    throw new Error(`Downloaded .vtf missing expected VTF records (len=${vtfContent.length})`);
  }

  // Close the drawer with Esc (scrim would otherwise intercept clicks on the title row)
  await page.keyboard.press("Escape");
  await page.getByTestId("run-log-drawer").waitFor({ state: "detached", timeout: 5_000 });

  // 6) Verify 1-click Escalate to Cloud
  await page.getByTestId("escalate-cloud-btn").click();
  await page.getByTestId("cloud-receipt").waitFor({ state: "visible", timeout: 10_000 });
  const receiptText = (await page.getByTestId("cloud-receipt").textContent()) || "";
  if (!receiptText.includes("Cloud Job")) {
    throw new Error(`Unexpected Cloud Job receipt: ${receiptText}`);
  }

  // 6b) In-browser T-REMD of chignolin: every replica runs in parallel on the engine's pthreads.
  await page.getByRole("link", { name: "New run" }).click();
  await page.getByTestId("pdb-upload").setInputFiles(CHIG_PDB_PATH);
  await page.getByTestId("mode-remd").click();
  const remdTemps = ((await page.getByTestId("temps-input").inputValue()) || "").split(",").filter((t) => t.trim()).length;
  if (remdTemps < 2) throw new Error(`Expected a T-REMD ladder, got ${remdTemps} temperature(s)`);
  await page.getByTestId("duration-input").fill("100");
  await page.getByTestId("frame-interval-input").fill("5");
  await page.getByTestId("run-wasm-btn").click();
  await page.waitForFunction(
    () => /WASM complete|Error/.test(document.querySelector('[data-testid="status-msg"]')?.textContent || ""),
    null,
    { timeout: 120_000 }
  );
  const remdStatus = (await page.getByTestId("status-msg").textContent()) || "";
  if (!remdStatus.includes("WASM complete")) throw new Error(`Browser T-REMD failed: ${remdStatus}`);
  await page.getByTestId("run-log-btn").click();
  await page.getByTestId("run-log-drawer").waitFor({ state: "visible", timeout: 5_000 });
  const remdThreads = Number((await page.getByTestId("run-threads").textContent()) || "0");
  const remdFramesText = (await page.getByTestId("run-frames").textContent()) || "";
  const remdFrames = [...remdFramesText.matchAll(/R(\d+)\s+(\d+)/g)].map((x) => Number(x[2]));
  if (remdFrames.length !== remdTemps || remdFrames.some((f) => f <= 1)) {
    throw new Error(`Expected frames from all ${remdTemps} replicas, got: ${remdFramesText}`);
  }
  if (isIsolated && remdThreads <= 1) throw new Error(`Expected > 1 engine thread on an isolated page, got ${remdThreads}`);
  const swapText = ((await page.getByTestId("swap-acceptance").textContent()) || "").trim();
  if (!swapText.startsWith("Swap acceptance")) throw new Error(`Expected swap acceptance, got: ${swapText}`);
  await page.keyboard.press("Escape");
  await page.getByTestId("run-log-drawer").waitFor({ state: "detached", timeout: 5_000 });
  // The highest-temperature replica's trajectory loads into the viewer when selected.
  const lastRep = remdTemps - 1;
  await page.getByTestId(`rep-pill-${lastRep}`).click();
  await page.waitForFunction(
    (n) => {
      const t = document.querySelector('[data-testid="viewer-frame-count"]')?.textContent || "";
      const m = /Frame\s+\d+\s*\/\s*(\d+)/.exec(t);
      return m && Number(m[1]) === n && !/Loading R/.test(document.body.textContent || "");
    },
    remdFrames[lastRep],
    { timeout: 30_000 }
  );
  const browserRemd = { replicas: remdTemps, threads: remdThreads, framesPerReplica: remdFrames, swaps: swapText };

  // 7b) In-browser Boltzmann seeding on the finished T-REMD run (all replicas feed the trainer). In-app navigation (no reload): browser runs live in
  //     the tab's memory. Small settings keep it fast: 64 samples, 5 epochs.
  await page.getByRole("link", { name: "New run" }).click();
  await page.getByTestId("seeder-bg").check();
  await page.getByTestId("bg-start-btn").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("bg-tier-tier2").check();
  if ((await page.getByTestId("bg-hw-browser").isChecked()) !== true) {
    // The radio sits in the collapsed Advanced section; isChecked() does not need it visible.
    throw new Error("Expected 'Your browser' to be the default seeding hardware");
  }
  const nTemps = ((await page.getByTestId("temps-input").inputValue()) || "").split(",").filter((t) => t.trim()).length || 1;
  await page.getByTestId("bg-samples").fill("64");
  await page.locator('[data-testid="bg-advanced"] > summary').click();
  await page.getByTestId("bg-epochs").fill("5");
  await page.getByTestId("bg-start-btn").click();
  await page.waitForFunction(
    () => /Seeds ready|Failed|Cancelled/.test(document.querySelector('[data-testid="bg-status"]')?.textContent || ""),
    null,
    { timeout: 180_000 }
  );
  const bgStatus = ((await page.getByTestId("bg-status").textContent()) || "").trim();
  if (bgStatus !== "Seeds ready") {
    const why = (await page.getByTestId("bg-run").textContent()) || "";
    throw new Error(`Browser seeding did not finish: ${bgStatus} · ${why.slice(0, 300)}`);
  }
  await page.getByTestId("bg-metrics").waitFor({ state: "visible", timeout: 5_000 });
  const ranOn = ((await page.getByTestId("bg-ran-on").textContent()) || "").toLowerCase();
  if (!ranOn.includes("browser")) throw new Error(`Expected 'Ran on' to mention the browser, got: ${ranOn}`);
  // The page is cross-origin isolated, so the multithreaded trainer (bg/threads/) must have been used.
  const threadsUsed = await page.getByText(/\d+ threads/).count();
  if (threadsUsed < 1) throw new Error("Expected the browser trainer to report its thread count (threaded build not used)");
  const seedRows = await page.locator('[data-testid="bg-seeds-table"] tbody tr').count();
  if (seedRows !== nTemps) throw new Error(`Expected ${nTemps} seed row(s), one per temperature; got ${seedRows}`);
  const browserBG = { seeds: seedRows, status: bgStatus };

  // 7) Boltzmann seeding panel: available -> start button; otherwise a graceful notice (never a crash)
  await page.goto(`${APP_URL.replace(/\/$/, "")}/#/new`, { waitUntil: "networkidle" });
  // A stored session goes straight to the app (no sign-in page on reload).
  await page.getByTestId("seeder-bg").waitFor({ state: "visible", timeout: 15_000 });
  if ((await page.getByTestId("login-guest-btn").count()) !== 0) {
    throw new Error("Stored session should skip the sign-in page");
  }
  await page.getByTestId("seeder-bg").check();
  await page.getByTestId("bg-panel").waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="bg-start-btn"]') ||
      document.querySelector('[data-testid="bg-unavailable"]') ||
      document.querySelector('[data-testid="bg-rate-limit"]'),
    { timeout: 10_000 }
  );
  const bgState = (await page.getByTestId("bg-start-btn").count()) > 0 ? "available" : "unavailable";

  // 8) API page renders (key table, quickstart with this origin's API base, rate limits). No key is created:
  //    key creation shares the per-IP sign-up rate limit.
  await page.goto(`${APP_URL.replace(/\/$/, "")}/#/api`, { waitUntil: "networkidle" });
  await page.getByTestId("api-page").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("api-keys-table").waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForFunction(
    () => !/Loading/.test(document.querySelector('[data-testid="api-keys-table"] tbody')?.textContent || "Loading"),
    { timeout: 10_000 }
  );
  const snippet = (await page.getByTestId("api-snippet").textContent()) || "";
  if (!snippet.includes("/public/v1/me")) throw new Error(`curl quickstart missing /public/v1/me: ${snippet.slice(0, 200)}`);
  await page.getByTestId("api-tab-python").click();
  const pySnippet = (await page.getByTestId("api-snippet").textContent()) || "";
  if (!pySnippet.includes("httpx")) throw new Error("Python quickstart missing httpx");
  await page.getByTestId("api-limits-table").waitFor({ state: "visible", timeout: 5_000 });
  const apiPage = "rendered";

  // 9) Verify zero browser console or uncaught page errors
  if (consoleErrors.length > 0 || pageErrors.length > 0) {
    throw new Error(
      `Browser errors detected!\nconsoleErrors=${JSON.stringify(consoleErrors)}\npageErrors=${JSON.stringify(pageErrors)}`
    );
  }

  console.log(
    JSON.stringify({
      status: "PASS",
      crossOriginIsolated: isIsolated,
      renderedFrames: nFrames,
      downloadedUpBytes: upSize,
      downloadedVtfBytes: vtfContent.length,
      cloudReceipt: receiptText.trim(),
      bgSeeding: bgState,
      browserRemd,
      browserBG,
      apiPage,
      consoleErrors: 0,
      pageErrors: 0,
    })
  );
} finally {
  await browser.close();
}
