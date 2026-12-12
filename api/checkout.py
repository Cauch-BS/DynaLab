"""Credit-pack checkout: Stripe Checkout in test mode, or an in-app demo checkout.

Modes (GET /v1/billing/config):
  stripe_test  STRIPE_SECRET_KEY is an sk_test_ key. POST /v1/billing/checkout creates a Stripe-hosted Checkout
               Session; Stripe calls the existing /v1/billing/webhooks/stripe on payment, and that handler credits the
               account (metadata.user_id / credits_vcpu_min). Live keys (sk_live_) are refused on purpose.
  demo         DYNALAB_BILLING_DEMO=1 and no Stripe key. The checkout is in-app with no card fields; completing it
               feeds a synthetic checkout.session.completed event through the SAME process_stripe_event code path,
               so the ledger behaves exactly as it would with Stripe. Capped per account.
  disabled     neither.
"""

from __future__ import annotations

import os
import secrets
from datetime import datetime, timezone
from typing import Any, Callable

import httpx
from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from api.billing import process_stripe_event
from api.models import CheckoutSession, User

PACKS: list[dict[str, Any]] = [
    {"id": "starter", "label": "Starter", "credits_vcpu_min": 500, "price_usd": 5},
    {"id": "lab", "label": "Lab", "credits_vcpu_min": 2_000, "price_usd": 18},
    {"id": "team", "label": "Team", "credits_vcpu_min": 10_000, "price_usd": 80},
]
DEMO_MAX_PURCHASES = 3
STRIPE_API = "https://api.stripe.com/v1"


class CheckoutRequest(BaseModel):
    pack_id: str


class DemoCompleteRequest(BaseModel):
    checkout_id: str


def billing_mode() -> str:
    key = os.environ.get("STRIPE_SECRET_KEY", "")
    if key.startswith("sk_test_") or key.startswith("rk_test_"):
        return "stripe_test"
    if os.environ.get("DYNALAB_BILLING_DEMO", "0") == "1" and not key:
        return "demo"
    return "disabled"


def billing_config() -> dict[str, Any]:
    return {"mode": billing_mode(), "packs": PACKS, "demo_max_purchases": DEMO_MAX_PURCHASES}


def _pack(pack_id: str) -> dict[str, Any]:
    for p in PACKS:
        if p["id"] == pack_id:
            return p
    raise HTTPException(status_code=404, detail=f"Unknown pack '{pack_id}'")


def _stripe_post(path: str, form: dict[str, str]) -> dict[str, Any]:
    res = httpx.post(
        f"{STRIPE_API}{path}",
        data=form,
        auth=(os.environ["STRIPE_SECRET_KEY"], ""),
        timeout=httpx.Timeout(20.0, connect=10.0),
    )
    if res.status_code >= 400:
        try:
            msg = res.json().get("error", {}).get("message", res.text)
        except ValueError:
            msg = res.text
        raise HTTPException(status_code=502, detail=f"Stripe error: {msg}")
    return res.json()


