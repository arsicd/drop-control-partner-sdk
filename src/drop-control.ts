import { AccountClient, type HealthCheckResult } from "./account.ts";
import {
  decodeUnverified,
  verifyAdmission as verifyAdmissionRaw,
  type AdmissionFields,
  type AdmissionRejection,
} from "./admission.ts";
import {
  configFromEnv,
  isUnpairedEnv,
  type ConfigProblem,
  type EnvLike,
  type PartnerConfig,
} from "./config.ts";
import { purposeCredential, rootSecretFromWire } from "./credentials.ts";
import {
  itemForDrop,
  ProtectionCache,
  ProtectionClient,
  type CachedProtection,
  type ProtectionFailureReason,
  type ProtectionItem,
} from "./protection.ts";
import {
  SettlementClient,
  type SettlementKind,
  type SettlementResult,
} from "./settlement.ts";

export type DropControlStatus = "unpaired" | "paired" | "misconfigured";

export type DropControlOptions = {
  fetch?: typeof fetch;
  defaults?: { adminOrigin?: string; shopperOrigin?: string };
  cacheTtlMs?: number;
  now?: () => number;
};

export type StorefrontProtection =
  | { mode: "unpaired"; items: Record<string, never> }
  | { mode: "misconfigured"; code: ConfigProblem; error: string }
  | { mode: "ready"; items: Record<string, ProtectionItem>; fetchedAt: number }
  | {
      mode: "stale";
      items: Record<string, ProtectionItem>;
      fetchedAt: number;
      reason: ProtectionFailureReason;
    }
  | { mode: "unavailable"; reason: ProtectionFailureReason };

export type DirectPurchaseDecision =
  | { allowed: true; reason: "unpaired" | "unprotected" }
  | { allowed: false; reason: "protected"; item: ProtectionItem }
  | { allowed: false; reason: "protection_unavailable"; detail: ProtectionFailureReason }
  | { allowed: false; reason: "misconfigured"; detail: string };

export type VerifyAdmissionOptions = {
  expectedItemRef?: string;
  expectedQuantity?: number;
};

export type VerifiedAdmissionRejection =
  | AdmissionRejection
  | "unpaired"
  | "misconfigured"
  | "wrong_tenant"
  | "drop_not_found"
  | "verifier_missing"
  | "verifier_unavailable"
  | "item_not_in_drop"
  | "item_mismatch"
  | "quantity_mismatch";

export type VerifiedAdmissionResult =
  | { ok: true; admission: AdmissionFields; drop: ProtectionItem }
  | { ok: false; reason: VerifiedAdmissionRejection; error: string };

export class DropControl {
  readonly status: DropControlStatus;
  readonly config: PartnerConfig | null;
  readonly configError: { code: ConfigProblem; error: string } | null;
  readonly account: AccountClient | null;
  readonly protection: ProtectionClient | null;
  readonly protectionCache: ProtectionCache | null;
  readonly settlement: SettlementClient | null;

  constructor(env: EnvLike, options: DropControlOptions = {}) {
    if (isUnpairedEnv(env)) {
      this.status = "unpaired";
      this.config = null;
      this.configError = null;
      this.account = null;
      this.protection = null;
      this.protectionCache = null;
      this.settlement = null;
      return;
    }

    const parsed = configFromEnv(env, options.defaults);
    if (!parsed.ok) {
      this.status = "misconfigured";
      this.config = null;
      this.configError = { code: parsed.code, error: parsed.error };
      this.account = null;
      this.protection = null;
      this.protectionCache = null;
      this.settlement = null;
      return;
    }

    const config = parsed.config;
    const root = rootSecretFromWire(config.rootSecret)!;

    let adminCredPromise: Promise<string> | null = null;
    const adminCredential = (): Promise<string> => {
      adminCredPromise ??= purposeCredential(root, "admin", config.tenantId);
      return adminCredPromise;
    };

    let settlementCredPromise: Promise<string> | null = null;
    const settlementCredential = (): Promise<string> => {
      settlementCredPromise ??= purposeCredential(root, "settlement", config.tenantId);
      return settlementCredPromise;
    };

    this.status = "paired";
    this.config = config;
    this.configError = null;
    this.account = new AccountClient({
      adminOrigin: config.adminOrigin,
      credential: adminCredential,
      fetch: options.fetch,
    });
    this.protection = new ProtectionClient({
      shopperOrigin: config.shopperOrigin,
      slug: config.slug,
      fetch: options.fetch,
    });
    this.protectionCache = new ProtectionCache(this.protection, {
      ttlMs: options.cacheTtlMs,
      now: options.now,
    });
    this.settlement = new SettlementClient({
      adminOrigin: config.adminOrigin,
      slug: config.slug,
      credential: settlementCredential,
      fetch: options.fetch,
    });
  }

  get isPaired(): boolean {
    return this.status === "paired";
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (this.status === "unpaired") {
      return { ok: false, reason: "unpaired", status: 0, error: "drop-control is not paired" };
    }
    if (this.status === "misconfigured" || this.account === null) {
      return {
        ok: false,
        reason: "misconfigured",
        status: 0,
        error: this.configError?.error ?? "drop-control configuration is invalid",
      };
    }
    return this.account.getAccount();
  }

