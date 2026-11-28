import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createPartnerClients,
  itemForDrop,
  ProtectionCache,
  ProtectionClient,
  SettlementClient,
} from "../src/index.ts";

const ROOT_SECRET = Buffer.alloc(32, 7).toString("base64url");
const ENV = {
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

test("a failed pull never reads as unprotected, only as unknown", async () => {
  const client = new ProtectionClient({
    shopperOrigin: "http://shopper.test",
    slug: "acme-subs",
    fetch: async () => jsonResponse(503, {}),
  });
  assert.deepEqual(await client.pull(), { found: false, reason: "unavailable" });

  const dead = new ProtectionClient({
    shopperOrigin: "http://shopper.test",
    slug: "acme-subs",
    fetch: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(await dead.pull(), { found: false, reason: "unreachable" });
});

test("the cache serves a stale read rather than blocking twice inside its ttl", async () => {
  let calls = 0;
  let clock = 1_000;
  const client = new ProtectionClient({
    shopperOrigin: "http://shopper.test",
    slug: "acme-subs",
    fetch: async () => {
      calls += 1;
      return jsonResponse(200, {
        ok: true,
        version: 1,
        items: {
          "plan:silver": {
            drop: "dr_1",
            name: "Silver",
            state: "live",
            entryUrl: "http://shopper.test/lobby/dr_1",
            verification: { alg: 2, publicKey: "key", items: { "plan:silver": "plan:silver" } },
          },
        },
      });
    },
  });
  const cache = new ProtectionCache(client, { ttlMs: 1_000, now: () => clock });

  const first = await cache.read();
  assert.equal(first.kind, "ready");
  clock += 500;
  await cache.read();
  assert.equal(calls, 1, "a read inside the ttl must not hit the origin");

  clock += 1_000;
  await cache.read();
  assert.equal(calls, 2);
});

test("the verifier is located by drop, not by the map's item key", async () => {
  const items = {
    "plan:silver": { drop: "dr_1", name: "Silver", state: "live", entryUrl: "u" },
    "plan:gold": { drop: "dr_2", name: "Gold", state: "live", entryUrl: "u" },
  } as const;
  assert.equal(itemForDrop(items, "dr_2")?.name, "Gold");
  assert.equal(itemForDrop(items, "dr_3"), undefined);
});

test("settlement retries only what the contract says is retryable", async () => {
  let calls = 0;
  const flaky = new SettlementClient({
    adminOrigin: "http://admin.test",
    slug: "acme-subs",
    credential: async () => "dck1_test",
    fetch: async () => {
      calls += 1;
      if (calls < 2) return jsonResponse(503, { ok: false });
      return jsonResponse(200, {
        ok: true,
        events: [{ tokens: [{ tokenId: "t1", outcome: "converted" }] }],
      });
    },
  });
  const recovered = await flaky.settle(
    { eventId: "e1", kind: "converted", tokens: ["dct1.x.y"] },
    { delayMs: 1 },
  );
  assert.equal(recovered.ok, true);
  assert.equal(calls, 2);

  calls = 0;
  const refused = new SettlementClient({
    adminOrigin: "http://admin.test",
    slug: "acme-subs",
    credential: async () => "dck1_test",
    fetch: async () => {
      calls += 1;
      return jsonResponse(401, { ok: false });
    },
  });
  const stopped = await refused.settle(
    { eventId: "e1", kind: "converted", tokens: ["dct1.x.y"] },
    { delayMs: 1 },
  );
  assert.deepEqual(stopped, { ok: false, reason: "unauthenticated", retryable: false });
  assert.equal(calls, 1, "a refused credential must never be retried");
});

test("outcomes are passed through as data, never interpreted", async () => {
  const client = new SettlementClient({
    adminOrigin: "http://admin.test",
    slug: "acme-subs",
    credential: async () => "dck1_test",
    fetch: async () =>
      jsonResponse(200, {
        ok: true,
        events: [
          {
            tokens: [
              { tokenId: "t1", outcome: "late_payment" },
              { tokenId: "t2", outcome: "already_settled" },
            ],
          },
        ],
      }),
  });
  const result = await client.settleOnce({ eventId: "e1", kind: "converted", tokens: ["a", "b"] });
  assert.deepEqual(result.ok === true && result.tokens.map((entry) => entry.outcome), [
    "late_payment",
    "already_settled",
  ]);
});

test("createPartnerClients derives the settlement key from the pairing root", async () => {
  const seen: string[] = [];
  const created = await createPartnerClients(ENV, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>)?.authorization));
      return jsonResponse(200, { ok: true, events: [] });
    },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await created.clients.settlement.settleOnce({ eventId: "e", kind: "converted", tokens: ["t"] });
  assert.match(seen[0], /^Bearer dck1_[A-Za-z0-9_-]{43}$/);
});

test("an invalid pairing root is reported, not guessed at", async () => {
  const created = await createPartnerClients({ ...ENV, DC_ROOT_SECRET: "nope" });
  assert.equal(created.ok, false);
  assert.equal(created.ok === false && created.code, "bad_secret");
});