def create_checkout(
    db: Session,
    user_id: str,
    pack_id: str,
    site_base_url: str,
    stripe_post: Callable[[str, dict[str, str]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    mode = billing_mode()
    if mode == "disabled":
        raise HTTPException(status_code=503, detail="Billing is not enabled on this server")
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    pack = _pack(pack_id)
    cents = int(pack["price_usd"] * 100)

    if mode == "stripe_test":
        base = site_base_url.rstrip("/")
        session = (stripe_post or _stripe_post)(
            "/checkout/sessions",
            {
                "mode": "payment",
                "success_url": f"{base}/#/billing?checkout=success",
                "cancel_url": f"{base}/#/billing?checkout=cancel",
                "client_reference_id": user.id,
                "customer_email": user.email,
                "line_items[0][quantity]": "1",
                "line_items[0][price_data][currency]": "usd",
                "line_items[0][price_data][unit_amount]": str(cents),
                "line_items[0][price_data][product_data][name]": f"DynaLab {pack['label']}: {pack['credits_vcpu_min']:,} vCPU-min",
                # Read back by process_stripe_event when Stripe calls the webhook.
                "metadata[user_id]": user.id,
                "metadata[credits_vcpu_min]": str(pack["credits_vcpu_min"]),
                "metadata[pack_id]": pack["id"],
            },
        )
        db.add(
            CheckoutSession(
                id=str(session["id"]), user_id=user.id, mode=mode, pack_id=pack["id"],
                credits_vcpu_min=pack["credits_vcpu_min"], price_usd_cents=cents,
            )
        )
        return {"mode": mode, "checkout_id": session["id"], "url": session["url"], "pack": pack}

    # demo
    done = db.execute(
        select(func.count()).select_from(CheckoutSession).where(
            CheckoutSession.user_id == user.id, CheckoutSession.mode == "demo", CheckoutSession.status == "completed"
        )
    ).scalar_one()
    if done >= DEMO_MAX_PURCHASES:
        raise HTTPException(status_code=403, detail=f"Demo accounts can make at most {DEMO_MAX_PURCHASES} test purchases")
    checkout_id = f"demo_cs_{secrets.token_urlsafe(12)}"
    db.add(
        CheckoutSession(
            id=checkout_id, user_id=user.id, mode="demo", pack_id=pack["id"],
            credits_vcpu_min=pack["credits_vcpu_min"], price_usd_cents=cents,
        )
    )
    return {"mode": "demo", "checkout_id": checkout_id, "pack": pack, "email": user.email}


def complete_demo_checkout(db: Session, user_id: str, checkout_id: str) -> dict[str, Any]:
    if billing_mode() != "demo":
        raise HTTPException(status_code=409, detail="Demo checkout is not enabled on this server")
    cs = db.get(CheckoutSession, checkout_id)
    if cs is None or cs.user_id != user_id or cs.mode != "demo":
        raise HTTPException(status_code=404, detail="Checkout not found")
    if cs.status == "completed":
        raise HTTPException(status_code=409, detail="Checkout already completed")
    done = db.execute(
        select(func.count()).select_from(CheckoutSession).where(
            CheckoutSession.user_id == user_id, CheckoutSession.mode == "demo", CheckoutSession.status == "completed"
        )
    ).scalar_one()
    if done >= DEMO_MAX_PURCHASES:
        raise HTTPException(status_code=403, detail=f"Demo accounts can make at most {DEMO_MAX_PURCHASES} test purchases")
    # Same path a real Stripe webhook takes; event id is derived from the checkout, so it is idempotent.
    result = process_stripe_event(
        db,
        {
            "id": f"evt_{checkout_id}",
            "type": "checkout.session.completed",
            "data": {"object": {"id": checkout_id, "metadata": {"user_id": user_id, "credits_vcpu_min": str(cs.credits_vcpu_min)}}},
        },
    )
    cs.status = "completed"
    cs.completed_at = datetime.now(timezone.utc)
    db.flush()
    user = db.get(User, user_id)
    return {
        "checkout_id": checkout_id,
        "credited_vcpu_min": result.get("credits_granted", 0),
        "balance_vcpu_min": user.credit_balance_vcpu_min if user else None,
    }


def mark_stripe_session_completed(db: Session, event: dict[str, Any]) -> None:
    """Called after a verified webhook: flip our CheckoutSession row (if we created it) to completed."""
    if event.get("type") != "checkout.session.completed":
        return
    sid = (event.get("data", {}).get("object", {}) or {}).get("id")
    cs = db.get(CheckoutSession, str(sid)) if sid else None
    if cs is not None and cs.status != "completed":
        cs.status = "completed"
        cs.completed_at = datetime.now(timezone.utc)


def site_base_url(scheme: str, host: str, root_path: str) -> str:
    """Public base of the Studio. The API is mounted at <site>/api, so strip that suffix."""
    override = os.environ.get("DYNALAB_PUBLIC_BASE_URL")
    if override:
        return override.rstrip("/")
    root = root_path[: -len("/api")] if root_path.endswith("/api") else root_path
    return f"{scheme}://{host}{root}"


def user_ledger(db: Session, user_id: str, limit: int = 50) -> list[dict[str, Any]]:
    from api.models import LedgerEntry

    rows = db.execute(
        select(LedgerEntry).where(LedgerEntry.user_id == user_id).order_by(LedgerEntry.id.desc()).limit(limit)
    ).scalars().all()
    return [
        {
            "created_at": r.created_at.isoformat(),
            "entry_type": r.entry_type,
            "delta_vcpu_min": r.delta_vcpu_min,
            "balance_after": r.balance_after,
            "job_id": r.job_id,
            "note": r.note,
        }
        for r in rows
    ]


__all__ = [
    "CheckoutRequest", "DemoCompleteRequest", "PACKS", "billing_config", "billing_mode", "complete_demo_checkout",
    "create_checkout", "mark_stripe_session_completed", "site_base_url", "user_ledger",
]
