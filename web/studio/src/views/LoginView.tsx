import React, { useState } from "react";
import type { AppApi } from "../App";
import { Icon, RateLimitNotice } from "../components/ui";
import { ApiError, errorText } from "../lib/api";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Demo sign-in. Deliberately email-only: this is a public test site, and a password field would
 * invite people to type real passwords into it.
 */
export const LoginView: React.FC<{ app: AppApi; apiOffline: boolean; onDone: () => void }> = ({ app, apiOffline, onDone }) => {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState<"" | "email" | "guest">("");
  const [error, setError] = useState<React.ReactNode>(null);
  const [retryAfter, setRetryAfter] = useState<number | null | undefined>(undefined);

  const go = async (mode: "email" | "guest") => {
    setError(null);
    setRetryAfter(undefined);
    const addr = email.trim().toLowerCase();
    if (mode === "email" && !EMAIL_RE.test(addr)) {
      setError("Enter an email address like name@lab.org.");
      return;
    }
    setBusy(mode);
    try {
      await app.signIn(mode === "email" ? addr : null);
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.rateLimited) setRetryAfter(err.retryAfter);
      else if (err instanceof ApiError && err.status === 409)
        setError(
          <>
            An account for <span className="m">{addr}</span> already exists, but it was created in a different browser.
            This demo has no passwords and no account recovery, so it can’t sign you in to that account here. Use a
            different email, or continue without an account.
          </>
        );
      else setError(`Sign-in failed: ${errorText(err)}`);
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="login-wrap">
      <section className="card login-card" aria-labelledby="login-title">
        <div className="login-brand" aria-hidden="true">
          <Icon.Logo />
        </div>
        <h1 id="login-title">Sign in to DynaLab</h1>
        <p className="notice login-note" data-testid="login-demo-note">
          <strong>Demo sign-in — no password on this test server.</strong> Your account is remembered in this browser
          only. Don’t use this site for anything sensitive.
        </p>
        {apiOffline && (
          <div className="notice notice-warn" role="alert">
            The DynaLab API is not reachable right now. Try again in a moment.
          </div>
        )}
        <form
          className="login-form"
          onSubmit={(e) => {
            e.preventDefault();
            void go("email");
          }}
        >
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              name="email"
              autoComplete="email"
              inputMode="email"
              required
              placeholder="name@lab.org"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              data-testid="login-email"
            />
          </label>
          <button type="submit" className="btn btn-primary btn-block" disabled={busy !== ""} data-testid="login-email-btn">
            {busy === "email" ? "Signing in…" : "Continue with email"}
          </button>
        </form>
        <div className="login-or" aria-hidden="true">
          <span>or</span>
        </div>
        <button
          type="button"
          className="btn btn-quiet btn-block"
          disabled={busy !== ""}
          onClick={() => void go("guest")}
          data-testid="login-guest-btn"
        >
          {busy === "guest" ? "Creating guest session…" : "Try without an account"}
        </button>
        <p className="muted small flush">
          Guests get an anonymous account with free starter credits. Signing out forgets it in this browser.
        </p>
        {retryAfter !== undefined && <RateLimitNotice retryAfter={retryAfter} what="new sign-ups" testId="login-rate-limit" />}
        {error && (
          <div className="notice notice-warn" role="alert" data-testid="login-error">
            {error}
          </div>
        )}
      </section>
    </div>
  );
};
