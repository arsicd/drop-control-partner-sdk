# Changelog

All notable changes to `@drop-control/partner` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The partner HTTP and token contract is
pinned separately as **Partner Contract v1 (2026-11-23)** in `spec/PROTOCOL.md`; a package minor
release never changes it.

## [Unreleased]

## [0.3.0] - 2026-11-28

### Changed
- `examples/minimal-storefront/` is replaced by `examples/storefront/` — a fuller reference
  storefront (subscription plans, a settlement outbox that retries failed reports with exponential
  backoff, and a 14-case simulator suite) that is its own npm project depending on the published
  package. The `README.md` example link points there.

### Fixed
- `drop-control --version`, `--help` and the `dev`/`doctor` banner report the real package version.
  `src/cli.ts` carried a hard-coded `0.1.0` string, so the published `0.2.0` announces itself as
  `0.1.0`. The version is now read from `package.json` at runtime.

## [0.2.0] - 2026-11-28

Published at `16:23Z`, ten minutes after `0.1.0`, before `0.2.0` had a changelog section — these
notes were reconstructed from the npm tarball and its `gitHead` (`ddf732a`).

### Added
- First npm publish of `@drop-control/partner`.
- `examples/minimal-storefront/` — a complete, zero-dependency storefront wiring all five
  integration steps, including a `/api/checkout/preview` endpoint that resolves the admitted item
  when the lobby's return URL carries no `?item=` query parameter. Covered by
  `test/minimal-example.test.ts` against the local simulator.
- The local simulator serves the complete partner contract — `/admin/account`,
  `/partner/{slug}/protection`, `/partner/settlement` — plus simulated `503` outages, so
  `npx drop-control doctor` reports `Result: READY` against it. The README says so; the pre-release
  documentation had described the simulator as lacking `/admin/account`, so `doctor` was expected
  to fail against it.

### Changed
- Runtime imports use explicit `.js` specifiers (`./config.js`) instead of `.ts`, and the build no
  longer sets `rewriteRelativeImportExtensions`, so the emitted `dist/*.js` and `dist/*.d.ts` are
  consumable by TypeScript 5.x consumers using `moduleResolution: node16`/`nodenext` — the `0.1.0`
  output broke them. `test/dist-smoke.test.ts` fails if a `.ts` relative specifier reappears in
  `dist/`.
- Blank or whitespace-only `DC_ADMIN_ORIGIN`/`DC_SHOPPER_ORIGIN` fall back to their default origins
  instead of resolving to an empty string.
- The CLI and `doctor`/`dev` output, plus `README.md` and `PROTOCOL.md`, describe the simulator
  consistently with its behaviour; the acceptance walkthrough is now a local-first loop that
  reserves the live instance for final acceptance.
- `README.md` gained the serverless section — keep one `DropControl` instance at module scope where
  `env` arrives per request (such as Cloudflare Workers) so the protection cache keeps its TTL and
  stale-outage behaviour — and both `README.md` and `PROTOCOL.md` explain the drop-ended-mid-checkout
  case: an ended drop leaves the protection pull, so a legitimate admission can resolve as
  `drop_not_found`; re-check `canBuyDirectly(itemRef)` and continue as a normal purchase once the
  item is unprotected.
- The simulator control panel builds its settlement table with DOM APIs instead of `innerHTML`.
- Dev dependencies: TypeScript `^7.0.2`, vitest `^4.1.12`. `npm test` is `vitest run` on every
  supported Node version and `pretest` builds `dist` first.

### Known issues in this release
- The CLI reports `drop-control v0.1.0` for `--version`, `--help`, `dev` and `doctor` (fixed in
  `Unreleased`). The `0.2.0` tarball cannot be changed; pin `0.2.0` only if that matters.

## [0.1.0] - 2026-11-28

### Added
- Initial npm publish at `12:06Z`, superseded the same day. Install `0.2.0` or later.
- Server facade (`createDropControl`), browser `#token` hand-off helper, offline `dct1` verifier,
  protection pull with stale-cache outage handling, idempotent settlement, and the `doctor`/`dev`
  CLI with the local contract simulator.
- `spec/` (`PROTOCOL.md`, `openapi.yaml`, `conformance.json`) and the `drop-control-integration`
  agent skill.
