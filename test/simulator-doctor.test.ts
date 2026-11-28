import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  createDropControl,
  purposeCredential,
  rootSecretFromWire,
  verifyAdmission,
} from "../src/index.ts";
import { extractAdmissionFromHash } from "../src/browser.ts";
import {
  formatDoctorReport,
  generateEd25519KeyPair,
  mintAdmissionToken,
  parseEnvText,
  randomRootSecret,
  runDoctor,
  startSimulator,
} from "../src/testing.ts";

const execFileAsync = promisify(execFile);

test("mintAdmissionToken produces genuine dct1 tokens verified by verifyAdmission", async () => {
  const kp = await generateEd25519KeyPair();

  const noBuyer = await mintAdmissionToken(
    {
      tenant: "partner:acme-subs",
      drop: "dr_mint_1",
      itemRef: "plan:silver",
      quantity: 1,
      tokenId: "tok_mint_a",
      issuedAt: 1764326400,
    },
    kp.privateKey,
  );
  const v1 = await verifyAdmission(noBuyer, kp.publicKey);
  assert.equal(v1.ok, true);
  if (v1.ok) {
    assert.equal(v1.fields.tenant, "partner:acme-subs");
    assert.equal(v1.fields.buyerId, null);
  }

  const withBuyer = await mintAdmissionToken(
    {
      tenant: "partner:acme-subs",
      drop: "dr_mint_1",
      itemRef: "plan:gold",
      quantity: 3,
      tokenId: "tok_mint_b",
      issuedAt: 1764326401,
      buyerId: "buyer:99",
    },
    kp.privateKey,
  );
  const v2 = await verifyAdmission(withBuyer, kp.publicKey);
  assert.equal(v2.ok, true);
  if (v2.ok) {
    assert.equal(v2.fields.quantity, 3);
    assert.equal(v2.fields.buyerId, "buyer:99");
  }
});

