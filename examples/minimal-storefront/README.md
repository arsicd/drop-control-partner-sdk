# Minimal Storefront Example

A zero-dependency, single-file Node 20+ storefront demonstrating the complete `@drop-control/partner` integration:

- Safe unpaired baseline (`GET /` and direct `POST /api/orders`)
- Server-side protection pull with stale-cache outage handling (`dc.getProtection()`)
- Fail-closed direct-purchase guard (`dc.canBuyDirectly(itemRef)`)
- Browser `#token=dct1...` extraction & URL scrubbing (`consumeAdmissionFromLocation()`)
- Server-side checkout preview (`POST /api/checkout/preview`) so `returnUrl` needs no `?item=` query parameter
- Offline Ed25519 verification, `tokenId` idempotency, drop-ended fallback, and non-blocking settlement (`dc.verifyAdmission()` + `dc.settle()`)

## Run locally against the simulator

Terminal 1 — start the local Drop Control simulator protecting `plan:silver`:

```bash
npx drop-control dev \
  --item plan:silver \
  --return-url http://127.0.0.1:8790/checkout.html
```

Terminal 2 — export the `DC_*` variables printed by Terminal 1 and start the storefront:

```bash
export DC_TENANT_ID=...
export DC_ROOT_SECRET=...
export DC_ADMIN_ORIGIN=http://127.0.0.1:8787
export DC_SHOPPER_ORIGIN=http://127.0.0.1:8787

node examples/minimal-storefront/server.mjs
```

Then open `http://127.0.0.1:8790/`:

1. `plan:silver` shows an **Enter the drop** link; `plan:gold` stays directly purchasable.
2. Click **Enter the drop** → claim `plan:silver` in the mock lobby → land on `/checkout.html` with `#token=` scrubbed from the address bar and `plan:silver` resolved automatically.
3. Submit checkout to create an order and record a `converted` settlement (visible on `http://127.0.0.1:8787/`).
4. Toggle **Outage: ON (503)** or phase **ended** in `http://127.0.0.1:8787/` to see fail-closed direct purchase and fail-open offline verification in action.
