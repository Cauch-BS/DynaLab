import React, { useEffect, useRef, useState } from "react";
import { href, type AppApi, type Route } from "../App";
import { Icon } from "./ui";

export const Header: React.FC<{
  app: AppApi;
  route: Route;
  crumb: { project: string; id: string | null };
  authed: boolean;
}> = ({ app, route, crumb, authed }) => {
  const nav: { r: Route; label: string; active: boolean }[] = [
    { r: { page: "new" }, label: "New run", active: route.page === "new" },
    { r: { page: "runs" }, label: "Runs", active: route.page === "runs" || route.page === "run" },
    { r: { page: "atlas" }, label: "Atlas", active: route.page === "atlas" },
    { r: { page: "api" }, label: "API", active: route.page === "api" },
    { r: { page: "billing" }, label: "Billing", active: route.page === "billing" },
  ];
  return (
    <header className="topbar">
      <a className="brand" href={href({ page: "new" })} aria-label="DynaLab home">
        <Icon.Logo />
        <span>DynaLab</span>
      </a>
      {authed && (
        <div className="crumb">
          {crumb.id ? (
            <>
              {crumb.project}
              <span aria-hidden="true" className="crumb-sep">
                /
              </span>
              <span className="m ink">{crumb.id}</span>
            </>
          ) : (
            crumb.project
          )}
        </div>
      )}
      {authed && (
        <nav aria-label="Primary" className="nav">
          {nav.map((n) => (
            <a key={n.label} href={href(n.r)} aria-current={n.active ? "page" : undefined}>
              {n.label}
            </a>
          ))}
        </nav>
      )}
      <div className="topbar-meta">
        {/* Status chips appear only when something is wrong: healthy state stays quiet. */}
        {!app.isolated && (
          <span className="m meta-item" data-testid="isolation-badge" title="COOP/COEP headers missing: in-browser WASM runs are unavailable">
            <span className="meta-dot warn" aria-hidden="true" />
            Not isolated
          </span>
        )}
        {app.apiHealthy === false && (
          <span className="m meta-item" data-testid="api-badge">
            <span className="meta-dot warn" aria-hidden="true" />
            API offline
          </span>
        )}
        {authed && (
          <a className="m meta-credits" href={href({ page: "billing" })} data-testid="credits-badge">
            {app.credits != null ? `${app.credits.toLocaleString("en-US")} vCPU·min left` : "— vCPU·min"}
          </a>
        )}
        {authed && <UserMenu app={app} />}
      </div>
    </header>
  );
};

const UserMenu: React.FC<{ app: AppApi }> = ({ app }) => {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const btn = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const who = app.session?.email ?? "Guest";
  const close = () => setOpen(false);
  return (
    <div className="menu-wrap" ref={wrap}>
      <button
        ref={btn}
        type="button"
        className="user-btn"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls="user-menu"
        onClick={() => setOpen((o) => !o)}
        data-testid="user-menu-btn"
      >
        <span className="avatar" aria-hidden="true">
          {who === "Guest" ? "G" : who[0].toUpperCase()}
        </span>
        <span className="user-name">{who}</span>
        <Icon.Chevron />
      </button>
      {open && (
        <div className="menu" id="user-menu" data-testid="user-menu">
          <div className="menu-head">
            <div className="strong">{who}</div>
            <div className="m muted small">
              {app.userId}
              {app.tier ? ` · ${app.tier}` : ""}
            </div>
          </div>
          <a href={href({ page: "api" })} onClick={close}>
            API keys
          </a>
          <a href={href({ page: "billing" })} onClick={close}>
            Billing
          </a>
          <button
            type="button"
            data-testid="sign-out-btn"
            onClick={() => {
              close();
              app.signOut();
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
};
