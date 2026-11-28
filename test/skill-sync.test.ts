import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SPEC_FILES = ["PROTOCOL.md", "openapi.yaml", "conformance.json"] as const;
const SKILL_SPEC_DIR = fileURLToPath(
  new URL("../skills/drop-control-integration/references/spec/", import.meta.url),
);

test("skill references/spec stays byte-identical to spec/", (t) => {
  if (!existsSync(SKILL_SPEC_DIR)) {
    t.skip("skill directory not present");
    return;
  }
  for (const name of SPEC_FILES) {
    const canonical = readFileSync(new URL(`../spec/${name}`, import.meta.url), "utf8");
    const skillCopy = readFileSync(`${SKILL_SPEC_DIR}${name}`, "utf8");
    assert.equal(skillCopy, canonical, `${name} drifted between spec/ and skill references/spec/`);
  }
});
