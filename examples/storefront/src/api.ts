import http from "node:http";
import { randomBytes } from "node:crypto";
import { createDropControl } from "@drop-control/partner";
import type {
  DirectPurchaseDecision,
  DropControl,
  ProtectionItem,
  SettlementKind,
  StorefrontProtection,
  TokenOutcomeCode,
} from "@drop-control/partner";

export const API_PORT = Number(process.env.API_PORT ?? 8791);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GRANT_QUANTITY = 1;
const SETTLEMENT_MAX_ATTEMPTS = 5;
const SETTLEMENT_BASE_DELAY_MS = 500;

type Plan = {
  ref: string;
  name: string;
  description: string;
  priceCents: number;
  interval: "month";
};

const PLANS: readonly Plan[] = [
  {
    ref: "plan:silver",
    name: "Silver",
    description: "Everything in the free tier, plus the weekly digest and full archive.",
    priceCents: 1200,
    interval: "month",
  },
  {
    ref: "plan:gold",
    name: "Gold",
    description: "Everything in Silver, plus early access to new features and priority support.",
    priceCents: 2900,
    interval: "month",
  },
];

function planByRef(ref: string): Plan | undefined {
  return PLANS.find((plan) => plan.ref === ref);
}

type DropStatus = {
  name: string;
  state: string;
  entryUrl: string;
};

type PlanAvailability =
  | { kind: "direct" }
  | { kind: "drop"; drop: DropStatus }
  | { kind: "unavailable"; reason: string };

type Subscription = {
  id: string;
  planRef: string;
  email: string;
  createdAt: number;
  via: "direct" | "drop";
  dropTokenId: string | null;
};

function dropFrom(item: ProtectionItem): DropStatus {
  return { name: item.name, state: item.state, entryUrl: item.entryUrl };
}

function availabilityFor(
  protection: StorefrontProtection,
  ref: string,
): PlanAvailability {
  if (protection.mode === "unpaired") {
    return { kind: "direct" };
  }
  if (protection.mode === "ready") {
    const item = protection.items[ref];
    return item === undefined
      ? { kind: "direct" }
      : { kind: "drop", drop: dropFrom(item) };
  }
  if (protection.mode === "stale") {
    const item = protection.items[ref];
    return item === undefined
      ? { kind: "unavailable", reason: "protection_unavailable" }
      : { kind: "drop", drop: dropFrom(item) };
  }
  return { kind: "unavailable", reason: protection.mode };
}

function publicPlan(plan: Plan, availability: PlanAvailability): Record<string, unknown> {
  return {
    ref: plan.ref,
    name: plan.name,
    description: plan.description,
    priceCents: plan.priceCents,
    interval: plan.interval,
    availability,
  };
}

class SubscriptionStore {
  readonly #byId = new Map<string, Subscription>();

  create(
    planRef: string,
    email: string,
    via: Subscription["via"],
    dropTokenId: string | null,
  ): Subscription {
    const subscription: Subscription = {
      id: `sub_${randomBytes(8).toString("hex")}`,
      planRef,
      email,
      createdAt: Date.now(),
      via,
      dropTokenId,
    };
    this.#byId.set(subscription.id, subscription);
    return subscription;
  }

  get(id: string): Subscription | undefined {
    return this.#byId.get(id);
  }

  list(): Subscription[] {
    return [...this.#byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
}

type Grant = {
  tokenId: string;
  itemRef: string;
  quantity: number;
  subscription: Subscription;
};

class GrantStore {
  readonly #byTokenId = new Map<string, Grant>();

  get(tokenId: string): Grant | undefined {
    return this.#byTokenId.get(tokenId);
  }

  create(grant: Grant): void {
    this.#byTokenId.set(grant.tokenId, grant);
  }
}

type SettlementStatus = "pending" | "reported" | "unreported";

type SettlementRecord = {
  eventId: string;
  kind: SettlementKind;
  tokens: string[];
  status: SettlementStatus;
  attempts: number;
  outcomes: TokenOutcomeCode[];
  reason: string | null;
  updatedAt: number;
};

class SettlementOutbox {
  readonly #dc: DropControl;
  readonly #records = new Map<string, SettlementRecord>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #draining = false;

  constructor(dc: DropControl) {
    this.#dc = dc;
  }

  report(eventId: string, kind: SettlementKind, tokens: string[]): void {
    const existing = this.#records.get(eventId);
    if (existing !== undefined && existing.status === "reported") {
      return;
    }
    if (existing === undefined) {
      this.#records.set(eventId, {
        eventId,
        kind,
        tokens: [...tokens],
        status: "pending",
        attempts: 0,
        outcomes: [],
        reason: null,
        updatedAt: Date.now(),
      });
    } else if (existing.status === "unreported") {
      existing.status = "pending";
      existing.attempts = 0;
      existing.reason = null;
      existing.updatedAt = Date.now();
    }
    void this.#drain();
  }

