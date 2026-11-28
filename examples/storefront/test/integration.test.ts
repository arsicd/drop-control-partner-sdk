import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { createDropControl } from "@drop-control/partner";
import { startSimulator, type RunningSimulator } from "@drop-control/partner/testing";
import { createApiServer } from "../src/api.ts";

const PROTECTED = "plan:silver";
const UNPROTECTED = "plan:gold";

type Json = Record<string, unknown>;

type TestServer = {
  origin: string;
  close(): Promise<void>;
};

async function listen(server: ReturnType<typeof createApiServer>): Promise<TestServer> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function postJson(
  origin: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Json };
}

async function getJson(origin: string, path: string): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: (await response.json()) as Json };
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function plansByName(body: Json): Record<string, Json> {
  const plans = body.plans as Json[];
  return Object.fromEntries(plans.map((plan) => [plan.ref as string, plan]));
}

describe("unpaired baseline", () => {
  let server: TestServer;

  before(async () => {
    server = await listen(createApiServer({ env: {} }));
  });

  after(async () => {
    await server.close();
  });

  test("storefront shows normal buy buttons and direct purchase works", async () => {
    const plans = await getJson(server.origin, "/api/plans");
    assert.equal(plans.status, 200);
    const byRef = plansByName(plans.body);
    assert.deepEqual(byRef[PROTECTED].availability, { kind: "direct" });
    assert.deepEqual(byRef[UNPROTECTED].availability, { kind: "direct" });

    const created = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "shopper@example.com",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.ok, true);
  });

  test("checkout preview rejects an admission token with 403", async () => {
    const preview = await postJson(server.origin, "/api/checkout/preview", {
      token: "dct1.abc.def",
    });
    assert.equal(preview.status, 403);
    assert.equal(preview.body.code, "unpaired");
  });
});