  async getProtection(options: { force?: boolean } = {}): Promise<StorefrontProtection> {
    if (this.status === "unpaired") {
      return { mode: "unpaired", items: {} };
    }
    if (this.status === "misconfigured" || this.protectionCache === null) {
      return {
        mode: "misconfigured",
        code: this.configError?.code ?? "missing",
        error: this.configError?.error ?? "drop-control configuration is invalid",
      };
    }
    const cached: CachedProtection = await this.protectionCache.read(options.force === true);
    if (cached.kind === "ready") {
      return { mode: "ready", items: cached.items, fetchedAt: cached.fetchedAt };
    }
    if (cached.kind === "stale") {
      return {
        mode: "stale",
        items: cached.items,
        fetchedAt: cached.fetchedAt,
        reason: cached.reason,
      };
    }
    return { mode: "unavailable", reason: cached.reason };
  }

  async canBuyDirectly(
    itemRef: string,
    options: { force?: boolean } = {},
  ): Promise<DirectPurchaseDecision> {
    const protection = await this.getProtection(options);
    if (protection.mode === "unpaired") {
      return { allowed: true, reason: "unpaired" };
    }
    if (protection.mode === "misconfigured") {
      return { allowed: false, reason: "misconfigured", detail: protection.error };
    }
    if (protection.mode === "unavailable") {
      return { allowed: false, reason: "protection_unavailable", detail: protection.reason };
    }
    const item = protection.items[itemRef];
    if (item !== undefined) {
      return { allowed: false, reason: "protected", item };
    }
    if (protection.mode === "stale") {
      return { allowed: false, reason: "protection_unavailable", detail: protection.reason };
    }
    return { allowed: true, reason: "unprotected" };
  }

  async verifyAdmission(
    token: string,
    options: VerifyAdmissionOptions = {},
  ): Promise<VerifiedAdmissionResult> {
    if (this.status === "unpaired") {
      return { ok: false, reason: "unpaired", error: "this storefront is not paired with drop-control" };
    }
    if (this.status === "misconfigured" || this.config === null || this.protectionCache === null) {
      return {
        ok: false,
        reason: "misconfigured",
        error: this.configError?.error ?? "drop-control configuration is invalid",
      };
    }

    // 1. Decode unverified fields solely to locate tenant and drop verifier.
    const unverified = decodeUnverified(token);
    if (unverified === null) {
      // Run raw verification with empty key so callers still receive the exact structural rejection reason.
      const structural = await verifyAdmissionRaw(token, "");
      const reason = structural.ok ? "malformed" : structural.reason;
      return { ok: false, reason, error: "admission token is invalid" };
    }

    if (unverified.tenant !== this.config.tenantId) {
      return {
        ok: false,
        reason: "wrong_tenant",
        error: "admission token belongs to a different tenant",
      };
    }

    // 2. Locate verifier in cache (ready OR stale), refreshing once on a cold miss.
    let items = this.protectionCache.cachedItems();
    let dropItem = items === null ? undefined : itemForDrop(items, unverified.drop);

    if (dropItem === undefined) {
      const refreshed = await this.protectionCache.read(true);
      if (refreshed.kind === "unavailable") {
        return refreshed.reason === "unknown_tenant"
          ? { ok: false, reason: "drop_not_found", error: "this drop is not active for your tenant" }
          : {
              ok: false,
              reason: "verifier_unavailable",
              error: "drop-control could not be reached to load verification material",
            };
      }
      items = refreshed.items;
      dropItem = itemForDrop(items, unverified.drop);
      if (dropItem === undefined) {
        return refreshed.kind === "stale"
          ? {
              ok: false,
              reason: "verifier_unavailable",
              error: "drop-control could not be reached to refresh verification material",
            }
          : { ok: false, reason: "drop_not_found", error: "this drop is not currently protected" };
      }
    }

    const verification = dropItem.verification;
    if (verification === undefined) {
      return {
        ok: false,
        reason: "verifier_missing",
        error: "no verification material is published for this drop",
      };
    }

    // 3. Verify the Ed25519 signature completely offline before authorizing any payload field.
    const verified = await verifyAdmissionRaw(token, verification.publicKey);
    if (!verified.ok) {
      return {
        ok: false,
        reason: verified.reason,
        error: "admission signature verification failed",
      };
    }

    // 4. Authorize strictly on verified fields.
    if (verified.fields.tenant !== this.config.tenantId) {
      return {
        ok: false,
        reason: "wrong_tenant",
        error: "admission token belongs to a different tenant",
      };
    }
    if (typeof verification.items[verified.fields.itemRef] !== "string") {
      return {
        ok: false,
        reason: "item_not_in_drop",
        error: "admitted item is not part of this drop",
      };
    }
    if (
      options.expectedItemRef !== undefined &&
      verified.fields.itemRef !== options.expectedItemRef
    ) {
      return {
        ok: false,
        reason: "item_mismatch",
        error: "admission is for a different item",
      };
    }
    if (
      options.expectedQuantity !== undefined &&
      verified.fields.quantity !== options.expectedQuantity
    ) {
      return {
        ok: false,
        reason: "quantity_mismatch",
        error: "admission quantity does not match checkout quantity",
      };
    }

    return { ok: true, admission: verified.fields, drop: dropItem };
  }

  async settle(
    input: { eventId: string; kind: SettlementKind; tokens: string[] },
    options?: { attempts?: number; delayMs?: number },
  ): Promise<SettlementResult> {
    if (this.settlement === null) {
      return { ok: false, reason: "unauthenticated", retryable: false };
    }
    return this.settlement.settle(input, options);
  }
}

export function createDropControl(
  env: EnvLike,
  options: DropControlOptions = {},
): DropControl {
  return new DropControl(env, options);
}
