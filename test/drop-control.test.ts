import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createDropControl,
  ProtectionCache,
  ProtectionClient,
} from "../src/index.ts";
import {
  consumeAdmissionFromLocation,
  extractAdmissionFromHash,
  stripAdmissionFromHash,
} from "../src/browser.ts";

const suite = JSON.parse(
  readFileSync(new URL("../spec/conformance.json", import.meta.url), "utf8"),
) as {
  credentials: {
    valid: { rootSecret: string; tenantId: string; purpose: string; expected: string }[];
  };
  admission: {
    verifyCases: {
      name: string;
      token: string;
      publicKey?: string;
      expect: { ok: boolean };
    }[];
  };
};

const ROOT_SECRET = suite.credentials.valid[0].rootSecret;
const ADMIN_CRED = suite.credentials.valid[0].expected;
const SETTLE_CRED = suite.credentials.valid[1].expected;

// Genuine token signed for tenant "partner:acme-subs", drop "dr_test_01", itemRef "plan:silver", qty 2
const BUYER_VECTOR = suite.admission.verifyCases[1];
const VALID_TOKEN = BUYER_VECTOR.token;
const VALID_PUBKEY = BUYER_VECTOR.publicKey!;

// Genuine token signed for a different tenant ("partner:demo-shop")
const FOREIGN_TOKEN = suite.admission.verifyCases[0].token;

const PAIRED_ENV = {
  DC_TENANT_ID: "partner:acme-subs",
  DC_ROOT_SECRET: ROOT_SECRET,
  DC_ADMIN_ORIGIN: "http://admin.test",
  DC_SHOPPER_ORIGIN: "http://shopper.test",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function protectionPayload(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    version: 1,
    items: {
      "plan:silver": {
        drop: "dr_test_01",
        name: "Silver Launch",
        state: "live",
        entryUrl: "http://shopper.test/lobby/dr_test_01",
        verification: {
          alg: 2,
          publicKey: VALID_PUBKEY,
          items: { "plan:silver": "plan:silver" },
        },
        ...overrides,
      },
    },
  };
}

test("unpaired storefront allows direct purchases without network calls", async () => {
  let called = false;
  const dc = createDropControl(
    {},
    {
      fetch: async () => {
        called = true;
        throw new Error("should not fetch when unpaired");
      },
    },
  );
  assert.equal(dc.status, "unpaired");
  assert.equal(dc.isPaired, false);
  assert.deepEqual(await dc.getProtection(), { mode: "unpaired", items: {} });
  assert.deepEqual(await dc.canBuyDirectly("plan:silver"), { allowed: true, reason: "unpaired" });
  const health = await dc.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.ok === false && health.reason, "unpaired");
  assert.equal(called, false);
});

test("partial or malformed config fails closed rather than silently unpairing", async () => {
  const partial = createDropControl({ DC_TENANT_ID: "partner:acme-subs" });
  assert.equal(partial.status, "misconfigured");
  const decision = await partial.canBuyDirectly("plan:silver");
  assert.equal(decision.allowed, false);
  assert.equal(decision.allowed === false && decision.reason, "misconfigured");

  const badSlug = createDropControl({
    DC_TENANT_ID: "partner:Bad_Slug!",
    DC_ROOT_SECRET: ROOT_SECRET,
  });
  assert.equal(badSlug.status, "misconfigured");
});

