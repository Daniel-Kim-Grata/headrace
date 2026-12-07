import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@headrace/core": path.resolve(import.meta.dirname, "packages/core/src/index.ts"),
      "@headrace/adapters": path.resolve(import.meta.dirname, "packages/adapters/src/index.ts"),
      "@headrace/sandboxes": path.resolve(import.meta.dirname, "packages/sandboxes/src/index.ts"),
      "@headrace/gateway": path.resolve(import.meta.dirname, "packages/gateway/src/index.ts"),
      "@headrace/cli": path.resolve(import.meta.dirname, "packages/cli/src/index.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 15_000,
  },
});