test("startSimulator drives the complete partner lifecycle over HTTP", async () => {
  let clock = 1_000_000;
  const sim = await startSimulator({
    slug: "dropworks-local",
    items: ["plan:silver"],
    returnUrl: "http://127.0.0.1:8790/checkout.html",
    now: () => clock,
  });

  try {
    // 1. Doctor passes and never leaks the root secret.
    const report = await runDoctor(sim.env);
    assert.equal(report.ok, true);
    assert.equal(report.checks.length, 4);
    assert.ok(report.checks.every((c) => c.status === "pass"));
    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Result: READY/);
    assert.ok(!formatted.includes(sim.controller.rootSecret), "doctor output must never leak DC_ROOT_SECRET");

    // 2. SDK storefront protection + direct purchase guard.
    const dc = createDropControl(sim.env, { cacheTtlMs: 30_000, now: () => clock });
    const health = await dc.healthCheck();
    assert.equal(health.ok, true);

    const silverDirect = await dc.canBuyDirectly("plan:silver");
    assert.equal(silverDirect.allowed, false);
    assert.equal(silverDirect.allowed === false && silverDirect.reason, "protected");

    const goldDirect = await dc.canBuyDirectly("plan:gold");
    assert.deepEqual(goldDirect, { allowed: true, reason: "unprotected" });

    // 3. Purpose key isolation enforced by simulator: settlement key fails on /admin/account, admin key fails on /partner/settlement.
    const rootBytes = rootSecretFromWire(sim.controller.rootSecret)!;
    const adminCred = await purposeCredential(rootBytes, "admin", sim.controller.tenantId);
    const settleCred = await purposeCredential(rootBytes, "settlement", sim.controller.tenantId);
    const wrongAccountRes = await fetch(`${sim.origin}/admin/account`, {
      headers: { authorization: `Bearer ${settleCred}` },
    });
    assert.equal(wrongAccountRes.status, 401);
    const wrongSettleRes = await fetch(`${sim.origin}/partner/settlement`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminCred}` },
      body: JSON.stringify({ tenant: sim.controller.slug, eventId: "e1", kind: "converted", tokens: ["x"] }),
    });
    assert.equal(wrongSettleRes.status, 401);

    // 4. Mock lobby mints real signed token and builds #token= redirect URL.
    const admitRes = await fetch(`${sim.origin}/lobby/dr_local_1/admit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemRef: "plan:silver", mode: "valid" }),
    });
    assert.equal(admitRes.status, 200);
    const admitBody = (await admitRes.json()) as { ok: boolean; token: string; tokenId: string; checkoutUrl: string };
    assert.equal(admitBody.ok, true);
    const hash = new URL(admitBody.checkoutUrl).hash;
    const lifted = extractAdmissionFromHash(hash);
    assert.equal(lifted, admitBody.token);

    // 5. Offline verification succeeds for valid token, refuses tampered and foreign tokens.
    const verified = await dc.verifyAdmission(lifted!, { expectedItemRef: "plan:silver", expectedQuantity: 1 });
    assert.equal(verified.ok, true);

    const tampered = await sim.controller.mintToken({ mode: "tampered" });
    const tamperedResult = await dc.verifyAdmission(tampered.token);
    assert.equal(tamperedResult.ok, false);
    assert.equal(tamperedResult.ok === false && tamperedResult.reason, "signature_invalid");

    const foreign = await sim.controller.mintToken({ mode: "foreign" });
    const foreignResult = await dc.verifyAdmission(foreign.token);
    assert.equal(foreignResult.ok, false);
    assert.equal(foreignResult.ok === false && foreignResult.reason, "wrong_tenant");

    // 6. Settlement converts, deduplicates same eventId, flags replay on new eventId, and refuses release after conversion.
    const settled = await dc.settle({ eventId: "sub_1", kind: "converted", tokens: [admitBody.token] });
    assert.equal(settled.ok, true);
    assert.equal(settled.ok && settled.tokens[0]?.outcome, "converted");

    const sameEvent = await dc.settle({ eventId: "sub_1", kind: "converted", tokens: [admitBody.token] });
    assert.equal(sameEvent.ok, true);
    assert.equal(sameEvent.ok && sameEvent.tokens[0]?.outcome, "converted");

    const replayEvent = await dc.settle({ eventId: "sub_2", kind: "converted", tokens: [admitBody.token] });
    assert.equal(replayEvent.ok, true);
    assert.equal(replayEvent.ok && replayEvent.tokens[0]?.outcome, "replay");

    const releaseAfterConvert = await dc.settle({ eventId: "sub_3", kind: "released", tokens: [admitBody.token] });
    assert.equal(releaseAfterConvert.ok, true);
    assert.equal(releaseAfterConvert.ok && releaseAfterConvert.tokens[0]?.outcome, "already_settled");
    assert.equal(sim.controller.getSettlements().length, 4);

    // 7. Simulated outage: direct purchase fails closed, valid admission verifies offline via stale cache.
    const secondMint = await sim.controller.mintToken({ itemRef: "plan:silver" });
    const outageRes = await fetch(`${sim.origin}/__sim/state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outage: true }),
    });
    assert.equal(outageRes.status, 200);
    clock += 31_000;

    const goldOutage = await dc.canBuyDirectly("plan:gold");
    assert.equal(goldOutage.allowed, false);
    assert.equal(goldOutage.allowed === false && goldOutage.reason, "protection_unavailable");

    const offlineDuringOutage = await dc.verifyAdmission(secondMint.token, { expectedItemRef: "plan:silver" });
    assert.equal(offlineDuringOutage.ok, true);

    // 8. Recovery + ending the drop restores direct purchase.
    sim.controller.setOutage(false);
    sim.controller.setPhase("ended");
    clock += 31_000;
    const restored = await dc.canBuyDirectly("plan:silver");
    assert.deepEqual(restored, { allowed: true, reason: "unprotected" });

    // 9. Control panel & lobby HTML render cleanly.
    const panelRes = await fetch(`${sim.origin}/`);
    assert.equal(panelRes.status, 200);
    assert.match(await panelRes.text(), /Drop Control Local Simulator/);

    const lobbyRes = await fetch(`${sim.origin}/lobby/dr_local_1`);
    assert.equal(lobbyRes.status, 200);
    assert.match(await lobbyRes.text(), /Local Dev Drop/);
  } finally {
    await sim.close();
  }
});

test("runDoctor diagnoses unpaired, bad secret, unauthenticated, and unknown slug", async () => {
  const unpaired = await runDoctor({});
  assert.equal(unpaired.ok, false);
  assert.equal(unpaired.checks[0]?.id, "config");
  assert.equal(unpaired.checks[0]?.status, "fail");

  const sim = await startSimulator({ slug: "real-slug" });
  try {
    const wrongSecret = await runDoctor({
      ...sim.env,
      DC_ROOT_SECRET: randomRootSecret(),
    });
    assert.equal(wrongSecret.ok, false);
    const adminCheck = wrongSecret.checks.find((c) => c.id === "admin_account");
    assert.equal(adminCheck?.status, "fail");
    assert.match(adminCheck?.summary ?? "", /unauthenticated/);

    const wrongSlug = await runDoctor({
      ...sim.env,
      DC_TENANT_ID: "partner:wrong-slug",
    });
    assert.equal(wrongSlug.ok, false);
    const protCheck = wrongSlug.checks.find((c) => c.id === "protection_pull");
    assert.equal(protCheck?.status, "fail");
    assert.match(protCheck?.summary ?? "", /unknown_tenant/);
  } finally {
    await sim.close();
  }
});

test("parseEnvText handles comments, export prefix, and quotes", () => {
  const parsed = parseEnvText(`
    # comment
    DC_TENANT_ID="partner:acme"
    export DC_ROOT_SECRET='abc123'
    DC_ADMIN_ORIGIN=http://127.0.0.1:8787
  `);
  assert.deepEqual(parsed, {
    DC_TENANT_ID: "partner:acme",
    DC_ROOT_SECRET: "abc123",
    DC_ADMIN_ORIGIN: "http://127.0.0.1:8787",
  });
});

test("compiled CLI binary executes --help and doctor against a live simulator", async () => {
  const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const help = await execFileAsync(process.execPath, [cliPath, "--help"]);
  assert.match(help.stdout, /drop-control doctor/);
  assert.match(help.stdout, /drop-control dev/);

  const sim = await startSimulator({ slug: "cli-test", items: ["plan:silver"] });
  try {
    const okRun = await execFileAsync(process.execPath, [cliPath, "doctor", "--json"], {
      env: { ...process.env, ...sim.env },
    });
    const parsed = JSON.parse(okRun.stdout) as { ok: boolean; tenantId: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tenantId, "partner:cli-test");
  } finally {
    await sim.close();
  }
});
