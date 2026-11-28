# Drop Control Partner Protocol Specification (v1)

> **Contract v1 — pinned 2026-11-23.**
> HTTP routes and JSON schemas live in [`openapi.yaml`](./openapi.yaml).
> Machine-verifiable test vectors live in [`conformance.json`](./conformance.json).
> This document specifies the non-HTTP parts of the contract: strict base64url, purpose-key derivation, the `dct1` binary admission token format, Ed25519 offline verification, browser checkout handoff, and failure-mode semantics.

---

## 1. Configuration & Pairing

A paired partner backend holds four server-side environment values:

| Variable | Required | Format / Default |
|---|---|---|
| `DC_TENANT_ID` | Yes (when paired) | `partner:<slug>` where `<slug>` matches `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` |
| `DC_ROOT_SECRET` | Yes (when paired) | 32 raw bytes encoded as unpadded base64url (43 characters) |
| `DC_ADMIN_ORIGIN` | No | Admin API origin, trailing slashes stripped (default: `https://dropmvp-admin-production.workflows.win`; `npx drop-control dev` overrides it to the local simulator) |
| `DC_SHOPPER_ORIGIN` | No | Shopper/lobby origin, trailing slashes stripped (default: `https://dropmvp-shop-production.workflows.win`; `npx drop-control dev` overrides it to the local simulator) |

- **Keep `DC_ROOT_SECRET` server-side only.** Never expose it to browsers, mobile clients, or logs.
- **Unpaired baseline:** If neither `DC_TENANT_ID` nor `DC_ROOT_SECRET` is set, the application runs as a normal storefront with no gating.
- **Misconfigured state:** If only one of `DC_TENANT_ID` / `DC_ROOT_SECRET` is set, or either fails format validation, fail closed — do not silently treat a broken pairing as unprotected.
- **Health check:** Call `GET {DC_ADMIN_ORIGIN}/admin/account` with the derived `admin` credential (`Authorization: Bearer dck1_...`).

---

## 2. Strict Base64url Encoding (RFC 4648 §5)

All binary wire values (`DC_ROOT_SECRET`, derived credentials, `dct1` payload, `dct1` signature, and Ed25519 SPKI public keys) use **strict, unpadded base64url**:

- Alphabet: `A-Z`, `a-z`, `0-9`, `-`, `_` (`^[A-Za-z0-9_-]*$`).
- No `=` padding characters are allowed on input or output.
- `length % 4 === 1` is invalid.
- **Canonical trailing bits are enforced on decode:**
  - If `length % 4 === 2`, the low 4 bits of the last 6-bit symbol MUST be `0` (`(index & 0x0f) === 0`).
  - If `length % 4 === 3`, the low 2 bits of the last 6-bit symbol MUST be `0` (`(index & 0x03) === 0`).

Non-canonical inputs MUST be rejected.

---

## 3. Purpose-Key Derivation

Never send `DC_ROOT_SECRET` on the wire. Derive purpose-scoped credentials in memory:

```text
rootBytes  = base64url_decode(DC_ROOT_SECRET)         // must be exactly 32 bytes
message    = utf8("drop-control/purpose-key/v1/" + purpose + "/" + tenantId)
mac        = HMAC-SHA256(key = rootBytes, data = message)
credential = "dck1_" + base64url_encode(mac)          // 5 + 43 = 48 characters
```

Partner backends derive two purposes:

| Purpose | Used on | Header |
|---|---|---|
| `admin` | `GET {DC_ADMIN_ORIGIN}/admin/account` | `Authorization: Bearer dck1_<mac>` |
| `settlement` | `POST {DC_ADMIN_ORIGIN}/partner/settlement` | `Authorization: Bearer dck1_<mac>` |

The two credentials are strictly isolated: the `admin` key is refused on `/partner/settlement`, and the `settlement` key is refused on `/admin/*`.

---

## 4. `dct1` Admission Token Format & Offline Verification

### 4.1 Wire Framing

```text
dct1.<payload_b64url>.<signature_b64url>
```

1. Split on `.` — there MUST be exactly 3 segments (otherwise `malformed`).
2. Segment 0 MUST equal `"dct1"` (otherwise `unsupported_format`).
3. Decode segments 1 and 2 with strict base64url (if either fails → `malformed`).

