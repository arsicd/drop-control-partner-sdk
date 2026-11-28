import { test } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import { startSimulator } from "../src/testing.ts";
import { createMinimalStorefrontServer } from "../examples/minimal-storefront/server.mjs";

async function startApp(server: http.Server): Promise<{ origin: string; close(): Promise<void> }> {
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("minimal storefront example runs unpaired and full paired lifecycle end-to-end", async () => {
  // 1. Unpaired baseline allows direct purchases without Drop Control.
  const unpairedApp = await startApp(createMinimalStorefrontServer({}));
  try {
    const home = await fetch(`${unpairedApp.origin}/`);
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.match(homeHtml, /Protection mode: <code>unpaired<\/code>/);
    assert.match(homeHtml, /Buy directly/);

    const directRes = await fetch(`${unpairedApp.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemRef: "plan:silver", email: "unpaired@example.com" }),
    });
    assert.equal(directRes.status, 201);
    const directBody = (await directRes.json()) as { ok: boolean; order: { itemRef: string } };
    assert.equal(directBody.ok, true);
    assert.equal(directBody.order.itemRef, "plan:silver");
  } finally {
    await unpairedApp.close();
  }

  // 2. Paired against local simulator: full protection, guard, preview, verify, idempotency, outage, drop-end.
  let clock = 1_000_000;
  const sim = await startSimulator({
    slug: "minimal-example",
    items: ["plan:silver"],
    now: () => clock,
  });
  const app = await startApp(
    createMinimalStorefrontServer(sim.env, { cacheTtlMs: 30_000, now: () => clock }),
  );
  sim.controller.setReturnUrl(`${app.origin}/checkout.html`);

  try {
    // Storefront reflects protection for plan:silver and normal buy for plan:gold.
    const homeHtml = await (await fetch(`${app.origin}/`)).text();
    assert.match(homeHtml, /Enter the drop/);
    assert.match(homeHtml, new RegExp(sim.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(homeHtml, /\/checkout\.html\?item=plan%3Agold/);

    // Browser helper asset serves cleanly.
    const vendorJs = await fetch(`${app.origin}/vendor/drop-control-browser.js`);
    assert.equal(vendorJs.status, 200);
    assert.match(await vendorJs.text(), /consumeAdmissionFromLocation/);

    // Direct buy of protected plan:silver is refused; unprotected plan:gold succeeds.
    const blocked = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemRef: "plan:silver", email: "direct@example.com" }),
    });
    assert.equal(blocked.status, 403);
    assert.equal(((await blocked.json()) as { code: string }).code, "protected");

    const goldBuy = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemRef: "plan:gold", email: "gold@example.com" }),
    });
    assert.equal(goldBuy.status, 201);

    // Checkout preview resolves item from admission token (no ?item= query param needed).
    const minted = await sim.controller.mintToken({ itemRef: "plan:silver" });
    const previewRes = await fetch(`${app.origin}/api/checkout/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ admissionToken: minted.token }),
    });
    assert.equal(previewRes.status, 200);
    const preview = (await previewRes.json()) as { ok: boolean; item: { ref: string }; quantity: number };
    assert.equal(preview.ok, true);
    assert.equal(preview.item.ref, "plan:silver");
    assert.equal(preview.quantity, 1);

    // Tampered token is rejected by preview.
    const tampered = await sim.controller.mintToken({ itemRef: "plan:silver", mode: "tampered" });
    const badPreview = await fetch(`${app.origin}/api/checkout/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ admissionToken: tampered.token }),
    });
    assert.equal(badPreview.status, 403);
    assert.equal(((await badPreview.json()) as { code: string }).code, "signature_invalid");

    // Checkout with valid admission creates order, settles converted, and replays idempotently.
    const orderRes = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        itemRef: "plan:silver",
        email: "winner@example.com",
        admissionToken: minted.token,
      }),
    });
    assert.equal(orderRes.status, 201);
    const firstOrder = (await orderRes.json()) as {
      ok: boolean;
      order: { id: string };
      replayed: boolean;
      settlement: string;
    };
    assert.equal(firstOrder.ok, true);
    assert.equal(firstOrder.replayed, false);
    assert.equal(firstOrder.settlement, "converted");
    assert.equal(sim.controller.getSettlements().length, 1);

    const replayRes = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        itemRef: "plan:silver",
        email: "winner@example.com",
        admissionToken: minted.token,
      }),
    });
    assert.equal(replayRes.status, 200);
    const replayOrder = (await replayRes.json()) as {
      ok: boolean;
      order: { id: string };
      replayed: boolean;
    };
    assert.equal(replayOrder.order.id, firstOrder.order.id);
    assert.equal(replayOrder.replayed, true);
    assert.equal(sim.controller.getSettlements().length, 1);

    // Outage resilience: direct buy fails closed, valid admission verifies offline & still grants order.
    const outageToken = await sim.controller.mintToken({ itemRef: "plan:silver" });
    sim.controller.setOutage(true);
    clock += 31_000;

    const goldOutage = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemRef: "plan:gold", email: "outage@example.com" }),
    });
    assert.equal(goldOutage.status, 503);

    const offlineOrderRes = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        itemRef: "plan:silver",
        email: "offline@example.com",
        admissionToken: outageToken.token,
      }),
    });
    assert.equal(offlineOrderRes.status, 201);
    const offlineOrder = (await offlineOrderRes.json()) as { ok: boolean; settlement: string };
    assert.equal(offlineOrder.ok, true);
    assert.equal(offlineOrder.settlement, "pending:unavailable");

    // Drop-ended boundary: after the drop ends and the protection cache refreshes,
    // the storefront restores normal buy buttons and a shopper still holding an
    // admission falls back cleanly to direct purchase instead of hitting drop_not_found.
    const endedToken = await sim.controller.mintToken({ itemRef: "plan:silver" });
    sim.controller.setOutage(false);
    sim.controller.setPhase("ended");
    clock += 31_000;

    const restoredHome = await (await fetch(`${app.origin}/`)).text();
    assert.match(restoredHome, /\/checkout\.html\?item=plan%3Asilver/);

    const afterEndRes = await fetch(`${app.origin}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        itemRef: "plan:silver",
        email: "afterend@example.com",
        admissionToken: endedToken.token,
      }),
    });
    assert.equal(afterEndRes.status, 201);
    const afterEnd = (await afterEndRes.json()) as { ok: boolean; settlement: string };
    assert.equal(afterEnd.ok, true);
    assert.equal(afterEnd.settlement, "not_required");
  } finally {
    await app.close();
    await sim.close();
  }
});
