import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  base64urlDecode,
  base64urlEncode,
  decodeUnverified,
  purposeCredential,
  rootSecretFromWire,
  verifyAdmission,
  type Purpose,
} from "../src/index.ts";

type ConformanceSuite = {
  version: number;
  base64url: {
    valid: { name: string; hex: string; encoded: string }[];
    invalid: { name: string; encoded: string }[];
  };
  credentials: {
    valid: {
      name: string;
      rootSecret: string;
      tenantId: string;
      purpose: Purpose;
      expected: string;
    }[];
    invalidRootSecrets: { name: string; rootSecret: string }[];
  };
  admission: {
    defaultPublicKey: string;
    verifyCases: {
      name: string;
      token: string;
      publicKey?: string;
      expect:
        | {
            ok: true;
            fields: {
              tenant: string;
              drop: string;
              itemRef: string;
              quantity: number;
              tokenId: string;
              issuedAt: number;
              buyerId: string | null;
            };
          }
        | { ok: false; reason: string };
    }[];
    decodeUnverifiedCases: {
      name: string;
      token: string;
      expect: {
        tenant: string;
        drop: string;
        itemRef: string;
        quantity: number;
        tokenId: string;
        issuedAt: number;
        buyerId: string | null;
      } | null;
    }[];
  };
};

const suite = JSON.parse(
  readFileSync(new URL("../spec/conformance.json", import.meta.url), "utf8"),
) as ConformanceSuite;

test("conformance: base64url valid roundtrips", () => {
  for (const vector of suite.base64url.valid) {
    const bytes = Buffer.from(vector.hex, "hex");
    assert.equal(base64urlEncode(bytes), vector.encoded, vector.name);
    const decoded = base64urlDecode(vector.encoded);
    assert.ok(decoded !== null, `expected decode to succeed: ${vector.name}`);
    assert.equal(Buffer.from(decoded).toString("hex"), vector.hex, vector.name);
  }
});

test("conformance: base64url rejects invalid and non-canonical inputs", () => {
  for (const vector of suite.base64url.invalid) {
    assert.equal(base64urlDecode(vector.encoded), null, vector.name);
  }
});

test("conformance: purpose-key credential derivation", async () => {
  for (const vector of suite.credentials.valid) {
    const root = rootSecretFromWire(vector.rootSecret);
    assert.ok(root !== null, `expected valid root secret: ${vector.name}`);
    const derived = await purposeCredential(root, vector.purpose, vector.tenantId);
    assert.equal(derived, vector.expected, vector.name);
  }
});

test("conformance: invalid root secrets are rejected", () => {
  for (const vector of suite.credentials.invalidRootSecrets) {
    assert.equal(rootSecretFromWire(vector.rootSecret), null, vector.name);
  }
});

test("conformance: admission verification vectors", async () => {
  for (const vector of suite.admission.verifyCases) {
    const publicKey = vector.publicKey ?? suite.admission.defaultPublicKey;
    const result = await verifyAdmission(vector.token, publicKey);
    if (vector.expect.ok) {
      assert.equal(result.ok, true, vector.name);
      if (!result.ok) continue;
      assert.deepEqual(result.fields, vector.expect.fields, vector.name);
    } else {
      assert.equal(result.ok, false, vector.name);
      if (result.ok) continue;
      assert.equal(result.reason, vector.expect.reason, vector.name);
    }
  }
});

test("conformance: unverified decode vectors", () => {
  for (const vector of suite.admission.decodeUnverifiedCases) {
    assert.deepEqual(decodeUnverified(vector.token), vector.expect, vector.name);
  }
});
