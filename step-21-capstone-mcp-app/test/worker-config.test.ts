import { afterEach, expect, it, vi } from "vitest";
import { step20ForbiddenResourceIds } from "../scripts/deployment-target.ts";
import { expectedWorkerConfigs } from "./expected-worker-config.ts";
import { loadWorkerConfigProjection } from "./worker-config.ts";

afterEach(() => vi.unstubAllEnvs());

it("resolves omitted and explicit production modes to the same production Worker", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "foodninja2069");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost:8787");
  const expected = {
    ...expectedWorkerConfigs.production,
    authOrigin: "https://learn-mcp-step-21.foodninja2069.workers.dev",
  };
  expect(await loadWorkerConfigProjection()).toEqual(expected);
  expect(await loadWorkerConfigProjection("production")).toEqual(expected);
});

it("binds staging only to its own verified Step 21 resources and workers.dev OAuth origin", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "foodninja2069");
  expect(await loadWorkerConfigProjection("staging")).toEqual({
    ...expectedWorkerConfigs.staging,
    authOrigin: "https://learn-mcp-step-21-staging.foodninja2069.workers.dev",
  });
});

it("uses distinct local placeholder resources for development and test (no fallback to hosted bindings)", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "foodninja2069");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost:8787");
  const devConfig = await loadWorkerConfigProjection("development");
  const testConfig = await loadWorkerConfigProjection("test");

  expect(devConfig).toEqual({
    ...expectedWorkerConfigs.development,
    authOrigin: "http://localhost:8787",
  });
  expect(testConfig).toEqual(expectedWorkerConfigs.test);

  // Local modes must never inherit staging or production D1 / Hyperdrive IDs.
  const hostedIds = new Set([
    expectedWorkerConfigs.staging.bindings.AUTH_DB.id,
    expectedWorkerConfigs.staging.bindings.HYPERDRIVE.id,
    expectedWorkerConfigs.production.bindings.AUTH_DB.id,
    expectedWorkerConfigs.production.bindings.HYPERDRIVE.id,
  ]);
  for (const local of [devConfig, testConfig]) {
    expect(hostedIds.has(String(local.bindings.AUTH_DB?.id))).toBe(false);
    expect(hostedIds.has(String(local.bindings.HYPERDRIVE?.id))).toBe(false);
    expect(local.workersDev).toBe(false);
  }
});

it("uses exactly one shared HYPERDRIVE binding per mode with no enterprise, KV, AI, or Stripe bindings", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "foodninja2069");
  const configs = await Promise.all(
    ["production", "staging", "development", "test"].map(loadWorkerConfigProjection),
  );
  for (const config of configs) {
    expect(Object.keys(config.bindings)).not.toContain("HYPERDRIVE_ENTERPRISE");
    expect(Object.keys(config.bindings)).not.toContain("TENANT_KV");
    expect(Object.keys(config.bindings)).not.toContain("AI");
    expect(Object.keys(config.bindings)).not.toContain("STRIPE_SECRET_KEY");
    expect(Object.keys(config.bindings)).not.toContain("STRIPE_WEBHOOK_SECRET");
    expect(config.bindings.HYPERDRIVE?.type).toBe("hyperdrive");
  }
});

it.each([undefined, "production", "staging"])("rejects an unset subdomain for public mode %s", async (mode) => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", undefined);
  vi.stubEnv("STOCKROOM_ALLOW_UNPINNED_BUILD", "1");
  await expect(loadWorkerConfigProjection(mode)).rejects.toThrow("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN");
});

it("uses distinct resource identities and public origins across modes", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "foodninja2069");
  const configs = await Promise.all(
    ["production", "staging", "development", "test"].map(loadWorkerConfigProjection),
  );
  const expectUnique = (values: unknown[], count: number) => {
    expect(values).toHaveLength(count);
    expect(values.every((value) => typeof value === "string" && value.length > 0)).toBe(true);
    expect(new Set(values).size).toBe(count);
  };
  expectUnique(configs.map(({ name }) => name), 4);
  expectUnique(configs.map(({ bindings }) => bindings.AUTH_DB?.id), 4);
  expectUnique(configs.map(({ bindings }) => bindings.HYPERDRIVE?.id), 4);
  expectUnique(configs.flatMap(({ queueConsumers }) => queueConsumers.map(({ name }) => name)), 8);
  expectUnique(configs.filter(({ workersDev }) => workersDev).map(({ authOrigin }) => authOrigin), 2);
});

it("rejects unknown modes instead of selecting a deployable Worker", async () => {
  await expect(loadWorkerConfigProjection("preview"))
    .rejects.toThrow('Unknown Step 21 mode "preview". Use development, test, staging, or production.');
});

it("never references Step 20 Workers or resource IDs in any mode", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "foodninja2069");
  const configs = await Promise.all(
    ["production", "staging", "development", "test"].map(loadWorkerConfigProjection),
  );
  for (const config of configs) {
    expect(config.name).toMatch(/^learn-mcp-step-21/);
    for (const id of [
      config.bindings.AUTH_DB?.id,
      config.bindings.HYPERDRIVE?.id,
    ]) {
      expect(typeof id).toBe("string");
      expect(step20ForbiddenResourceIds.has(String(id))).toBe(false);
    }
  }
});

it.each(["https://example.com", "other-account"])("rejects an unapproved subdomain %s", async (label) => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", label);
  await expect(loadWorkerConfigProjection("staging"))
    .rejects.toThrow("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN");
});
