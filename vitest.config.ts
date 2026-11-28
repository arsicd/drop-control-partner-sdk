import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^node:test$/,
        replacement: fileURLToPath(new URL("./test/node-test-shim.ts", import.meta.url)),
      },
      {
        find: /^@drop-control\/partner\/testing$/,
        replacement: fileURLToPath(new URL("./dist/testing.js", import.meta.url)),
      },
      {
        find: /^@drop-control\/partner\/browser$/,
        replacement: fileURLToPath(new URL("./dist/browser.js", import.meta.url)),
      },
      {
        find: /^@drop-control\/partner$/,
        replacement: fileURLToPath(new URL("./dist/index.js", import.meta.url)),
      },
    ],
  },
  test: {
    include: ["test/**/*.test.ts", "examples/**/test/**/*.test.ts"],
    environment: "node",
  },
});
