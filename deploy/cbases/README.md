# Test deployment: https://test.cbases.com/upsidemd

Single node (this workstation: GPU, `obj/upside`, `obj/libupside.so`, `upside-bg`), exposed through a dashboard-managed Cloudflare Tunnel. Nothing listens on a public interface; the site binds `127.0.0.1:8787`.

```
browser ──https──▶ Cloudflare (test.cbases.com) ──tunnel──▶ cloudflared ──▶ 127.0.0.1:8787  deploy.cbases.site:app
                                                                               ├─ /upsidemd/       Web Studio (vite build, base=/upsidemd/)
                                                                               └─ /upsidemd/api/   FastAPI control plane (public mode)
```

## What "public mode" changes

- `DYNALAB_PUBLIC_MODE=1`: signup is always `free` tier with `DYNALAB_SIGNUP_CREDITS`; client-supplied tier and credits are ignored; duplicate emails get 409.
- `DYNALAB_TRUST_PROXY_HEADERS=1`: rate limits key on `CF-Connecting-IP` (otherwise every visitor would look like 127.0.0.1).
- `GCP_BATCH_DRY_RUN=true`: "Escalate to cloud" jobs are accepted and credit-reserved but sit in `queued`, since no Batch workers exist.
- `DYNALAB_SERVER_COMPUTE=0`: Studio runs both molecular dynamics and Boltzmann-generator seeding on the visitor’s CPU using WebAssembly. For seeding, select **Your browser (WebAssembly, CPU)** and train on a finished trajectory. The host still handles setup tasks such as compiling simulation inputs. To check the active setting, read `GET /upsidemd/api/v1/bg/capabilities`. When `server_compute` is false, a server training request returns HTTP 403. See the [API guide](../../docs/API.md#boltzmann-generator-seeding).
- Stripe is disabled (no webhook secret).
- `/robots.txt` disallows indexing.

## Files

| Path | Purpose |
|---|---|
| `deploy/cbases/site.py` | Starlette app: redirect `/`, mount API + Studio, COOP/COEP headers |
| `deploy/cbases/dynalab-test.nix` | NixOS module: system services for the site and the tunnel |
| `deploy/cbases/dynalab-test-site.service` | systemd **user** unit for uvicorn (non-NixOS alternative) |
| `deploy/cbases/dynalab-test-tunnel.service` | systemd user unit for `cloudflared tunnel run --token-file …` |
| `~/.config/dynalab/test.env` | secrets + settings (mode 600, never committed) |
| `~/.cloudflared/dynalab-test.token` | tunnel connector token from the Cloudflare dashboard (mode 600) |
| `~/.local/share/dynalab-test/` | venv, SQLite DB, artifacts, GC-rooted cloudflared |

## Operate

The services are defined as NixOS **system** services (`deploy/cbases/dynalab-test.nix`, installed as `/etc/nixos/services/dynalab-test.nix`). They start at boot and keep running without a login session; no linger needed.

```bash
(cd web/studio && npm run build:cbases)                  # -> web/studio/dist-cbases (separate from dev/E2E dist/)
sudo systemctl restart dynalab-test-site                 # pick up new code / build
systemctl status dynalab-test-site dynalab-test-tunnel
journalctl -u dynalab-test-site -f
sudo systemctl stop dynalab-test-tunnel                  # take it offline (site stays local-only)
```

The `*.service` files here are user-unit equivalents for machines without NixOS; they stop at logout unless lingering is enabled.

## Cloudflare dashboard

dash.cloudflare.com → **Networking → Tunnels** → `dynalab-test` → **Routes** → Add route → **Published application**: subdomain `test`, domain `cbases.com`, path empty, Service URL `http://localhost:8787`.