### 4.2 Binary Payload Layout

All multi-byte integers are **unsigned big-endian**. Strings are length-prefixed (`u16` byte length followed by UTF-8 bytes), validated with **fatal UTF-8 decoding** (invalid UTF-8 sequences → `malformed`), and MUST have `1 <= byteLength <= maxBytes` (length `0` or `> maxBytes` → `field_out_of_range`).

| Order | Field | Wire Type | Constraints / Error Code |
|---:|---|---|---|
| 1 | `version` | `u8` | Must be `1` (else `unsupported_version`) |
| 2 | `purpose` | `u8` | Must be `1` (admission token); any other value → `purpose_mismatch` |
| 3 | `alg` | `u8` | Must be `2` (Ed25519); any other value → `alg_mismatch` |
| 4 | `tenant` | `u16 + utf8` | `1..128` bytes |
| 5 | `drop` | `u16 + utf8` | `1..128` bytes |
| 6 | `itemRef` | `u16 + utf8` | `1..128` bytes |
| 7 | `quantity` | `u32` | Checked after full parse: `1 <= quantity <= 1_000_000` (else `field_out_of_range`) |
| 8 | `tokenId` | `u16 + utf8` | `1..64` bytes |
| 9 | `issuedAt` | `u32` | Unix timestamp in seconds |
| 10 | `buyerPresent` | `u8` | Must be `0` or `1` (else `malformed`) |
| 11 | `buyerId` | `u16 + utf8` (only if `buyerPresent == 1`) | `1..64` bytes; `null` when `buyerPresent == 0` |

- **Exact length check:** After reading the final field, `offset` MUST equal `payload.length`. Any trailing bytes → `malformed`.
- **Signature length:** For Ed25519 (`alg = 2`), `signature.length` MUST be exactly `64` bytes (else `malformed`).

### 4.3 Ed25519 Public Key & Signature Verification

- `verification.publicKey` from the protection pull is a strict base64url-encoded **44-byte** ASN.1 DER SubjectPublicKeyInfo (SPKI) key.
- Its first 12 bytes MUST equal the Ed25519 SPKI prefix:
  ```hex
  30 2a 30 05 06 03 2b 65 70 03 21 00
  ```
  The remaining 32 bytes are the raw Ed25519 public key (useful for crypto libraries that take raw 32-byte Ed25519 keys instead of SPKI DER).
- Verify Ed25519 over the **raw decoded `payload` bytes** (not the base64url string, and not `dct1.<payload>`).
- If key validation or signature verification fails → `signature_invalid`.

### 4.4 Mandatory Verification Sequence at Checkout

Never trust decoded fields before verifying the signature:

1. **Locate (unverified):** Decode `tenant` and `drop` unverified solely to look up the drop's `verification` entry. Reject immediately if `tenant !== DC_TENANT_ID`.
2. **Resolve verifier:** Look up `drop` in your cached protection map (using either fresh or stale cached material). On a cache miss, perform one forced pull of `GET /partner/{slug}/protection`. If still absent or missing `verification`, fail closed.
   - *Drop ended mid-checkout:* Because ended drops disappear from `GET /partner/{slug}/protection`, a shopper who claimed shortly before a drop ended may arrive at checkout after the drop is no longer listed (`drop_not_found`). If your checkout knows the requested `itemRef`, you may re-check direct-purchase eligibility (`canBuyDirectly`) and proceed as a normal purchase once the item is unprotected.
3. **Verify signature offline:** Run Ed25519 verification against `verification.publicKey`. No network call to Drop Control is made here.
4. **Authorize on verified fields:**
   - `verified.tenant === DC_TENANT_ID`
   - `verified.itemRef` is a key in `verification.items` AND matches an item your storefront sells (and if the shopper selected an item in checkout, matches it)
   - `verified.quantity` matches the authorized quantity your checkout grants
5. **Idempotent grant:** Key your grant/order record by `verified.tokenId`. A duplicate submission MUST return the existing grant rather than creating a second one.

---

## 5. Storefront Protection, Caching & Failure-Mode Truth Table

Pull `GET {DC_SHOPPER_ORIGIN}/partner/{slug}/protection` and cache it server-side (recommended TTL: **30 seconds**; the edge caches it for 60 s). In serverless runtimes where `env` is passed per request (such as Cloudflare Workers), keep the cache/client instance at module scope across requests on the isolate rather than constructing a fresh empty cache per request.

