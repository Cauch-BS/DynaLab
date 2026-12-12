"""Test #22: credit-pack checkout (Stripe test mode and in-app demo) through the real ledger.

  22a. Mode selection: sk_test_ -> stripe_test, demo flag -> demo, live keys refused (disabled).
  22b. Demo: checkout -> complete credits exactly the pack via process_stripe_event; idempotent; 3-purchase cap;
       other users can't complete someone else's checkout; per-user ledger is owner-only.
  22c. Stripe test mode: the Checkout Session carries metadata the webhook reads; a signed
       checkout.session.completed webhook credits the account once and marks the session completed.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api import checkout
from api.billing import compute_stripe_signature
from api.dispatcher import InMemoryMockDispatcher
from api.main import create_app
from api.models import CheckoutSession
from worker.storage import LocalFileStore

WHSEC = "whsec_test_secret"


def _client(tmp_path: Path):
    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'c.db'}",
        store=LocalFileStore(tmp_path / "store"),
        store_uri=f"file://{tmp_path / 'store'}",
        dispatcher=InMemoryMockDispatcher(),
        stripe_webhook_secret=WHSEC,
        enable_rate_limits=False,
    )
    return app, TestClient(app)


def _user(c: TestClient, email: str) -> dict:
    r = c.post("/v1/users", json={"email": email, "tier": "free"})
    assert r.status_code in (200, 201), r.text
    return r.json()


def _balance(c: TestClient, uid: str) -> int:
    return c.get(f"/v1/users/{uid}/credits", headers={"X-User-Id": uid}).json()["credit_balance_vcpu_min"]


def test_billing_modes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STRIPE_SECRET_KEY", raising=False)
    monkeypatch.delenv("DYNALAB_BILLING_DEMO", raising=False)
    assert checkout.billing_mode() == "disabled"
    monkeypatch.setenv("DYNALAB_BILLING_DEMO", "1")
    assert checkout.billing_mode() == "demo"
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_abc")
    assert checkout.billing_mode() == "disabled"  # live keys are never used, demo is off once a key is set
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_abc")
    assert checkout.billing_mode() == "stripe_test"


def test_demo_checkout_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STRIPE_SECRET_KEY", raising=False)
    monkeypatch.setenv("DYNALAB_BILLING_DEMO", "1")
    _, c = _client(tmp_path)
    cfg = c.get("/v1/billing/config").json()
    assert cfg["mode"] == "demo" and {p["id"] for p in cfg["packs"]} == {"starter", "lab", "team"}

    u, other = _user(c, "buyer@x.io"), _user(c, "other@x.io")
    H, HO = {"X-User-Id": u["id"]}, {"X-User-Id": other["id"]}
    start = _balance(c, u["id"])

    assert c.post("/v1/billing/checkout", json={"pack_id": "starter"}).status_code == 401
    assert c.post("/v1/billing/checkout", json={"pack_id": "nope"}, headers=H).status_code == 404
    co = c.post("/v1/billing/checkout", json={"pack_id": "starter"}, headers=H).json()
    assert co["mode"] == "demo" and co["checkout_id"].startswith("demo_cs_") and "url" not in co

    # Someone else can't complete it; the owner can, exactly once.
    assert c.post("/v1/billing/demo/complete", json={"checkout_id": co["checkout_id"]}, headers=HO).status_code == 404
    done = c.post("/v1/billing/demo/complete", json={"checkout_id": co["checkout_id"]}, headers=H).json()
    assert done["credited_vcpu_min"] == 500 and done["balance_vcpu_min"] == start + 500 == _balance(c, u["id"])
    assert c.post("/v1/billing/demo/complete", json={"checkout_id": co["checkout_id"]}, headers=H).status_code == 409
    assert _balance(c, u["id"]) == start + 500

    ledger = c.get(f"/v1/users/{u['id']}/ledger", headers=H).json()
    assert ledger[0]["entry_type"] == "stripe_topup" and ledger[0]["delta_vcpu_min"] == 500
    assert c.get(f"/v1/users/{u['id']}/ledger", headers=HO).status_code == 403

    # Cap: 3 completed demo purchases per account.
    for _ in range(2):
        cid = c.post("/v1/billing/checkout", json={"pack_id": "lab"}, headers=H).json()["checkout_id"]
        assert c.post("/v1/billing/demo/complete", json={"checkout_id": cid}, headers=H).status_code == 200
    assert _balance(c, u["id"]) == start + 500 + 2 * 2000
    r = c.post("/v1/billing/checkout", json={"pack_id": "team"}, headers=H)
    assert r.status_code == 403 and "at most 3" in r.json()["detail"]


def test_disabled_mode_refuses_checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STRIPE_SECRET_KEY", raising=False)
    monkeypatch.delenv("DYNALAB_BILLING_DEMO", raising=False)
    _, c = _client(tmp_path)
    u = _user(c, "d@x.io")
    assert c.get("/v1/billing/config").json()["mode"] == "disabled"
    assert c.post("/v1/billing/checkout", json={"pack_id": "starter"}, headers={"X-User-Id": u["id"]}).status_code == 503


def test_stripe_test_mode_checkout_and_webhook(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_dummy")
    monkeypatch.setenv("DYNALAB_PUBLIC_BASE_URL", "https://test.example.org/upsidemd")
    sent: dict = {}

    def fake_stripe_post(path: str, form: dict[str, str]) -> dict:
        sent["path"], sent["form"] = path, form
        return {"id": "cs_test_123", "url": "https://checkout.stripe.com/c/pay/cs_test_123"}

    monkeypatch.setattr(checkout, "_stripe_post", fake_stripe_post)
    app, c = _client(tmp_path)
    u = _user(c, "stripe@x.io")
    H = {"X-User-Id": u["id"]}
    start = _balance(c, u["id"])

    co = c.post("/v1/billing/checkout", json={"pack_id": "lab"}, headers=H).json()
    assert co == {"mode": "stripe_test", "checkout_id": "cs_test_123", "url": "https://checkout.stripe.com/c/pay/cs_test_123", "pack": checkout.PACKS[1]}
    f = sent["form"]
    assert sent["path"] == "/checkout/sessions" and f["mode"] == "payment"
    assert f["metadata[user_id]"] == u["id"] and f["metadata[credits_vcpu_min]"] == "2000"
    assert f["line_items[0][price_data][unit_amount]"] == "1800" and f["customer_email"] == "stripe@x.io"
    assert f["success_url"] == "https://test.example.org/upsidemd/#/billing?checkout=success"

    # Stripe's webhook for that session (signed); replay is ignored.
    event = {
        "id": "evt_test_1",
        "type": "checkout.session.completed",
        "data": {"object": {"id": "cs_test_123", "metadata": {"user_id": u["id"], "credits_vcpu_min": "2000"}}},
    }
    body = json.dumps(event).encode()
    sig = compute_stripe_signature(body, WHSEC, int(time.time()))
    for _ in range(2):
        r = c.post("/v1/billing/webhooks/stripe", content=body, headers={"Stripe-Signature": sig, "content-type": "application/json"})
        assert r.status_code == 200, r.text
    assert _balance(c, u["id"]) == start + 2000
    with app.state.ctx.db.session() as s:
        assert s.get(CheckoutSession, "cs_test_123").status == "completed"
    # Demo completion is not available in Stripe mode.
    assert c.post("/v1/billing/demo/complete", json={"checkout_id": "cs_test_123"}, headers=H).status_code == 409
