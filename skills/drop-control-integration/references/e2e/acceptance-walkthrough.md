# Acceptance walkthrough

Run this sequence against your own storefront and a real Drop Control instance in a **real
browser**. Curl alone will not catch URL fragment handling, redirects, or storefront UI wiring.

---

## Prerequisites

- Your storefront running with at least two sellable items (one to protect, one left unprotected).
- Either:
  - **Fast local loop (great for development):** run
    `npx drop-control dev --item <protectedItemRef> --return-url <yourCheckoutUrl>`, export the
    printed `DC_*` variables, and use the panel at `/` to drive phases and simulated `503`
    outages (or run `startSimulator()` from `@drop-control/partner/testing` in automated tests).
    It serves `/admin/account`, `/partner/{slug}/protection`, `/partner/settlement`, and a
    one-click mock lobby with real Ed25519 `dct1` signing, so `npx drop-control doctor` reports
    `Result: READY` against it, **or**
  - **Live Drop Control instance (required for final acceptance):** a paired Drop Control tenant
    (`DC_TENANT_ID=partner:<slug>`, `DC_ROOT_SECRET`, origins) with a drop authored for your
    protected item ref and its checkout destination pointing at your checkout page. Run sections
    1–7 against the live instance before shipping to verify real pairing credentials, edge
    caching, and live lobby redirects.
- `npx drop-control doctor` (or `dc.healthCheck()`) passing with `Result: READY` (against the
  simulator during local dev, and against the live instance before shipping).

A pairing secret is bound to one deployment (staging vs production). If `doctor` answers
`unauthenticated` while the pull answers `unknown_tenant`, you are most likely pointing a staging
secret at the production origins — copy the credentials from the same shell you signed in to.

---

## 1. Confirm the unpaired baseline

1. Remove `DC_TENANT_ID` and `DC_ROOT_SECRET` and restart your app.
2. Load the storefront and complete a normal direct purchase.
3. Assert: no errors, no gating, normal buy buttons work identically to before integration.
4. Restore the pairing config and confirm `GET /admin/account` succeeds.

---

## 2. Protect one item with a live drop

Author a drop protecting one item (leave a second item unprotected) and take it live. Your
merchant does this in Drop Control's shell — your app builds no drop authoring:
- small participant limit and allocation of a few units
- generous claim window
- **checkout destination** set to your checkout page (e.g. `http://127.0.0.1:8790/checkout.html`).
  A partner drop refuses to start without it: a claimed shopper must never be stranded.
- publish the drop's verification material so the storefront can verify admissions offline

Open the lobby, publish verification material, and start the drop.

---

## 3. Storefront follows the pull and blocks direct purchase

Reload your storefront.

Assert:
- the protected item shows its drop phase (`live`) and an "Enter the drop" link pointing to
  `item.entryUrl` verbatim
- `verification` is present for the drop and lists your item ref
- **every direct purchase path** for the protected item is refused on the server (including
  secondary buy pages or direct `POST` requests without an admission token)
- the unrelated unprotected item still renders its normal buy button and completes direct
  purchase normally

---

## 4. Shopper enters, queues, and claims

Click the storefront's "Enter the drop" link. Complete the lobby queue and claim the item until
the lobby confirms the hold.

---

## 5. Admission reaches your checkout via `#token=`

Click continue to checkout in the lobby.

Assert:
- the browser lands on your checkout page
- the admission arrives in the **URL fragment** as `#token=dct1.<payload>.<signature>` (never in
  the query string)
- your checkout script extracts the token and scrubs `#token=...` from the URL bar via
  `history.replaceState`
- the checkout page displays the right item even if `returnUrl` has no `?plan=` / `?sku=` query
  parameter
- the raw token does not appear in server access logs, console output, or analytics

---

## 6. Offline verification, idempotency, and settlement

Submit checkout with your normal buyer fields (e.g. email).

Assert on the server:
- signature verifies offline against the cached public key (zero calls to Drop Control during
  verification)
- verified `tenant` equals `DC_TENANT_ID`
- verified `itemRef` is in `verification.items` and maps to your catalog item
- verified `quantity` matches what you grant
- the purchase is recorded and settlement posts to `POST /partner/settlement` with the
  `settlement` purpose key, returning `converted`
- **replay check:** submitting the same admission a second time returns the original purchase
  without creating a duplicate
- **rejection checks:** a foreign-tenant token and a hand-tampered token are both refused

Optional resilience check (recommended):
- temporarily make Drop Control unreachable after the cache has populated; confirm direct
  purchases are refused (fail closed) while a shopper holding a valid admission for the cached
  drop can still complete checkout (fail open), with settlement recorded as pending/unreported.

---

## 7. Ending the drop restores normal selling

End the drop in Drop Control. Allow up to 60–90 seconds for edge + server cache TTL.

Assert:
- the item disappears from `GET /partner/{slug}/protection`
- the storefront restores the normal buy button
- direct purchase works again

---

## Symptom-to-cause troubleshooting

| Symptom | Likely cause |
|---|---|
| Protected item still sells directly | Missing or bypassed `canBuyDirectly` guard on one of the purchase endpoints |
| Checkout says "no admission attached" | Reading `location.search` instead of `location.hash` (`#token=...`) |
| Checkout says "choose an item first" after redirect | `returnUrl` has no `?plan=`/`?sku=` param and checkout didn't resolve item from the token |
| Admission refused as `malformed` | Token decoder field order, length limits, or non-canonical base64url |
| Admission refused as `signature_invalid` | Wrong public key, signing base64url string instead of raw payload bytes, or bad SPKI decode |
| Settlement returns `401` | Wrong credential derivation (or sent `admin` key instead of `settlement` key) |
| Valid shopper blocked during Drop Control outage | Cache evicted `items`/`verification` on failed TTL refresh instead of retaining stale verifiers |
| Withdrawal never appears after ending drop | Edge (60 s) + server (30 s) cache TTL — wait ~90 s before debugging |
