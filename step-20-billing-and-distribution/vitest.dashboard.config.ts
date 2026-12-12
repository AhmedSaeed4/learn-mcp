import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  oxc: { jsx: { runtime: "automatic" } },
  test: { include: ["test/dashboard/practice.test.ts","test/dashboard/plan.test.ts"] },
});
