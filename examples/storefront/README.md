# Storefront Reference Example

A complete, zero-framework subscription storefront integrated with `@drop-control/partner`. Requires **Node 22.6+** (uses native TypeScript type stripping — no build step).

## What it demonstrates

- **Safe unpaired baseline** (`src/api.ts`) — works as a normal storefront when `DC_TENANT_ID` and `DC_ROOT_SECRET` are unset, and fails closed when misconfigured.
- **Protection pull & failure-mode truth table** (`availabilityFor` in `src/api.ts`, `renderPlanAction` in `public/app.js`) — replaces protected items with the verbatim `entryUrl`, keeps unprotected items buyable, and retains cached drop links during outages while refusing unconfirmed direct buys.
- **Every direct-purchase path guarded** — both `/checkout.html` (`public/checkout.js`) and the secondary `/subscribe.html` (`public/app.js`), backed by `dc.canBuyDirectly(plan.ref)` on `POST /api/subscriptions`.
- **Browser `#token=` handoff & scrubbing** (`src/static.ts` + `public/checkout.js`) — serves `@drop-control/partner/browser` and calls `consumeAdmissionFromLocation()`.
- **`?plan=`-less checkout return URL** (`POST /api/checkout/preview`) — resolves the admitted plan and quantity offline from the token before the shopper submits.
- **Offline Ed25519 verification, `tokenId` idempotency, drop-ended fallback, and background settlement outbox** (`GrantStore` + `SettlementOutbox` in `src/api.ts`) — checkout never blocks on settlement, and failed reports retry with exponential backoff.
- **Automated simulator test suite** (`test/integration.test.ts`) — 14 tests using `startSimulator()` from `@drop-control/partner/testing`.

## Run locally against the simulator

Install dependencies in this folder:

```bash
npm install
```

Run the automated test suite:

```bash
npm test
```

Or run the full interactive browser loop:

1. Terminal 1 — start the local Drop Control simulator protecting `plan:silver`:

   ```bash
   npx drop-control dev \
     --item plan:silver \
     --return-url http://127.0.0.1:8790/checkout.html
   ```

2. Terminal 2 — export the `DC_*` variables printed by Terminal 1 (or save them to `.env`), verify with `doctor`, and start the storefront:

   ```bash
   npx drop-control doctor
   npm run dev
   ```

3. Open `http://127.0.0.1:8790/`:
   - `Silver` (`plan:silver`) shows **Enter the drop**; `Gold` (`plan:gold`) keeps its normal **Subscribe** button.
   - Click **Enter the drop** → claim `plan:silver` in the mock lobby → land on `/checkout.html` with `#token=` scrubbed from the URL bar and `Silver` resolved automatically.
   - Submit checkout to create a subscription and record a `converted` settlement (inspectable at `http://127.0.0.1:8787/` and `http://127.0.0.1:8791/api/drop-control/settlements`).
   - Use the simulator control panel (`http://127.0.0.1:8787/`) to toggle **Outage: ON (503)** or switch phases (`scheduled`, `lobby`, `live`, `paused`, `ended`).

## Run against a live Drop Control workspace

Create a gitignored `.env` in this directory with the credentials from your Drop Control workspace, verify with `npx drop-control doctor`, and start `npm run dev`.
