import React, { useCallback, useEffect, useRef, useState } from "react";
import type { AppApi } from "../App";
import { RateLimitNotice, Row } from "../components/ui";
import { ApiError, errorText, getJson } from "../lib/api";
import { fmt } from "../lib/spec";
import type { BillingConfig, CreditPack, UserLedgerRow } from "../lib/types";

type Checkout = { checkoutId: string; pack: CreditPack; email: string | null };
type Banner = { tone: "ok" | "warn" | "info"; text: React.ReactNode; testId?: string };

const SS_PRE_BALANCE = "dynalab.preCheckoutBalance";
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const BillingView: React.FC<{ app: AppApi; checkout?: "success" | "cancel" }> = ({ app, checkout }) => {
  const { userId } = app;
  const [config, setConfig] = useState<BillingConfig | null>(null);
  const [configNote, setConfigNote] = useState("");
  const [ledger, setLedger] = useState<UserLedgerRow[] | null>(null);
  const [ledgerMissing, setLedgerMissing] = useState(false);
  const [open, setOpen] = useState<Checkout | null>(null);
  const [busy, setBusy] = useState<"" | string>("");
  const [banner, setBanner] = useState<Banner | null>(null);
  const [retryAfter, setRetryAfter] = useState<number | null | undefined>(undefined);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const loadLedger = useCallback(async () => {
    if (!userId) return;
    try {
      const rows = await getJson<UserLedgerRow[]>(`/v1/users/${encodeURIComponent(userId)}/ledger?limit=50`, { userId });
      setLedger(Array.isArray(rows) ? rows : []);
    } catch (err) {
      if (err instanceof ApiError && err.notDeployed) setLedgerMissing(true);
      setLedger([]);
    }
  }, [userId]);

  useEffect(() => {
    void app.refreshCredits();
    getJson<BillingConfig>("/v1/billing/config")
      .then((c) => setConfig(c))
      .catch((err) => {
        setConfig({ mode: "disabled", packs: [] });
        setConfigNote(err instanceof ApiError && err.notDeployed ? "This server has no billing endpoints." : errorText(err));
      });
    void loadLedger();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Return from Stripe Checkout: success_url / cancel_url point at #/billing?checkout=…
  useEffect(() => {
    if (!checkout || !userId) return;
    if (checkout === "cancel") {
      try {
        sessionStorage.removeItem(SS_PRE_BALANCE);
      } catch {
        /* ignore */
      }
      setBanner({ tone: "info", text: "Checkout cancelled. No payment was taken.", testId: "checkout-cancelled" });
      return;
    }
    setBanner({ tone: "info", text: "Payment submitted. Waiting for Stripe to confirm and credit your account…" });
    let cancelled = false;
    const start = Date.now();
    // Balance before leaving for Stripe (the webhook may land before this page loads again).
    let initial: number | null = null;
    try {
      const pre = sessionStorage.getItem(SS_PRE_BALANCE);
      sessionStorage.removeItem(SS_PRE_BALANCE);
      if (pre != null && Number.isFinite(Number(pre))) initial = Number(pre);
    } catch {
      /* ignore */
    }
    const tick = async () => {
      try {
        const u = await getJson<{ credit_balance_vcpu_min: number }>(`/v1/users/${encodeURIComponent(userId)}/credits`);
        if (cancelled) return;
        if (initial == null) initial = u.credit_balance_vcpu_min;
        else if (u.credit_balance_vcpu_min !== initial) {
          app.setCredits(u.credit_balance_vcpu_min);
          setBanner({
            tone: "ok",
            text: `Credits added: +${(u.credit_balance_vcpu_min - initial).toLocaleString("en-US")} vCPU·min.`,
            testId: "checkout-success",
          });
          void loadLedger();
          return;
        }
      } catch {
        /* keep polling */
      }
      if (Date.now() - start > 30_000) {
        if (!cancelled)
          setBanner({
            tone: "warn",
            text: "Stripe hasn’t confirmed the payment yet. Credits appear here once its webhook arrives; check back in a minute.",
          });
        return;
      }
      if (!cancelled) window.setTimeout(tick, 2000);
    };
    void tick();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkout, userId]);

  useEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  const reportErr = (what: string, err: unknown) => {
    if (err instanceof ApiError && err.rateLimited) setRetryAfter(err.retryAfter);
    else setBanner({ tone: "warn", text: `${what}: ${err instanceof ApiError ? err.detail : errorText(err)}` });
  };

  const buy = async (pack: CreditPack) => {
    if (!userId) return;
    setBanner(null);
    setRetryAfter(undefined);
    setBusy(pack.id);
    try {
      const res = await getJson<{ mode: string; url?: string; checkout_id?: string; pack?: CreditPack; email?: string }>(
        "/v1/billing/checkout",
        { userId, json: { pack_id: pack.id } }
      );
      if (res.mode === "stripe_test" && res.url) {
        try {
          if (app.credits != null) sessionStorage.setItem(SS_PRE_BALANCE, String(app.credits));
        } catch {
          /* ignore */
        }
        window.location.assign(res.url);
        return;
      }
      if (res.mode === "demo" && res.checkout_id) {
        // Guests have a generated placeholder address server-side; don't present it as theirs.
        setOpen({ checkoutId: res.checkout_id, pack: res.pack ?? pack, email: app.session?.email ? res.email ?? app.session.email : null });
      } else {
        setBanner({ tone: "warn", text: "The server did not return a usable checkout." });
      }
    } catch (err) {
      reportErr("Checkout failed", err);
    } finally {
      setBusy("");
    }
  };

  const completeDemo = async () => {
    if (!open || !userId) return;
    setBusy("pay");
    try {
      const r = await getJson<{ credited_vcpu_min: number; balance_vcpu_min: number | null }>("/v1/billing/demo/complete", {
        userId,
        json: { checkout_id: open.checkoutId },
      });
      if (r.balance_vcpu_min != null) app.setCredits(r.balance_vcpu_min);
      app.addPurchase({
        at: Date.now(),
        label: open.pack.label,
        credits: r.credited_vcpu_min,
        priceUsd: open.pack.price_usd,
        balanceAfter: r.balance_vcpu_min,
      });
      setBanner({
        tone: "ok",
        text: `Test payment complete: +${r.credited_vcpu_min.toLocaleString("en-US")} vCPU·min (${open.pack.label}).`,
        testId: "checkout-success",
      });
      setOpen(null);
      void loadLedger();
    } catch (err) {
      reportErr("Test payment failed", err);
    } finally {
      setBusy("");
    }
  };

  const mode = config?.mode ?? null;
  const disabled = mode === "disabled";

  return (
    <>
      <div className="title-row">
        <h1>Billing</h1>
        {mode && mode !== "disabled" && (
          <span className="pill pill-accent" data-testid="billing-mode">
            <span className="pill-dot" />
            {mode === "stripe_test" ? "Stripe test mode" : "Demo mode"}
          </span>
        )}
        <span className="m sub">credits are vCPU-minutes · 1 replica ≈ 1 vCPU</span>
      </div>

      {banner && (
        <div className={`notice ${banner.tone === "warn" ? "notice-warn" : banner.tone === "ok" ? "notice-ok" : ""}`} role="status" data-testid={banner.testId}>
          {banner.text}
        </div>
      )}
      {retryAfter !== undefined && <RateLimitNotice retryAfter={retryAfter} what="checkouts" />}

      <div className="billing-grid">
        <section className="card sec" aria-label="Balance">
          <span className="lbl">Balance</span>
          <div className="m hero" data-testid="billing-balance">
            {app.credits != null ? app.credits.toLocaleString("en-US") : "—"}
            <span className="hero-unit">vCPU·min</span>
          </div>
          <dl className="dl">
            <Row k="Account" v={app.session?.email ?? "Guest"} />
            <Row k="User" v={app.userId ?? "—"} mono />
            {app.tier && <Row k="Plan" v={app.tier} mono />}
          </dl>
          <ul className="bullets small ink2">
            <li>Cloud runs hold credits for the worst case; unused minutes return when the run ends.</li>
            <li>Cache hits and in-browser runs cost 0.</li>
          </ul>
        </section>

        <section className="card" aria-labelledby="packs-title">
          <div className="sec">
            <div className="sec-head">
              <h2 id="packs-title" className="lbl">
                Buy credits
              </h2>
              {mode === "demo" && config?.demo_max_purchases != null && (
                <span className="m muted small">max {config.demo_max_purchases} test purchases per account</span>
              )}
            </div>
            {disabled && (
              <div className="notice" data-testid="billing-disabled">
                Purchases are not enabled on this server{configNote ? ` (${configNote})` : ""}.
              </div>
            )}
            <div className="packs">
              {(config?.packs ?? []).map((p) => (
                <div key={p.id} className="pack" data-testid={`pack-${p.id}`}>
                  <div className="strong">{p.label}</div>
                  <div className="m pack-credits">{p.credits_vcpu_min.toLocaleString("en-US")}</div>
                  <div className="muted small">vCPU·min</div>
                  <div className="m pack-price">{usd(p.price_usd)}</div>
                  <div className="m muted small">{usd((p.price_usd / p.credits_vcpu_min) * 100)} per 100 vCPU·min</div>
                  <button
                    type="button"
                    className="btn btn-primary btn-block"
                    disabled={disabled || busy !== "" || !userId || open !== null}
                    onClick={() => void buy(p)}
                    data-testid={`buy-${p.id}`}
                  >
                    {busy === p.id ? "Opening checkout…" : `Buy ${p.label}`}
                  </button>
                </div>
              ))}
              {config === null && <span className="muted">Loading packs…</span>}
            </div>
            {mode === "stripe_test" && (
              <p className="muted small flush">You’ll be sent to Stripe Checkout (test mode). Use a Stripe test card there; no real charge is made.</p>
            )}
          </div>

          {open && (
            <div
              className="sec checkout"
              ref={panelRef}
              tabIndex={-1}
              role="region"
              aria-label="Test checkout"
              data-testid="demo-checkout"
            >
              <div className="sec-head">
                <span className="lbl">Test checkout</span>
                <span className="m muted small">{open.checkoutId}</span>
              </div>
              <div className="notice" data-testid="demo-checkout-notice">
                <strong>Test mode — no payment is taken.</strong> In production this step opens Stripe Checkout.
              </div>
              <dl className="dl">
                <Row k="Pack" v={`${open.pack.label} · ${open.pack.credits_vcpu_min.toLocaleString("en-US")} vCPU·min`} />
                <Row k="Price" v={usd(open.pack.price_usd)} mono />
                <Row k="Account" v={open.email ?? "Guest account"} />
              </dl>
              <div className="btn-row">
                <button type="button" className="btn btn-primary" disabled={busy === "pay"} onClick={() => void completeDemo()} data-testid="demo-pay-btn">
                  {busy === "pay" ? "Completing…" : "Complete test payment"}
                </button>
                <button type="button" className="btn btn-quiet" disabled={busy === "pay"} onClick={() => setOpen(null)} data-testid="demo-cancel-btn">
                  Cancel
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="card" aria-labelledby="ledger-title">
        <div className="sec">
          <h2 id="ledger-title" className="lbl">
            {ledgerMissing ? "Purchases this session" : "Ledger"}
          </h2>
        </div>
        <div className="table-box">
          {ledgerMissing ? (
            <table className="t">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Pack</th>
                  <th scope="col" className="r">
                    vCPU·min
                  </th>
                  <th scope="col" className="r">
                    Price
                  </th>
                </tr>
              </thead>
              <tbody>
                {app.purchases.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      No purchases yet.
                    </td>
                  </tr>
                )}
                {app.purchases.map((p, i) => (
                  <tr key={i}>
                    <td className="m muted">{fmt.time(p.at)}</td>
                    <td>{p.label}</td>
                    <td className="m r">+{p.credits.toLocaleString("en-US")}</td>
                    <td className="m r">{usd(p.priceUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="t" data-testid="user-ledger-table">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Entry</th>
                  <th scope="col">Run</th>
                  <th scope="col" className="r">
                    vCPU·min
                  </th>
                  <th scope="col" className="r">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody>
                {ledger === null && (
                  <tr>
                    <td colSpan={5} className="muted">
                      Loading…
                    </td>
                  </tr>
                )}
                {ledger?.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      No entries yet.
                    </td>
                  </tr>
                )}
                {(ledger ?? []).map((r, i) => (
                  <tr key={i}>
                    <td className="m muted nowrap">{fmt.iso(r.created_at)}</td>
                    <td>
                      {entryLabel(r.entry_type)}
                      {r.note ? <span className="muted"> · {r.note}</span> : null}
                    </td>
                    <td className="m small">{r.job_id ? <a href={`#/run/${encodeURIComponent(r.job_id)}`}>{r.job_id}</a> : "—"}</td>
                    <td className={`m r ${r.delta_vcpu_min > 0 ? "pos" : ""}`}>
                      {r.delta_vcpu_min > 0 ? "+" : ""}
                      {fmt.int(r.delta_vcpu_min)}
                    </td>
                    <td className="m r">{fmt.int(r.balance_after)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </>
  );
};

function entryLabel(t: string): string {
  const map: Record<string, string> = {
    grant: "Grant",
    stripe_topup: "Credit purchase",
    reserve: "Hold",
    settle: "Settled",
    refund: "Refund",
  };
  return map[t] ?? t.replace(/_/g, " ");
}
