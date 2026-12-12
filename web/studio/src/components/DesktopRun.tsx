import React, { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./ui";
import type { ByocTarget } from "../lib/types";

const TARGETS: { id: ByocTarget; label: string; hint: string }[] = [
  { id: "podman", label: "Podman / OCI", hint: "Your workstation or any container host" },
  { id: "slurm", label: "HPC SLURM", hint: "An sbatch script for your cluster" },
  { id: "colab", label: "Google Colab", hint: "A notebook cell script" },
];

/**
 * "Run on desktop": a popover that picks a bring-your-own-compute target and downloads the bundle
 * (run script + job_spec.json). Results upload back with the signed token inside the bundle.
 */
export const DesktopRunButton: React.FC<{
  onExport: (target: ByocTarget) => Promise<void>;
  busy: boolean;
}> = ({ onExport, busy }) => {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ByocTarget>("podman");
  const wrap = useRef<HTMLDivElement | null>(null);
  const btn = useRef<HTMLButtonElement | null>(null);
  const firstRadio = useRef<HTMLInputElement | null>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    firstRadio.current?.focus();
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

  return (
    <div className="menu-wrap">
      <div ref={wrap}>
        <button
          ref={btn}
          type="button"
          className="btn btn-icon-label"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={`${id}-pop`}
          onClick={() => setOpen((o) => !o)}
          data-testid="run-desktop-btn"
        >
          <Icon.Monitor />
          Run on desktop
        </button>
        {open && (
          <div className="menu popover" id={`${id}-pop`} role="dialog" aria-label="Run on your own hardware" data-testid="desktop-popover">
            <fieldset className="radio-set">
              <legend className="strong">Run on your own hardware</legend>
              {TARGETS.map((t, i) => (
                <label key={t.id} className="check">
                  <input
                    ref={i === 0 ? firstRadio : undefined}
                    type="radio"
                    name={`${id}-target`}
                    checked={target === t.id}
                    onChange={() => setTarget(t.id)}
                    data-testid={`byoc-target-${t.id}`}
                  />
                  <span>
                    {t.label}
                    <span className="muted small block">{t.hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <p className="muted small flush">Downloads a run script and job_spec.json. Costs 0 credits; results upload back with a signed token.</p>
            <button
              type="button"
              className="btn btn-primary btn-block"
              disabled={busy}
              data-testid="export-byoc-btn"
              onClick={async () => {
                await onExport(target);
                setOpen(false);
                btn.current?.focus();
              }}
            >
              {busy ? "Exporting…" : "Export bundle"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