describe("paired under the simulator", () => {
  let sim: RunningSimulator;
  let server: TestServer;

  before(async () => {
    sim = await startSimulator({
      items: [PROTECTED],
      returnUrl: "http://127.0.0.1:8790/checkout.html",
      phase: "live",
    });
    server = await listen(createApiServer({ env: sim.env }));
  });

  after(async () => {
    await server.close();
    await sim.close();
  });

  test("storefront reflects the protection pull", async () => {
    const plans = await getJson(server.origin, "/api/plans");
    const byRef = plansByName(plans.body);
    const drop = byRef[PROTECTED].availability as Json;
    assert.equal(drop.kind, "drop");
    assert.equal((drop.drop as Json).state, "live");
    assert.equal((drop.drop as Json).entryUrl, `${sim.origin}/lobby/dr_local_1`);
    assert.deepEqual(byRef[UNPROTECTED].availability, { kind: "direct" });
  });

  test("direct purchase of a protected item is refused while unprotected items still sell", async () => {
    const refused = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "shopper@example.com",
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "protected");

    const allowed = await postJson(server.origin, "/api/subscriptions", {
      planRef: UNPROTECTED,
      email: "shopper@example.com",
    });
    assert.equal(allowed.status, 201);
  });

  test("checkout preview resolves item context from the token alone", async () => {
    const minted = await sim.controller.mintToken({ itemRef: PROTECTED });
    const preview = await postJson(server.origin, "/api/checkout/preview", {
      token: minted.token,
    });
    assert.equal(preview.status, 200);
    assert.equal((preview.body.plan as Json).ref, PROTECTED);
    assert.equal(preview.body.quantity, 1);
  });

  test("a valid admission completes checkout idempotently and settles converted", async () => {
    const minted = await sim.controller.mintToken({ itemRef: PROTECTED });

    const first = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "buyer@example.com",
      token: minted.token,
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.ok, true);
    const subscription = first.body.subscription as Json;

    const second = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "buyer@example.com",
      token: minted.token,
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.replayed, true);
    assert.deepEqual(second.body.subscription, subscription);

    const settlement = await waitFor(async () => {
      const log = sim.controller.getSettlements();
      return log.find((record) => record.eventId === `converted-${minted.tokenId}`);
    });
    assert.equal(settlement.kind, "converted");
    assert.equal(settlement.events[0].tokens[0].outcome, "converted");

    const list = await getJson(server.origin, "/api/subscriptions");
    const matching = (list.body.subscriptions as Json[]).filter(
      (record) => record.planRef === PROTECTED,
    );
    assert.equal(matching.length, 1);
  });

  test("a tampered admission is refused as signature_invalid", async () => {
    const minted = await sim.controller.mintToken({ itemRef: PROTECTED, mode: "tampered" });
    const result = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "buyer@example.com",
      token: minted.token,
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "signature_invalid");
  });

  test("a foreign-tenant admission is refused as wrong_tenant", async () => {
    const minted = await sim.controller.mintToken({ itemRef: PROTECTED, mode: "foreign" });
    const result = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "buyer@example.com",
      token: minted.token,
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "wrong_tenant");
  });

  test("a quantity mismatch is refused", async () => {
    const minted = await sim.controller.mintToken({ itemRef: PROTECTED, quantity: 2 });
    const result = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "buyer@example.com",
      token: minted.token,
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "quantity_mismatch");
  });

  test("an admission for the wrong item is refused", async () => {
    const minted = await sim.controller.mintToken({ itemRef: UNPROTECTED });
    const result = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "buyer@example.com",
      token: minted.token,
    });
    assert.equal(result.status, 403);
  });

  test("outage fails direct purchase closed but lets a cached admission through", async () => {
    const outageDc = createDropControl(sim.env, { cacheTtlMs: 150 });
    const outageServer = await listen(createApiServer({ dc: outageDc }));
    const minted = await sim.controller.mintToken({ itemRef: PROTECTED });

    try {
      const warm = await getJson(outageServer.origin, "/api/plans");
      assert.deepEqual(plansByName(warm.body)[UNPROTECTED].availability, { kind: "direct" });

      sim.controller.setOutage(true);
      await new Promise((resolve) => setTimeout(resolve, 250));

      const plansDuringOutage = await getJson(outageServer.origin, "/api/plans");
      const byRef = plansByName(plansDuringOutage.body);
      assert.equal((byRef[PROTECTED].availability as Json).kind, "drop");
      assert.equal((byRef[UNPROTECTED].availability as Json).kind, "unavailable");

      const direct = await postJson(outageServer.origin, "/api/subscriptions", {
        planRef: UNPROTECTED,
        email: "shopper@example.com",
      });
      assert.equal(direct.status, 503);
      assert.equal(direct.body.code, "protection_unavailable");

      const admitted = await postJson(outageServer.origin, "/api/subscriptions", {
        planRef: PROTECTED,
        email: "buyer@example.com",
        token: minted.token,
      });
      assert.equal(admitted.status, 201);

      const pending = await waitFor(async () => {
        const body = await getJson(outageServer.origin, "/api/drop-control/settlements");
        const records = body.body.settlements as Json[];
        return records.find((record) => record.eventId === `converted-${minted.tokenId}`);
      });
      assert.notEqual(pending.status, "reported");
    } finally {
      sim.controller.setOutage(false);
      await outageServer.close();
    }

    const settlement = await waitFor(async () =>
      sim.controller
        .getSettlements()
        .find((record) => record.eventId === `converted-${minted.tokenId}`),
    );
    assert.equal(settlement.kind, "converted");
  });

  test("a cold-start outage refuses both direct purchase and admission", async () => {
    sim.controller.setOutage(true);
    const coldServer = await listen(createApiServer({ env: sim.env }));
    try {
      const direct = await postJson(coldServer.origin, "/api/subscriptions", {
        planRef: PROTECTED,
        email: "shopper@example.com",
      });
      assert.equal(direct.status, 503);

      const minted = await sim.controller.mintToken({ itemRef: PROTECTED });
      const admitted = await postJson(coldServer.origin, "/api/subscriptions", {
        planRef: PROTECTED,
        email: "buyer@example.com",
        token: minted.token,
      });
      assert.equal(admitted.status, 503);
      assert.equal(admitted.body.code, "unavailable");
    } finally {
      sim.controller.setOutage(false);
      await coldServer.close();
    }
  });

  test("ending the drop restores normal selling", async () => {
    sim.controller.setPhase("ended");
    const endedServer = await listen(createApiServer({ env: sim.env }));
    try {
      const plans = await getJson(endedServer.origin, "/api/plans");
      assert.deepEqual(plansByName(plans.body)[PROTECTED].availability, { kind: "direct" });
      const direct = await postJson(endedServer.origin, "/api/subscriptions", {
        planRef: PROTECTED,
        email: "shopper@example.com",
      });
      assert.equal(direct.status, 201);
    } finally {
      sim.controller.setPhase("live");
      await endedServer.close();
    }
  });
});

describe("misconfigured pairing", () => {
  let server: TestServer;

  before(async () => {
    server = await listen(
      createApiServer({ env: { DC_TENANT_ID: "partner:example-shop" } }),
    );
  });

  after(async () => {
    await server.close();
  });

  test("storefront shows unavailable and direct purchase is refused", async () => {
    const plans = await getJson(server.origin, "/api/plans");
    const byRef = plansByName(plans.body);
    assert.equal((byRef[PROTECTED].availability as Json).kind, "unavailable");
    assert.equal((byRef[UNPROTECTED].availability as Json).kind, "unavailable");

    const direct = await postJson(server.origin, "/api/subscriptions", {
      planRef: PROTECTED,
      email: "shopper@example.com",
    });
    assert.equal(direct.status, 503);
  });
});