  list(): Array<Omit<SettlementRecord, "tokens">> {
    return [...this.#records.values()].map(({ tokens: _tokens, ...record }) => record);
  }

  async #drain(): Promise<void> {
    if (this.#draining) {
      return;
    }
    this.#draining = true;
    try {
      for (const record of this.#records.values()) {
        if (record.status !== "pending") {
          continue;
        }
        const result = await this.#dc.settle(
          { eventId: record.eventId, kind: record.kind, tokens: record.tokens },
          { attempts: 1 },
        );
        record.attempts += 1;
        record.updatedAt = Date.now();
        if (result.ok) {
          record.status = "reported";
          record.outcomes = result.tokens.map((token) => token.outcome);
          record.reason = null;
        } else if (!result.retryable || record.attempts >= SETTLEMENT_MAX_ATTEMPTS) {
          record.status = "unreported";
          record.reason = result.reason;
        }
      }
    } finally {
      this.#draining = false;
    }
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer !== null) {
      return;
    }
    const pending = [...this.#records.values()].filter(
      (record) => record.status === "pending",
    );
    if (pending.length === 0) {
      return;
    }
    const lowestAttempts = Math.min(...pending.map((record) => record.attempts));
    const delay =
      SETTLEMENT_BASE_DELAY_MS * 2 ** Math.max(0, lowestAttempts - 1);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#drain();
    }, delay);
    this.#timer.unref?.();
  }
}

function readBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    request.on("data", (chunk) => {
      data += chunk;
      if (data.length > 32_768) {
        reject(new Error("body too large"));
        request.destroy();
      }
    });
    request.on("end", () => resolve(data));
    request.on("error", reject);
  });
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function fail(
  response: http.ServerResponse,
  status: number,
  code: string,
  error: string,
): void {
  sendJson(response, status, { ok: false, code, error });
}

function normalizeEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return EMAIL_PATTERN.test(email) ? email : null;
}

function refuseDirectPurchase(
  response: http.ServerResponse,
  decision: Extract<DirectPurchaseDecision, { allowed: false }>,
): void {
  if (decision.reason === "protected") {
    sendJson(response, 403, {
      ok: false,
      code: "protected",
      error: "This item is available through a drop.",
      drop: dropFrom(decision.item),
    });
    return;
  }
  if (decision.reason === "misconfigured") {
    fail(response, 503, "unavailable", "Purchases are temporarily unavailable.");
    return;
  }
  fail(
    response,
    503,
    "protection_unavailable",
    "Purchases are temporarily unavailable. Please try again shortly.",
  );
}

function refuseAdmission(response: http.ServerResponse, reason: string): void {
  if (reason === "misconfigured" || reason === "verifier_unavailable") {
    fail(response, 503, "unavailable", "Drop verification is temporarily unavailable.");
    return;
  }
  if (reason === "unpaired") {
    fail(response, 403, "unpaired", "This storefront is not accepting drop admissions.");
    return;
  }
  if (reason === "drop_not_found") {
    fail(response, 403, "drop_not_found", "This drop is no longer active.");
    return;
  }
  if (reason === "quantity_mismatch") {
    fail(response, 403, "quantity_mismatch", "This admission is for a different quantity.");
    return;
  }
  if (reason === "item_mismatch") {
    fail(response, 403, "item_mismatch", "This admission is for a different item.");
    return;
  }
  fail(response, 403, reason, "This drop admission is not valid.");
}

export type ApiServerOptions = {
  env?: Record<string, string | undefined>;
  dc?: DropControl;
};

