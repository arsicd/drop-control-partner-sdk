import { AccountClient } from "./account.ts";
import { purposeCredential, rootSecretFromWire } from "./credentials.ts";
import {
  configFromEnv,
  type ConfigProblem,
  type ConfigResult,
  type EnvLike,
  type PartnerConfig,
} from "./config.ts";
import { ProtectionClient } from "./protection.ts";
import { SettlementClient } from "./settlement.ts";

export { base64urlDecode, base64urlEncode } from "./base64url.ts";
export { purposeCredential, rootSecretFromWire, type Purpose } from "./credentials.ts";
export {
  ADMISSION_TOKEN_PREFIX,
  decodeUnverified,
  verifyAdmission,
  type AdmissionFields,
  type AdmissionRejection,
  type AdmissionResult,
} from "./admission.ts";
export {
  configFromEnv,
  isUnpairedEnv,
  type ConfigProblem,
  type ConfigResult,
  type EnvLike,
  type PartnerConfig,
} from "./config.ts";
export {
  AccountClient,
  type AccountInfo,
  type AccountSource,
  type AccountUsage,
  type DropSlots,
  type HealthCheckFailure,
  type HealthCheckResult,
} from "./account.ts";
export {
  itemForDrop,
  ProtectionCache,
  ProtectionClient,
  type CachedProtection,
  type DropPhase,
  type ProtectionCacheOptions,
  type ProtectionFailureReason,
  type ProtectionItem,
  type ProtectionRead,
  type ProtectionSource,
  type ProtectionVerification,
} from "./protection.ts";
export {
  SettlementClient,
  type SettlementEventAck,
  type SettlementFailure,
  type SettlementKind,
  type SettlementResult,
  type SettlementSource,
  type TokenOutcome,
  type TokenOutcomeCode,
} from "./settlement.ts";
export {
  createDropControl,
  DropControl,
  type DirectPurchaseDecision,
  type DropControlOptions,
  type DropControlStatus,
  type StorefrontProtection,
  type VerifiedAdmissionRejection,
  type VerifiedAdmissionResult,
  type VerifyAdmissionOptions,
} from "./drop-control.ts";

export type PartnerClients = {
  config: PartnerConfig;
  account: AccountClient;
  protection: ProtectionClient;
  settlement: SettlementClient;
};

export type ClientsResult =
  | { ok: true; clients: PartnerClients }
  | { ok: false; code: ConfigProblem; error: string };

export async function createPartnerClients(
  env: EnvLike,
  options: { fetch?: typeof fetch; defaults?: { adminOrigin?: string; shopperOrigin?: string } } = {},
): Promise<ClientsResult> {
  const parsed: ConfigResult = configFromEnv(env, options.defaults);
  if (!parsed.ok) return parsed;
  const config = parsed.config;
  const root = rootSecretFromWire(config.rootSecret);
  if (root === null) {
    return { ok: false, code: "bad_secret", error: "DC_ROOT_SECRET is not a valid pairing secret" };
  }
  const [adminCredential, settlementCredential] = await Promise.all([
    purposeCredential(root, "admin", config.tenantId),
    purposeCredential(root, "settlement", config.tenantId),
  ]);
  return {
    ok: true,
    clients: {
      config,
      account: new AccountClient({
        adminOrigin: config.adminOrigin,
        credential: async () => adminCredential,
        fetch: options.fetch,
      }),
      protection: new ProtectionClient({
        shopperOrigin: config.shopperOrigin,
        slug: config.slug,
        fetch: options.fetch,
      }),
      settlement: new SettlementClient({
        adminOrigin: config.adminOrigin,
        slug: config.slug,
        credential: async () => settlementCredential,
        fetch: options.fetch,
      }),
    },
  };
}
