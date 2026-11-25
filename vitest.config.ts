import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@qharness/shared": path.resolve(rootDir, "packages/shared/src/index.ts"),
      "@qharness/zone-engine": path.resolve(rootDir, "packages/zone-engine/src/index.ts"),
      "@qharness/runtime-daemon": path.resolve(rootDir, "packages/runtime-daemon/src/index.ts"),
      "@qharness/agent-core": path.resolve(rootDir, "packages/agent-core/src/index.ts"),
      "@qharness/server": path.resolve(rootDir, "packages/server/src/index.ts")
    }
  },
  test: {
    include: ["packages/*/tests/**/*.test.ts"],
    testTimeout: 120000,
    hookTimeout: 60000
  }
});