export function createApiServer(options: ApiServerOptions = {}): http.Server {
  const subscriptions = new SubscriptionStore();
  const grants = new GrantStore();
  const dc = options.dc ?? createDropControl(options.env ?? process.env);
  const outbox = new SettlementOutbox(dc);

  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${API_PORT}`);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
      });
      response.end();
      return;
    }

    if (request.method === "GET" && path === "/api/health") {
      sendJson(response, 200, { ok: true, dropControl: dc.status });
      return;
    }

    if (request.method === "GET" && path === "/api/drop-control/settlements") {
      sendJson(response, 200, { ok: true, settlements: outbox.list() });
      return;
    }

    if (request.method === "GET" && path === "/api/plans") {
      const protection = await dc.getProtection();
      sendJson(response, 200, {
        ok: true,
        protectionMode: protection.mode,
        plans: PLANS.map((plan) =>
          publicPlan(plan, availabilityFor(protection, plan.ref)),
        ),
      });
      return;
    }

    if (request.method === "GET" && path === "/api/subscriptions") {
      sendJson(response, 200, {
        ok: true,
        subscriptions: subscriptions.list(),
      });
      return;
    }

    const detail = /^\/api\/subscriptions\/([^/]+)$/.exec(path);
    if (request.method === "GET" && detail !== null) {
      const subscription = subscriptions.get(decodeURIComponent(detail[1]));
      if (subscription === undefined) {
        fail(response, 404, "not_found", "no such subscription");
        return;
      }
      sendJson(response, 200, { ok: true, subscription });
      return;
    }

    if (request.method === "POST" && path === "/api/checkout/preview") {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(request));
      } catch {
        fail(response, 400, "invalid_json", "the body is not valid JSON");
        return;
      }
      const input = body as { token?: unknown };
      const token = typeof input.token === "string" ? input.token.trim() : "";
      if (token === "") {
        fail(response, 400, "missing_token", "an admission token is required");
        return;
      }
      const verified = await dc.verifyAdmission(token, {
        expectedQuantity: GRANT_QUANTITY,
      });
      if (!verified.ok) {
        refuseAdmission(response, verified.reason);
        return;
      }
      const plan = planByRef(verified.admission.itemRef);
      if (plan === undefined) {
        fail(response, 404, "unknown_plan", "the admitted item is not sold here");
        return;
      }
      sendJson(response, 200, {
        ok: true,
        quantity: verified.admission.quantity,
        drop: { name: verified.drop.name, state: verified.drop.state },
        plan: publicPlan(plan, { kind: "direct" }),
      });
      return;
    }

    if (request.method === "POST" && path === "/api/subscriptions") {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(request));
      } catch {
        fail(response, 400, "invalid_json", "the body is not valid JSON");
        return;
      }
      const input = body as { planRef?: unknown; email?: unknown; token?: unknown };
      if (typeof input.planRef !== "string" || typeof input.email !== "string") {
        fail(response, 400, "invalid_request", "planRef and email are required");
        return;
      }
      const plan = planByRef(input.planRef);
      if (plan === undefined) {
        fail(response, 404, "unknown_plan", "no such plan");
        return;
      }
      const token = typeof input.token === "string" ? input.token.trim() : "";

      if (token !== "" && dc.status !== "unpaired") {
        const verified = await dc.verifyAdmission(token, {
          expectedItemRef: plan.ref,
          expectedQuantity: GRANT_QUANTITY,
        });
        if (!verified.ok) {
          if (verified.reason === "drop_not_found") {
            const fallback = await dc.canBuyDirectly(plan.ref);
            if (fallback.allowed) {
              const email = normalizeEmail(input.email);
              if (email === null) {
                fail(response, 400, "invalid_email", "enter a valid email address");
                return;
              }
              const subscription = subscriptions.create(plan.ref, email, "direct", null);
              sendJson(response, 201, { ok: true, subscription });
              return;
            }
          }
          refuseAdmission(response, verified.reason);
          return;
        }

        const existing = grants.get(verified.admission.tokenId);
        if (existing !== undefined) {
          outbox.report(
            `converted-${verified.admission.tokenId}`,
            "converted",
            [token],
          );
          sendJson(response, 200, {
            ok: true,
            replayed: true,
            subscription: existing.subscription,
          });
          return;
        }

        const email = normalizeEmail(input.email);
        if (email === null) {
          fail(response, 400, "invalid_email", "enter a valid email address");
          return;
        }
        const subscription = subscriptions.create(
          plan.ref,
          email,
          "drop",
          verified.admission.tokenId,
        );
        grants.create({
          tokenId: verified.admission.tokenId,
          itemRef: verified.admission.itemRef,
          quantity: verified.admission.quantity,
          subscription,
        });
        outbox.report(
          `converted-${verified.admission.tokenId}`,
          "converted",
          [token],
        );
        sendJson(response, 201, { ok: true, subscription });
        return;
      }

      const decision = await dc.canBuyDirectly(plan.ref);
      if (!decision.allowed) {
        refuseDirectPurchase(response, decision);
        return;
      }
      const email = normalizeEmail(input.email);
      if (email === null) {
        fail(response, 400, "invalid_email", "enter a valid email address");
        return;
      }
      const subscription = subscriptions.create(plan.ref, email, "direct", null);
      sendJson(response, 201, { ok: true, subscription });
      return;
    }

    fail(response, 404, "not_found", "no such route");
  });
}
