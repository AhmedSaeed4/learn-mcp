import { afterEach, expect, it, vi } from "vitest";
import { expectedWorkerConfigs } from "./expected-worker-config.ts";
import { loadWorkerConfigProjection } from "./worker-config.ts";

afterEach(() => vi.unstubAllEnvs());

it("resolves omitted and explicit production modes to the same production Worker", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "example-account");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost:8787");
  const expected = {
    ...expectedWorkerConfigs.production,
    authOrigin: "https://learn-mcp-step-18.example-account.workers.dev",
  };
  expect(await loadWorkerConfigProjection()).toEqual(expected);
  expect(await loadWorkerConfigProjection("production")).toEqual(expected);
});

it("binds staging only to its own resources and workers.dev OAuth origin", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "example-account");
  expect(await loadWorkerConfigProjection("staging")).toEqual({
    ...expectedWorkerConfigs.staging,
    authOrigin: "https://learn-mcp-step-18-staging.example-account.workers.dev",
  });
});

it("uses distinct local resources for development and test", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "example-account");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost:8787");
  expect(await loadWorkerConfigProjection("development")).toEqual({
    ...expectedWorkerConfigs.development,
    authOrigin: "http://localhost:8787",
  });
  expect(await loadWorkerConfigProjection("test")).toEqual(expectedWorkerConfigs.test);
});

it.each([undefined, "production", "staging"])("rejects an unset subdomain for public mode %s", async (mode) => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", undefined);
  vi.stubEnv("STOCKROOM_ALLOW_UNPINNED_BUILD", undefined);
  await expect(loadWorkerConfigProjection(mode)).rejects.toThrow("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN");
});

it("allows an explicitly unpinned dry build without an account subdomain", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", undefined);
  vi.stubEnv("STOCKROOM_ALLOW_UNPINNED_BUILD", "1");
  expect(await loadWorkerConfigProjection("production")).toEqual(expectedWorkerConfigs.production);
  expect(await loadWorkerConfigProjection("staging")).toEqual(expectedWorkerConfigs.staging);
});

it("uses distinct resource identities and public origins across modes", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "example-account");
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
  expectUnique(configs.map(({ bindings }) => bindings.TENANT_KV?.id), 4);
  expectUnique(configs.flatMap(({ bindings }) =>
    [bindings.HYPERDRIVE?.id, bindings.HYPERDRIVE_ENTERPRISE?.id]), 8);
  expectUnique(configs.flatMap(({ queueConsumers }) => queueConsumers.map(({ name }) => name)), 16);
  expectUnique(configs.map(({ workerExports }) => workerExports.SalesReportWorkflow?.name), 4);
  expectUnique(configs.filter(({ workersDev }) => workersDev).map(({ authOrigin }) => authOrigin), 2);
});

it("rejects unknown modes instead of selecting a deployable Worker", async () => {
  await expect(loadWorkerConfigProjection("preview"))
    .rejects.toThrow('Unknown Step 18 mode "preview". Use development, test, staging, or production.');
});

it("rejects an invalid workers.dev subdomain", async () => {
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", "https://example.com");
  await expect(loadWorkerConfigProjection("staging"))
    .rejects.toThrow("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN");
});
