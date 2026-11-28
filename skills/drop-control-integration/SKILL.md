---
name: drop-control-integration
description: Integrate Drop Control into a partner storefront — gate sellable items behind a drop, accept the shopper's signed dct1 admission at checkout, verify it offline, and report settlement. Use when connecting a storefront or checkout to Drop Control, wiring @drop-control/partner, or implementing a partner client in any language.
license: MIT
compatibility: drop control partner contract v1 (pinned 2026-11-23)
---

# Integrating Drop Control

You are integrating Drop Control into an existing partner storefront. The partner app already
sells items directly; Drop Control gates selected items behind a drop. Your job is to make the
app reflect that gating, accept the signed `dct1` admission handed back from the lobby, verify
it **offline**, complete the purchase idempotently, and report settlement.

Merchants author drops directly in Drop Control — the partner app never builds drop UI,
queueing, or drop authoring.

---

## Read the contract material first

- `references/spec/PROTOCOL.md` — normative wire & behavioral specification (strict base64url,
  HMAC-SHA256 purpose keys, `dct1` binary token layout, Ed25519 SPKI verification, `#token=`
  checkout handoff, and failure-mode truth table).
- `references/spec/openapi.yaml` — OpenAPI 3.1 contract for the 3 partner HTTP endpoints
  (`GET /admin/account`, `GET /partner/{slug}/protection`, `POST /partner/settlement`).
- `references/spec/conformance.json` — machine-verifiable test vectors covering base64url,
  credential derivation, and `dct1` verification.
- `references/e2e/acceptance-walkthrough.md` — browser end-to-end acceptance checklist and
  symptom-to-cause troubleshooting table.

---

## Choose your track

### Track A — TypeScript / JavaScript backend (recommended)

**Use `@drop-control/partner` — do not reimplement crypto or `dct1` parsing.**

- Server entrypoint (`@drop-control/partner`): `createDropControl(process.env)` gives you
  `healthCheck()`, `getProtection()`, `canBuyDirectly(itemRef)`, `verifyAdmission(token, opts)`,
  and `settle(input)` with zero runtime dependencies (Node 20+, Deno, Bun, Cloudflare Workers).
  In serverless runtimes where `env` is passed per request (such as Cloudflare Workers), reuse
  a module-scoped `DropControl` instance across requests so `ProtectionCache` retains its 30 s
  TTL and stale verifiers across outages, and run `dc.settle(...)` inside `ctx.waitUntil(...)`.
- Browser entrypoint (`@drop-control/partner/browser`): `consumeAdmissionFromLocation()`
  extracts `#token=dct1...` from `location.hash` and immediately scrubs the fragment via
  `history.replaceState`.
- Local dev & diagnostics (`npx drop-control` + `@drop-control/partner/testing`):
  - `npx drop-control doctor` verifies `.env`, derived keys, `/admin/account`, and
    `/partner/{slug}/protection` with actionable remediation.
  - `npx drop-control dev --item <itemRef> --return-url <checkoutUrl>` starts a local
    simulator with real Ed25519 `dct1` signing, a 1-click mock lobby, live phase/outage
    controls (`/`), and a settlement log.
  - `startSimulator()` in `@drop-control/partner/testing` drives automated E2E tests in-process
    with zero external services.
- Spend your effort on clean storefront, checkout, idempotency, and settlement wiring.

### Track B — Other backend languages (Python, Go, Ruby, PHP, Rust, Java, etc.)

Implement a small, self-contained partner client inside the partner codebase from
`references/spec/PROTOCOL.md` and `references/spec/openapi.yaml`.

**Before touching the storefront**, write a test in the partner's test framework that passes
**every case** in `references/spec/conformance.json`:
1. `base64url` (strict unpadded RFC 4648 §5, canonical trailing bits)
2. `credentials` (`admin` and `settlement` `dck1_...` derivation + invalid root rejection)
3. `admission` (`verifyCases` + `decodeUnverifiedCases`)

Do not invent or guess the wire format. If your implementation disagrees with
`conformance.json`, fix the implementation first.

---

## Step 0: Keep the unpaired baseline working

Configuration is four server-side environment variables:

- `DC_TENANT_ID` — `partner:<slug>`
- `DC_ROOT_SECRET` — 32-byte unpadded base64url secret (from your Drop Control pairing credentials)
- `DC_ADMIN_ORIGIN` — Drop Control admin origin
- `DC_SHOPPER_ORIGIN` — Drop Control shopper origin

**Never expose `DC_ROOT_SECRET` to the browser or mobile clients.**

- **Unpaired** (neither `DC_TENANT_ID` nor `DC_ROOT_SECRET` set): the storefront behaves
  normally — no gating, no errors, direct purchase works.
- **Misconfigured** (only one set, or invalid slug/secret): **fail closed** — do not silently
  fall back to unprotected direct purchasing.
- **Pairing check:** Verify pairing via `GET /admin/account` with the derived `admin` key
  (`dc.healthCheck()`). Do not try to provision a pairing from code.
- **Where the two values come from:** the merchant copies them from Drop Control's pairing
  credentials and sets them in the deployment's server-side secret store (or `.env` on a
  developer machine). When credentials are missing, tell the merchant the two variable names
  and where to find them — never ask them to paste the secret into this conversation, a chat
  log, a commit, or any file that is not gitignored. Read the secret only from the
  environment, treat it as write-only, and do not echo it in output.

---

## The four integration steps

### 1. Pull protection and reflect it on the storefront

Pull `GET {DC_SHOPPER_ORIGIN}/partner/{slug}/protection` on the server and cache it briefly
(30 s TTL; Drop Control edge-caches for 60 s). Treat the pull as the source of truth — never
hardcode protected item lists.