test("blank or whitespace DC_ADMIN_ORIGIN / DC_SHOPPER_ORIGIN fall back to defaults", () => {
  const blankOrigins = createDropControl({
    DC_TENANT_ID: "partner:acme-subs",
    DC_ROOT_SECRET: ROOT_SECRET,
    DC_ADMIN_ORIGIN: "",
    DC_SHOPPER_ORIGIN: "   ",
  });
  assert.equal(blankOrigins.status, "paired");
  assert.equal(
    blankOrigins.config?.adminOrigin,
    "https://dropmvp-admin-production.workflows.win",
  );
  assert.equal(
    blankOrigins.config?.shopperOrigin,
    "https://dropmvp-shop-production.workflows.win",
  );

  const trimmedOrigins = createDropControl({
    DC_TENANT_ID: "partner:acme-subs",
    DC_ROOT_SECRET: ROOT_SECRET,
    DC_ADMIN_ORIGIN: "  http://127.0.0.1:8787///  ",
    DC_SHOPPER_ORIGIN: "  http://127.0.0.1:8788/ ",
  });
  assert.equal(trimmedOrigins.status, "paired");
  assert.equal(trimmedOrigins.config?.adminOrigin, "http://127.0.0.1:8787");
  assert.equal(trimmedOrigins.config?.shopperOrigin, "http://127.0.0.1:8788");
});

test("healthCheck calls GET /admin/account with the derived admin credential", async () => {
  const seenAuth: string[] = [];
  const dc = createDropControl(PAIRED_ENV, {
    fetch: async (input, init) => {
      const url = String(input);
      assert.equal(url, "http://admin.test/admin/account");
      seenAuth.push(String((init?.headers as Record<string, string>)?.authorization));
      return jsonResponse(200, {
        ok: true,
        account: {
          platform: "partner",
          tenantId: "partner:acme-subs",
          plan: "free",
          maxParticipantLimit: 500,
          maxAllocation: 100,
          monthlyAllowance: 1000,
          usage: { period: "2026-11", used: 0, allowance: 1000, remaining: 1000 },
          dropSlots: { used: 0, limit: 1 },
        },
      });
    },
  });

  const result = await dc.healthCheck();
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.tenantId, "partner:acme-subs");
  }
  assert.equal(seenAuth[0], `Bearer ${ADMIN_CRED}`);
});

test("outage resilience: stale cache fails closed on direct buy and fails open on valid admission", async () => {
  let clock = 1_000;
  let online = true;
  let pulls = 0;

  const dc = createDropControl(PAIRED_ENV, {
    cacheTtlMs: 30_000,
    now: () => clock,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/protection")) {
        pulls += 1;
        if (!online) throw new Error("network down");
        return jsonResponse(200, protectionPayload());
      }
      throw new Error(`unexpected request: ${url}`);
    },
  });

  // Initial healthy read: Silver protected, Gold unprotected.
  assert.equal((await dc.canBuyDirectly("plan:silver")).allowed, false);
  assert.deepEqual(await dc.canBuyDirectly("plan:gold"), { allowed: true, reason: "unprotected" });
  assert.equal(pulls, 1);

  // Drop Control goes down and TTL expires.
  online = false;
  clock += 31_000;

  // Storefront direct purchase MUST fail closed (even for previously unprotected Gold).
  const goldDuringOutage = await dc.canBuyDirectly("plan:gold");
  assert.equal(goldDuringOutage.allowed, false);
  assert.equal(goldDuringOutage.allowed === false && goldDuringOutage.reason, "protection_unavailable");

  const silverDuringOutage = await dc.canBuyDirectly("plan:silver");
  assert.equal(silverDuringOutage.allowed, false);
  assert.equal(silverDuringOutage.allowed === false && silverDuringOutage.reason, "protected");

  // Shopper holding a valid admission for cached drop MUST still verify offline!
  const verified = await dc.verifyAdmission(VALID_TOKEN, {
    expectedItemRef: "plan:silver",
    expectedQuantity: 2,
  });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.admission.tokenId, "tok_0123456789abcdef");
    assert.equal(verified.admission.itemRef, "plan:silver");
  }
  // Verification used the retained stale verifier — no extra network attempt needed.
  assert.equal(pulls, 2);
});

