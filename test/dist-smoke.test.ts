import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createDropControl, verifyAdmission } from "../dist/index.js";
import { extractAdmissionFromHash, stripAdmissionFromHash } from "../dist/browser.js";
import { createSimulator, runDoctor } from "../dist/testing.js";

const suite = JSON.parse(
  readFileSync(new URL("../spec/conformance.json", import.meta.url), "utf8"),
) as {
  admission: {
    defaultPublicKey: string;
    verifyCases: { token: string; expect: { ok: boolean } }[];
  };
};

test("compiled dist/ ESM artifacts export working server, browser, and testing entrypoints", async () => {
  const dc = createDropControl({});
  assert.equal(dc.status, "unpaired");
  assert.deepEqual(await dc.canBuyDirectly("plan:silver"), { allowed: true, reason: "unpaired" });

  const token = suite.admission.verifyCases[0].token;
  const verified = await verifyAdmission(token, suite.admission.defaultPublicKey);
  assert.equal(verified.ok, true);

  assert.equal(extractAdmissionFromHash(`#token=${token}`), token);
  assert.equal(stripAdmissionFromHash(`#token=${token}`), "");

  const sim = await createSimulator({ slug: "dist-smoke" });
  const report = await runDoctor(sim.envForOrigin("http://sim.local"), {
    fetch: (input, init) => sim.fetch(new Request(input, init)),
  });
  assert.equal(report.ok, true);
});

test("compiled dist/*.d.ts files never emit .ts relative import specifiers", () => {
  const distDir = new URL("../dist/", import.meta.url);
  const dtsFiles = readdirSync(distDir).filter((name) => name.endsWith(".d.ts"));
  assert.ok(dtsFiles.length > 0, "expected generated .d.ts files in dist/");
  for (const name of dtsFiles) {
    const content = readFileSync(new URL(name, distDir), "utf8");
    assert.doesNotMatch(
      content,
      /from\s+["']\.\/[^"']+\.ts["']/,
      `${name} must use .js relative specifiers for TypeScript 5.x compatibility`,
    );
  }
});