**Critical caching rule:** When a TTL refresh fails (network error, `503`, or non-`200`), **do not discard previously cached `items` / `verification` keys**. Transition the cache to a `stale` state so that:
- Direct purchases **fail closed** (you do not know if a new drop started during the outage).
- Shoppers who already hold a valid admission for a previously cached drop **fail open** (their token still verifies offline).

| App State | Storefront Display | Direct Purchase (`POST`) | Checkout with Valid Admission |
|---|---|---|---|
| **Unpaired** (no env config) | Normal buy buttons | **Allowed** | N/A |
| **Misconfigured** (partial/invalid env) | Degraded / unavailable | **Refused** (fail closed) | **Refused** |
| **Paired, Fresh (`ready`)** — item absent | Normal buy button | **Allowed** | Refused (drop not published) |
| **Paired, Fresh (`ready`)** — item present | Drop badge + verbatim `entryUrl` link | **Refused** (`protected`) | **Allowed** (verified offline) |
| **Paired, Outage (`stale`, cached before)** | Protected items keep drop link; others show unavailable | **Refused** (fail closed) | **Allowed** for cached drops (fail open) |
| **Paired, Outage (`unavailable`, cold start)** | Unavailable state | **Refused** (fail closed) | **Refused** (no public key cached) |

Drop phases returned in `item.state`:
- `scheduled` — drop is published and upcoming; link shoppers to `entryUrl` (the lobby shows the countdown/waitlist).
- `lobby` — lobby is open for joining; link shoppers to `entryUrl`.
- `live` — drop is actively admitting and claiming; link shoppers to `entryUrl`.
- `paused` — drop is temporarily paused; keep direct purchase blocked and link to `entryUrl` (or show paused notice with link).
- *(ended)* — ended drops disappear from the pull (within the cache window), restoring normal direct purchase automatically.

---

## 6. Browser Checkout Handoff (`#token=`)

When a shopper claims an item in the Drop Control lobby, Drop Control redirects their browser to the merchant-configured `returnUrl` with the admission in the **URL fragment**:

```text
{returnUrl}#token=dct1.<payload>.<signature>
```

- The token travels in the fragment (`location.hash`), never in the query string, so it is not sent to HTTP access logs or `Referer` headers.
- Read it on the checkout page with `new URLSearchParams(location.hash.slice(1)).get("token")` and confirm it starts with `dct1.`.
- **Scrub the fragment immediately** after reading it in memory (`history.replaceState(null, "", location.pathname + location.search)`) so the bearer token is not left in browser history, screenshots, or third-party scripts.
- Never log the raw admission token to analytics, telemetry, console logs, or error trackers.
- **Resolving item context:** A merchant's `returnUrl` (e.g. `https://shop.example/checkout`) may not include a `?plan=` or `?sku=` query parameter — especially for multi-item drops. Your checkout page can send the token to a server-side preview/verify endpoint (which runs offline verification and returns the verified `itemRef`, `quantity`, and matching catalog item) so the checkout form displays the right item before final submission.

---

## 7. Settlement Reporting

After creating (or withdrawing) a grant, report the outcome from your server to `POST {DC_ADMIN_ORIGIN}/partner/settlement` with the `settlement` purpose key:

- **`converted`**: The shopper received the grant (terminal).
- **`released`**: You withdrew/cancelled the grant before fulfilment so the claim returns to the drop. (Cannot reverse an already `converted` admission — returns `already_settled`.)
- **Idempotency:** Use a stable `eventId` derived from your own record (e.g. `converted-<tokenId>` or your order ID). Re-sending the same `eventId` is safe.
- **Non-blocking:** Settlement is a report, not a checkout gate. Never fail or roll back a valid shopper purchase if Drop Control is temporarily unreachable.
- **Retry policy:**
  - Retry on network errors and HTTP `503` (bounded backoff inline, plus durable outbox/background retry if your app has persistence).
  - Never retry HTTP `400` or `401`.
- **Per-token outcomes:** `converted`, `released`, `replay`, `late_payment` (your grant still stands; drop hold had already lapsed), `already_settled`, `unknown_token`. Record the outcome as data rather than treating `late_payment` or `replay` as fatal errors.
