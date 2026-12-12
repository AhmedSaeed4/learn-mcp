import { defineConfig } from "vitest/config";

/**
 * DB-free, offline unit test configuration for GitHub Actions CI (`npm run test:unit`).
 * Runs without `.dev.vars.test`, Neon Postgres, or Cloudflare remote bindings.
 */
export default defineConfig({
  envDir: false,
  test: {
    include: [
      "test/worker-config.test.ts",
      "test/release-cli.offline.ts",
      "test/release.unit.test.ts",
      "test/telemetry/unit.test.ts",
      "test/embeddings/**/*.test.ts",
      "test/events/unit.test.ts",
      "test/queues/unit.test.ts",
      "test/reports/**/*.test.ts",
      "test/skills/**/*.test.ts",
      "test/tasks/unit.test.ts",
      "test/widgets/**/*.test.ts",
      "test/security/unit.test.ts",
    ],
  },
});