- **Protected item** (`items[itemRef]` present): replace the normal buy button with the drop
  state (`scheduled`, `lobby`, `live`, `paused`) and a link to `item.entryUrl` **verbatim**
  (never construct or modify it).
- **Unprotected item** (absent on a fresh pull): keep the normal buy flow unchanged.
- **Outage / degraded pull (`stale` or `unavailable`):**
  - Keep previously cached protected items pointing to `entryUrl` and retain their
    `verification.publicKey` in cache.
  - Show an honest unavailable state instead of normal buy buttons for items whose protection
    status cannot be confirmed.

### 2. Guard **every** direct purchase path (fail closed)

Audit the entire partner app for every route and page that can create a purchase (for example,
both `/checkout.html` and `/subscribe.html` may submit to `POST /api/subscriptions`).

On the server, any direct purchase request without an admission token MUST check
`canBuyDirectly(itemRef)`:
- `unpaired` or fresh `unprotected` → allow direct purchase.
- `protected`, `protection_unavailable` (`stale`/`unavailable`), or `misconfigured` →
  **refuse** the direct purchase. If a protected item can still be bought directly, the drop is
  decorative.

### 3. Accept `#token=` on the checkout page

After a shopper claims in the lobby, Drop Control redirects them to the merchant-configured
`returnUrl` with the admission in the **URL fragment**:

```text
{returnUrl}#token=dct1.<payload>.<signature>
```

- Read the token from `location.hash` (`token` param, must start with `dct1.`), **never** the
  query string.
- Immediately scrub `#token=...` from the URL bar with `history.replaceState` (or use
  `consumeAdmissionFromLocation()` from `@drop-control/partner/browser`).
- Keep the raw token out of analytics, server access logs, console logs, and error trackers.
- **Resolve item context cleanly:** A merchant's `returnUrl` (e.g. `/checkout.html`) may not
  carry `?plan=` or `?sku=` — especially for multi-item drops. If the checkout page needs to
  display which item the shopper is buying before they submit, expose a lightweight server-side
  checkout-preview endpoint that verifies the token offline and returns the verified `itemRef`,
  `quantity`, and catalog item metadata.

### 4. Verify offline, grant idempotently, then settle

On the server, in strict order:

1. **Locate (unverified):** Decode `tenant` and `drop` solely to find the drop's verifier.
   Reject immediately if `tenant !== DC_TENANT_ID`.
2. **Resolve verifier:** Look up `drop` in the cached protection map (using fresh **or stale**
   cached material so an outage never blocks a shopper with a valid admission). On a cold cache
   miss, force-refresh once. If still absent or missing `verification`, fail closed.
   - *Drop ended mid-checkout:* If `verifyAdmission` returns `drop_not_found` because the drop
     ended and disappeared from the protection pull while the shopper was on checkout, you may
     re-check `canBuyDirectly(itemRef)` and allow normal purchase if the item is now unprotected.
3. **Verify Ed25519 signature offline** against `verification.publicKey`. Never trust any
   payload field before this check, and never call Drop Control to verify a token.
4. **Authorize on verified fields:**
   - `verified.tenant === DC_TENANT_ID`
   - `verified.itemRef` is in `verification.items` and maps to a sellable item in your catalog
     (item refs are agreed with the merchant; do not guess them)
   - `verified.quantity` matches the quantity your checkout grants
5. **Idempotent grant:** Key your purchase/grant record by `verified.tokenId`. A refresh,
   retry, or double submit MUST return the existing grant rather than creating a second one.
6. **Report settlement:** Post to `POST /partner/settlement` under the `settlement` purpose key
   with a stable `eventId` (e.g. `converted-<tokenId>`).
   - Use `converted` when the grant stands, or `released` if withdrawn before fulfilment.
   - **Settlement is a report, not a gate:** never fail or roll back a valid shopper purchase if
     Drop Control is unreachable. Retry only network errors / `503` (never `400` or `401`),
     record the outcome (`converted`, `released`, `replay`, `late_payment`, `already_settled`,
     `unknown_token`), and move on.

---

## Failure-mode truth table

| App state | Storefront | Direct purchase | Checkout with valid admission |
|---|---|---|---|
| Unpaired | Normal buy buttons | Allowed | N/A |
| Misconfigured | Unavailable | Refused | Refused |
| Paired, fresh (`ready`) — item absent | Normal buy button | Allowed | Refused |
| Paired, fresh (`ready`) — item present | Drop badge + `entryUrl` | Refused | Allowed (verified offline) |
| Paired, outage (`stale` cache) | Protected items keep `entryUrl`; others unavailable | Refused (fail closed) | Allowed for cached drops (fail open) |
| Paired, outage (`unavailable`, cold start) | Unavailable | Refused (fail closed) | Refused (no key cached) |

---

## How you know you are done

1. **Pairing diagnostics pass:** `npx drop-control doctor` reports `Result: READY`.
2. **Tests pass:**
   - Track A: partner tests (optionally using `startSimulator()` from
     `@drop-control/partner/testing`) cover unpaired baseline, direct-buy refusal when protected
     or degraded, valid/forged/foreign admission verification, `tokenId` idempotency, and
     non-blocking settlement.
   - Track B: 100% of `references/spec/conformance.json` passes plus the integration tests above.
3. **Real browser walkthrough passes** (see `references/e2e/acceptance-walkthrough.md` — run
   against `npx drop-control dev` first for a 30-second local loop, then against a live Drop
   Control instance):
   unpaired baseline → live drop → storefront replaces buy button with `entryUrl` → direct
   purchase refused while unprotected items still sell → enter lobby, claim → land on checkout
   with `#token=dct1...` (scrubbed from URL) → complete purchase idempotently and record
   `converted` settlement → simulated outage / end drop → storefront and direct purchase return
   to normal.
