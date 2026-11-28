import { configFromEnv, isUnpairedEnv, type EnvLike } from "./config.js";
import { purposeCredential, rootSecretFromWire } from "./credentials.js";
import { createDropControl } from "./drop-control.js";

export type DoctorCheckStatus = "pass" | "fail" | "warn";

export type DoctorCheck = {
  id: "config" | "credentials" | "admin_account" | "protection_pull";
  status: DoctorCheckStatus;
  summary: string;
  detail?: string;
  remediation?: string;
};

export type DoctorReport = {
  ok: boolean;
  tenantId: string | null;
  adminOrigin: string | null;
  shopperOrigin: string | null;
  checks: DoctorCheck[];
};

export type DoctorOptions = {
  fetch?: typeof fetch;
  defaults?: { adminOrigin?: string; shopperOrigin?: string };
};

/**
 * Parses a `.env` file into key/value pairs (supports comments, `export KEY=VAL`, and single/double quotes).
 */
export function parseEnvText(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Runs pairing and connectivity diagnostics against Drop Control (or a local simulator).
 * Never exposes `DC_ROOT_SECRET` or full derived credentials in its output.
 */
export async function runDoctor(
  env: EnvLike,
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  if (isUnpairedEnv(env)) {
    checks.push({
      id: "config",
      status: "fail",
      summary: "Drop Control is not configured (unpaired)",
      detail: "Neither DC_TENANT_ID nor DC_ROOT_SECRET is set.",
      remediation:
        "Copy DC_TENANT_ID and DC_ROOT_SECRET from your Drop Control pairing credentials, or run `drop-control dev` to start a local simulator.",
    });
    return {
      ok: false,
      tenantId: null,
      adminOrigin: null,
      shopperOrigin: null,
      checks,
    };
  }

  const parsed = configFromEnv(env, options.defaults);
  if (!parsed.ok) {
    checks.push({
      id: "config",
      status: "fail",
      summary: `Configuration invalid (${parsed.code})`,
      detail: parsed.error,
      remediation:
        parsed.code === "bad_tenant"
          ? "Set DC_TENANT_ID to `partner:<slug>` using lowercase letters, digits, and hyphens."
          : parsed.code === "bad_secret"
            ? "Copy DC_ROOT_SECRET verbatim from your Drop Control pairing credentials (43 unpadded base64url chars, 32 decoded bytes)."
            : "Set both DC_TENANT_ID and DC_ROOT_SECRET together.",
    });
    return {
      ok: false,
      tenantId: env.DC_TENANT_ID?.trim() ?? null,
      adminOrigin: env.DC_ADMIN_ORIGIN?.trim() ?? null,
      shopperOrigin: env.DC_SHOPPER_ORIGIN?.trim() ?? null,
      checks,
    };
  }

  const { config } = parsed;
  checks.push({
    id: "config",
    status: "pass",
    summary: `Config valid for ${config.tenantId}`,
    detail: `admin=${config.adminOrigin}, shopper=${config.shopperOrigin}`,
  });

  const root = rootSecretFromWire(config.rootSecret)!;
  const [adminCred, settlementCred] = await Promise.all([
    purposeCredential(root, "admin", config.tenantId),
    purposeCredential(root, "settlement", config.tenantId),
  ]);
  checks.push({
    id: "credentials",
    status: "pass",
    summary: "Derived admin and settlement purpose credentials",
    detail: `admin=${adminCred.slice(0, 10)}…, settlement=${settlementCred.slice(0, 10)}…`,
  });

  const dc = createDropControl(env, {
    fetch: options.fetch,
    defaults: options.defaults,
  });

  const health = await dc.healthCheck();
  if (health.ok) {
    const mismatch = health.account.tenantId !== config.tenantId;
    checks.push(
      mismatch
        ? {
            id: "admin_account",
            status: "fail",
            summary: "Admin health check tenant mismatch",
            detail: `Expected ${config.tenantId}, got ${health.account.tenantId}`,
            remediation: "Verify DC_TENANT_ID matches the root secret you copied.",
          }
        : {
            id: "admin_account",
            status: "pass",
            summary: `Admin health check passed (plan: ${health.account.plan})`,
            detail: `platform=${health.account.platform}, dropSlots=${health.account.dropSlots.used}/${health.account.dropSlots.limit}`,
          },
    );
  } else {
    checks.push({
      id: "admin_account",
      status: "fail",
      summary: `GET /admin/account failed (${health.reason})`,
      detail: health.error,
      remediation:
        health.reason === "unauthenticated"
          ? "Check that DC_ROOT_SECRET matches the active pairing secret for this tenant and that the tenant is active."
          : health.reason === "unreachable"
            ? `Ensure Drop Control admin origin (${config.adminOrigin}) is running and reachable.`
            : "Retry shortly or inspect Drop Control admin logs.",
    });
  }

  const protection = await dc.getProtection({ force: true });
  if (protection.mode === "ready") {
    const entries = Object.entries(protection.items);
    const missingVerifier = entries
      .filter(([, item]) => item.verification === undefined)
      .map(([ref]) => ref);
    if (missingVerifier.length > 0) {
      checks.push({
        id: "protection_pull",
        status: "warn",
        summary: `Protection pull reachable (${entries.length} protected item(s), ${missingVerifier.length} missing verifier)`,
        detail: `Missing published verification material for: ${missingVerifier.join(", ")}`,
        remediation:
          "Publish verification material for the drop in Drop Control before starting it.",
      });
    } else if (entries.length === 0) {
      checks.push({
        id: "protection_pull",
        status: "pass",
        summary: "Protection pull reachable (0 active protected items)",
        detail: "No published non-ended drops right now — storefront will show normal buy buttons.",
      });
    } else {
      const summaryItems = entries
        .map(([ref, item]) => `${ref} (${item.state}, drop=${item.drop})`)
        .join(", ");
      checks.push({
        id: "protection_pull",
        status: "pass",
        summary: `Protection pull reachable (${entries.length} active protected item(s))`,
        detail: summaryItems,
      });
    }
  } else if (protection.mode === "unavailable" || protection.mode === "stale") {
    checks.push({
      id: "protection_pull",
      status: "fail",
      summary: `GET /partner/${config.slug}/protection failed (${protection.reason})`,
      remediation:
        protection.reason === "unknown_tenant"
          ? `Shopper origin (${config.shopperOrigin}) does not recognize slug "${config.slug}". Check DC_TENANT_ID and DC_SHOPPER_ORIGIN.`
          : protection.reason === "unreachable"
            ? `Ensure Drop Control shopper origin (${config.shopperOrigin}) is running and reachable.`
            : "Drop Control protection endpoint is temporarily unavailable (503). Retry shortly or check Drop Control status.",
    });
  } else {
    checks.push({
      id: "protection_pull",
      status: "fail",
      summary: `Protection pull could not run (${protection.mode})`,
    });
  }

  const ok = checks.every((check) => check.status !== "fail");
  return {
    ok,
    tenantId: config.tenantId,
    adminOrigin: config.adminOrigin,
    shopperOrigin: config.shopperOrigin,
    checks,
  };
}

/**
 * Formats a `DoctorReport` as a concise, human-readable terminal checklist.
 */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push("Drop Control Doctor");
  lines.push("===================");
  for (const check of report.checks) {
    const badge =
      check.status === "pass" ? "[PASS]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`${badge} ${check.id}: ${check.summary}`);
    if (check.detail) lines.push(`       ${check.detail}`);
    if (check.remediation) lines.push(`       Fix: ${check.remediation}`);
  }
  lines.push("");
  lines.push(report.ok ? "Result: READY" : "Result: FAILED");
  return lines.join("\n");
}
