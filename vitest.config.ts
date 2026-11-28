import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: [{ find: /^node:test$/, replacement: "vitest" }] },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
