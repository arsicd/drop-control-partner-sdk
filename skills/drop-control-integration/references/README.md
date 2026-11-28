# Reference material

Bundled from `spec/` (Drop Control Partner Contract v1, pinned 2026-11-23).

Where this bundle and a live Drop Control deployment ever disagree, the live deployment wins —
check it before assuming your integration is wrong.

## `spec/`

- **`PROTOCOL.md`** — Normative non-HTTP protocol specification: strict base64url, HMAC-SHA256
  purpose-key derivation, `dct1` binary admission token layout, Ed25519 SPKI verification,
  `#token=` checkout handoff, and the fail-closed/fail-open caching truth table.
- **`openapi.yaml`** — OpenAPI 3.1.0 specification for the 3 partner HTTP endpoints
  (`GET /admin/account`, `GET /partner/{slug}/protection`, `POST /partner/settlement`).
- **`conformance.json`** — Machine-verifiable test vectors covering `base64url`, `credentials`
  (`admin` and `settlement` purpose keys), and `admission` (`dct1` verification and unverified
  decoding). Every non-JS/TS implementation must pass every vector before storefront wiring.

For TypeScript / JavaScript backends, use the `@drop-control/partner` package instead of
reimplementing the protocol from scratch.

## `e2e/`

- **`acceptance-walkthrough.md`** — End-to-end browser acceptance run and symptom-to-cause
  troubleshooting table. Reproduce the steps against your own storefront in a real browser.
