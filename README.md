# `@drop-control/partner`

Zero-dependency TypeScript/JavaScript SDK for integrating Drop Control (Partner Contract v1) into a partner storefront. Uses standard Web Crypto and `fetch` — runs on Node 20+, Deno, Bun, and Cloudflare Workers — and includes a local dev simulator and `doctor` diagnostics CLI.

## Install

```bash
npm install @drop-control/partner
```

## Quickstart

### 1. Configure on the server (never expose `DC_ROOT_SECRET` to the browser)

```ts
import { createDropControl } from "@drop-control/partner";

// Safe when unpaired: status === "unpaired" behaves like a normal storefront.
const dc = createDropControl(process.env);
```

Environment variables:
- `DC_TENANT_ID` — `partner:<slug>`
- `DC_ROOT_SECRET` — 32-byte unpadded base64url root secret from your Drop Control pairing credentials
- `DC_ADMIN_ORIGIN` — optional; defaults to the Drop Control production admin origin (`https://dropmvp-admin-production.workflows.win`)
- `DC_SHOPPER_ORIGIN` — optional; defaults to the Drop Control production shopper origin (`https://dropmvp-shop-production.workflows.win`)

In production, only `DC_TENANT_ID` and `DC_ROOT_SECRET` are required. Running `npx drop-control dev` overrides both origins to point at the local simulator, so local development never touches production.

Verify pairing on startup, in a health endpoint, or from the terminal:

```bash
npx drop-control doctor
```

```ts
const health = await dc.healthCheck();
```

### 2. Render protected items on the storefront

```ts
const protection = await dc.getProtection();
// protection.mode is "unpaired" | "ready" | "stale" | "unavailable" | "misconfigured"
// When "ready" or "stale", protection.items[itemRef] gives { drop, name, state, entryUrl }.
```

Render `item.entryUrl` verbatim as the "Enter the drop" link — never construct or modify it.

### 3. Guard direct purchases (fail closed)

```ts
const direct = await dc.canBuyDirectly(itemRef);
if (!direct.allowed) {
  // Refuse direct purchase (direct.reason is "protected" | "protection_unavailable" | "misconfigured")
}
```

### 4. Accept `#token=` in the browser checkout

```ts
import { consumeAdmissionFromLocation } from "@drop-control/partner/browser";

// Reads `#token=dct1...` from location.hash and immediately scrubs it via history.replaceState.
const admissionToken = consumeAdmissionFromLocation();
```

### 5. Verify offline & settle on the server

```ts
const verified = await dc.verifyAdmission(admissionToken, {
  expectedItemRef: requestedItemRef, // optional; omit if resolving item from the token itself
  expectedQuantity: 1,
});
if (!verified.ok) {
  // Refuse checkout with verified.reason
}

// 1. Deduplicate grant/order creation by verified.admission.tokenId (idempotent!)
// 2. Create the order/subscription in your own database
// 3. Report settlement (never block the shopper if Drop Control is unreachable)
const settlement = await dc.settle({
  eventId: `converted-${verified.admission.tokenId}`,
  kind: "converted",
  tokens: [admissionToken],
});
```

See [`examples/storefront/`](./examples/storefront/) for a complete, runnable storefront wiring all five steps (including a `/api/checkout/preview` endpoint for resolving items when `returnUrl` has no `?plan=` query parameter, a retrying settlement outbox, and a 14-test simulator suite).

## Production Notes

### Cloudflare Workers & serverless runtimes

`createDropControl()` holds an in-memory `ProtectionCache` (30 s TTL plus retained stale verifiers across outages). On Cloudflare Workers — where `env` is passed per request to `fetch(request, env, ctx)` — avoid calling `createDropControl(env)` fresh on every request or you lose caching and stale-cache outage resilience. Reuse a module-scoped instance keyed by tenant/secret, and run settlement inside `ctx.waitUntil(...)` so reporting never delays the checkout response:

```ts
let cached: { key: string; dc: DropControl } | null = null;

function getDropControl(env: Env) {
  const key = `${env.DC_TENANT_ID ?? ""}:${env.DC_ADMIN_ORIGIN ?? ""}:${env.DC_SHOPPER_ORIGIN ?? ""}`;
  if (cached?.key !== key) {
    cached = { key, dc: createDropControl(env) };
  }
  return cached.dc;
}

// Inside your checkout handler after creating the order:
ctx.waitUntil(
  dc.settle({
    eventId: `converted-${verified.admission.tokenId}`,
    kind: "converted",
    tokens: [admissionToken],
  }),
);
```

### Handling drops that end mid-checkout (`drop_not_found`)

Once a drop ends, it disappears from `GET /partner/{slug}/protection` (within the edge + server cache window). If a shopper claimed just before the drop ended and submits checkout after the cache refreshes, `verifyAdmission()` returns `{ ok: false, reason: "drop_not_found" }`. When you know the item they are buying, re-check `dc.canBuyDirectly(itemRef)`: if `allowed` is `true`, the drop has ended and you can either complete the purchase normally or prompt the shopper to buy without a token.

## Local Dev Simulator & Automated Testing

Develop and test your full storefront + checkout loop locally with real Ed25519-signed `dct1` tokens and zero external accounts:

```bash
npx drop-control dev \
  --item plan:silver \
  --return-url http://127.0.0.1:8790/checkout.html
```

Open `http://127.0.0.1:8787/` for the simulator control panel (switch phases `scheduled`/`lobby`/`live`/`paused`/`ended`, toggle simulated `503` outages, and inspect received settlements) and click the storefront's `entryUrl` to claim through the mock lobby.

The simulator implements `/admin/account`, `/partner/{slug}/protection`, `/partner/settlement`, and a one-click mock lobby with real Ed25519 `dct1` signing, so `npx drop-control doctor` reports `Result: READY` against it. Before going live, also run `npx drop-control doctor` against your real Drop Control credentials to verify your live pairing and deployment origins.

For automated integration tests, import the programmatic simulator directly:

```ts
import { startSimulator, runDoctor } from "@drop-control/partner/testing";

const sim = await startSimulator({
  items: ["plan:silver"],
  returnUrl: "http://127.0.0.1:8790/checkout.html",
});
// Pass sim.env to your app server or createDropControl(sim.env)
// Toggle states with sim.controller.setPhase("ended") / sim.controller.setOutage(true)
// Inspect settlements with sim.controller.getSettlements()
await sim.close();
```

## Other Languages

This package ships the full language-agnostic contract under `spec/`:
- [`spec/openapi.yaml`](./spec/openapi.yaml) — OpenAPI 3.1 HTTP contract
- [`spec/PROTOCOL.md`](./spec/PROTOCOL.md) — Base64url, purpose-key HMAC, `dct1` binary format, Ed25519 SPKI verification, `#token=` handoff, and failure-mode matrix
- [`spec/conformance.json`](./spec/conformance.json) — Machine-verifiable test vectors for every implementation

## AI-assisted integration

This repository also carries a drop-control integration skill for AI coding agents (Claude Code,
Cursor, Codex, Antigravity, and any tool that reads the `skills add` convention):

```bash
npx skills add arsicd/drop-control-partner-sdk
```

The skill walks an agent through the storefront pull, the direct-purchase guard, the `#token=`
handoff, offline verification, idempotent grant, and settlement — and points it at the same
`spec/` files above for non-TypeScript backends.
