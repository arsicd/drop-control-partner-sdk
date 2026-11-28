# Changelog

All notable changes to `@drop-control/partner` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The partner HTTP and token contract is
pinned separately as **Partner Contract v1 (2026-11-23)** in `spec/PROTOCOL.md`; a package minor
release never changes it.

## [Unreleased]

### Added
- MIT `LICENSE`; `license` field set to `MIT`.
- `CHANGELOG.md`, `repository`/`homepage`/`bugs` metadata, and `publishConfig.access: public` ahead of the first npm publish.

### Changed
- `DC_ADMIN_ORIGIN` and `DC_SHOPPER_ORIGIN` now default to the Drop Control production origins
  (`https://dropmvp-admin-production.workflows.win` and `https://dropmvp-shop-production.workflows.win`)
  in `configFromEnv`, `openapi.yaml`, and `PROTOCOL.md`. In production only `DC_TENANT_ID` and
  `DC_ROOT_SECRET` need to be set; `npx drop-control dev` still overrides both origins to the local
  simulator.
