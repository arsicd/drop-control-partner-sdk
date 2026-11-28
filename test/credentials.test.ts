import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { purposeCredential, rootSecretFromWire } from "../src/index.ts";

const ROOT = Buffer.from(
  "3f2c1a9e8b7d6c5f4e3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d",
  "hex",
);
const TENANT = "partner:acme-subs";

function reference(purpose: string, tenant: string): string {
  return (
    "dck1_" +
    createHmac("sha256", ROOT)
      .update(`drop-control/purpose-key/v1/${purpose}/${tenant}`)
      .digest("base64url")
  );
}

test("purpose keys match the contract derivation", async () => {
  assert.equal(await purposeCredential(ROOT, "admin", TENANT), reference("admin", TENANT));
  assert.equal(
    await purposeCredential(ROOT, "settlement", TENANT),
    reference("settlement", TENANT),
  );
});

test("purposes are independent and tenant scoped", async () => {
  const admin = await purposeCredential(ROOT, "admin", TENANT);
  const settlement = await purposeCredential(ROOT, "settlement", TENANT);
  const otherTenant = await purposeCredential(ROOT, "settlement", "partner:other");
  assert.notEqual(admin, settlement, "a leaked key must not do the other's work");
  assert.notEqual(settlement, otherTenant);
});

test("a root secret that is not 32 bytes is rejected", () => {
  assert.equal(rootSecretFromWire(ROOT.toString("base64url"))?.length, 32);
  assert.equal(rootSecretFromWire("too-short"), null);
  assert.equal(rootSecretFromWire("not!base64!url"), null);
});
