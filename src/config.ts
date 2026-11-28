import { rootSecretFromWire } from "./credentials.js";

export type EnvLike = Record<string, string | undefined>;

export type PartnerConfig = {
  tenantId: string;
  slug: string;
  adminOrigin: string;
  shopperOrigin: string;
  rootSecret: string;
};

export type ConfigProblem = "missing" | "bad_tenant" | "bad_secret";

export type ConfigResult =
  | { ok: true; config: PartnerConfig }
  | { ok: false; code: ConfigProblem; error: string };

const TENANT_PREFIX = "partner:";
const PRODUCTION_ADMIN_ORIGIN = "https://dropmvp-admin-production.workflows.win";
const PRODUCTION_SHOPPER_ORIGIN = "https://dropmvp-shop-production.workflows.win";
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function isUnpairedEnv(env: EnvLike): boolean {
  const tenantId = env.DC_TENANT_ID?.trim() ?? "";
  const rootSecret = env.DC_ROOT_SECRET?.trim() ?? "";
  return tenantId === "" && rootSecret === "";
}

export function configFromEnv(
  env: EnvLike,
  defaults: { adminOrigin?: string; shopperOrigin?: string } = {},
): ConfigResult {
  const tenantId = env.DC_TENANT_ID?.trim();
  const rootSecret = env.DC_ROOT_SECRET?.trim();
  if (tenantId === undefined || rootSecret === undefined || tenantId === "" || rootSecret === "") {
    return {
      ok: false,
      code: "missing",
      error: "DC_TENANT_ID and DC_ROOT_SECRET are required",
    };
  }
  if (!tenantId.startsWith(TENANT_PREFIX) || tenantId.length === TENANT_PREFIX.length) {
    return {
      ok: false,
      code: "bad_tenant",
      error: "DC_TENANT_ID must be a partner tenant (partner:<slug>)",
    };
  }
  const slug = tenantId.slice(TENANT_PREFIX.length);
  if (!SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      code: "bad_tenant",
      error: "DC_TENANT_ID slug must be 1-64 lowercase alphanumeric or hyphen characters",
    };
  }
  if (rootSecretFromWire(rootSecret) === null) {
    return {
      ok: false,
      code: "bad_secret",
      error: "DC_ROOT_SECRET is not a valid pairing secret",
    };
  }
  const rawAdminOrigin = env.DC_ADMIN_ORIGIN?.trim() || defaults.adminOrigin?.trim() || PRODUCTION_ADMIN_ORIGIN;
  const rawShopperOrigin = env.DC_SHOPPER_ORIGIN?.trim() || defaults.shopperOrigin?.trim() || PRODUCTION_SHOPPER_ORIGIN;
  return {
    ok: true,
    config: {
      tenantId,
      slug,
      adminOrigin: rawAdminOrigin.replace(/\/+$/, ""),
      shopperOrigin: rawShopperOrigin.replace(/\/+$/, ""),
      rootSecret,
    },
  };
}
