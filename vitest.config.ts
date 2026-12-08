import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@expect2/hq2-plugin/server": resolve(import.meta.dirname, "src/plugin-sdk/server.ts"),
      "@expect2/hq2-plugin/client": resolve(import.meta.dirname, "src/plugin-sdk/client.tsx"),
    },
  },
  oxc: {
    jsx: {
      runtime: "automatic",
      importSource: "@opentui/react",
    },
  },
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    setupFiles: ["tests/helpers/setup-env.ts"],
    testTimeout: 30_000,
    hookTimeout: 20_000,
    pool: "forks",
  },
});