test("verifyAdmission enforces tenant, item, quantity, and signature checks", async () => {
  const dc = createDropControl(PAIRED_ENV, {
    fetch: async () => jsonResponse(200, protectionPayload()),
  });

  const foreign = await dc.verifyAdmission(FOREIGN_TOKEN);
  assert.equal(foreign.ok, false);
  assert.equal(foreign.ok === false && foreign.reason, "wrong_tenant");

  const wrongItem = await dc.verifyAdmission(VALID_TOKEN, { expectedItemRef: "plan:gold" });
  assert.equal(wrongItem.ok, false);
  assert.equal(wrongItem.ok === false && wrongItem.reason, "item_mismatch");

  const wrongQty = await dc.verifyAdmission(VALID_TOKEN, { expectedQuantity: 1 });
  assert.equal(wrongQty.ok, false);
  assert.equal(wrongQty.ok === false && wrongQty.reason, "quantity_mismatch");

  const tampered = VALID_TOKEN.slice(0, -2) + "AA";
  const badSig = await dc.verifyAdmission(tampered);
  assert.equal(badSig.ok, false);
  assert.equal(badSig.ok === false && badSig.reason, "signature_invalid");
});

test("settle uses the settlement purpose credential (not admin) and returns events", async () => {
  const seenAuth: string[] = [];
  const dc = createDropControl(PAIRED_ENV, {
    fetch: async (input, init) => {
      assert.equal(String(input), "http://admin.test/partner/settlement");
      seenAuth.push(String((init?.headers as Record<string, string>)?.authorization));
      return jsonResponse(200, {
        ok: true,
        eventId: "converted-tok_1",
        kind: "converted",
        events: [
          {
            eventId: "evt_converted-tok_1_dr_test_01",
            drop: "dr_test_01",
            status: "applied",
            tokens: [{ tokenId: "tok_0123456789abcdef", outcome: "converted" }],
          },
        ],
      });
    },
  });

  const result = await dc.settle({
    eventId: "converted-tok_1",
    kind: "converted",
    tokens: [VALID_TOKEN],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.tokens[0]?.outcome, "converted");
    assert.equal(result.events[0]?.status, "applied");
  }
  assert.equal(seenAuth[0], `Bearer ${SETTLE_CRED}`);
});

test("ProtectionCache deduplicates concurrent refreshes", async () => {
  let calls = 0;
  const client = new ProtectionClient({
    shopperOrigin: "http://shopper.test",
    slug: "acme-subs",
    fetch: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return jsonResponse(200, protectionPayload());
    },
  });
  const cache = new ProtectionCache(client);
  const [a, b, c] = await Promise.all([cache.read(), cache.read(), cache.read()]);
  assert.equal(calls, 1);
  assert.equal(a.kind, "ready");
  assert.equal(b.kind, "ready");
  assert.equal(c.kind, "ready");
});

test("browser helper extracts #token=dct1... and scrubs location hash", () => {
  assert.equal(extractAdmissionFromHash(`#token=${VALID_TOKEN}`), VALID_TOKEN);
  assert.equal(extractAdmissionFromHash(`#foo=1&token=${VALID_TOKEN}&bar=2`), VALID_TOKEN);
  assert.equal(extractAdmissionFromHash("#token=not-dct1"), null);
  assert.equal(extractAdmissionFromHash(""), null);

  assert.equal(stripAdmissionFromHash(`#token=${VALID_TOKEN}`), "");
  assert.equal(stripAdmissionFromHash(`#foo=1&token=${VALID_TOKEN}&bar=2`), "#foo=1&bar=2");
  assert.equal(stripAdmissionFromHash("#section"), "#section");

  // SSR-safe when window is undefined
  assert.equal(consumeAdmissionFromLocation(), null);

  // Simulated browser environment
  let replacedUrl: string | null = null;
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: {
        pathname: "/checkout.html",
        search: "?plan=plan:silver",
        hash: `#token=${VALID_TOKEN}`,
      },
      history: {
        state: { step: 1 },
        replaceState(_state: unknown, _unused: string, url: string) {
          replacedUrl = url;
        },
      },
    },
  });
  try {
    const token = consumeAdmissionFromLocation();
    assert.equal(token, VALID_TOKEN);
    assert.equal(replacedUrl, "/checkout.html?plan=plan:silver");
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
    }
  }
});
