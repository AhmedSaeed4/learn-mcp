function expectedWorker(
  name: string,
  workersDev: boolean,
  d1: string,
  kv: string,
  sharedHyperdrive: string,
  enterpriseHyperdrive: string,
) {
  return {
    name,
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-11",
    compatibilityFlags: [],
    workersDev,
    previewUrls: false,
    domains: [],
    queueNamePrefix: name,
    observability: {
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: false },
      traces: { enabled: true, headSamplingRate: 1 },
    },
    bindings: {
      AUTH_DB: { type: "d1", id: d1, name: `${name}-auth` },
      TENANT_KV: { type: "kv", id: kv },
      HYPERDRIVE: { type: "hyperdrive", id: sharedHyperdrive, hasLocalConnectionString: false },
      HYPERDRIVE_ENTERPRISE: { type: "hyperdrive", id: enterpriseHyperdrive, hasLocalConnectionString: false },
      AI: { type: "ai" },
      QUEUE_NAME_PREFIX: { type: "text" },
      ORDER_IMPORTS_QUEUE: { type: "queue", name: `${name}-order-imports` },
      EVENTS_QUEUE: { type: "queue", name: `${name}-events` },
      USER_STATE: { type: "durable-object", worker: name, exportName: "UserState" },
      COMPANY_EVENTS: { type: "durable-object", worker: name, exportName: "CompanyEvents" },
      SALES_REPORT_WORKFLOW: {
        type: "workflow",
        worker: name,
        exportName: "SalesReportWorkflow",
        name: `${name}-sales-report`,
      },
      BETTER_AUTH_SECRET: { type: "secret" },
      REQUEST_STATE_HMAC_SECRET: { type: "secret" },
    },
    workerExports: {
      UserState: { type: "durable-object", storage: "sqlite" },
      CompanyEvents: { type: "durable-object", storage: "sqlite" },
      SalesReportWorkflow: { type: "workflow", name: `${name}-sales-report` },
    },
    queueConsumers: [
      {
        type: "queue",
        name: `${name}-order-imports`,
        deadLetterQueue: `${name}-order-imports-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
      },
      {
        type: "queue",
        name: `${name}-order-imports-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 10,
        retryDelay: 60,
      },
      {
        type: "queue",
        name: `${name}-events`,
        deadLetterQueue: `${name}-events-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
      },
      {
        type: "queue",
        name: `${name}-events-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 10,
        retryDelay: 60,
      },
    ],
  };
}

export const expectedWorkerConfigs = {
  production: expectedWorker(
    "learn-mcp-step-19", true,
    "321f91e6-777c-4e4a-a661-2ea421100e17", "e79968abf375461299c2facf9262436d",
    "44be19a4926b422e97b25330549a87f8", "0d6d17cbc4cd4d6886a9f3a8d73d98b5",
  ),
  staging: expectedWorker(
    "learn-mcp-step-19-staging", true,
    "d57f80f6-8207-4161-af25-a8a66c40e069", "d9af71ce832f44b4a2a83432fe7e3fc6",
    "3a08dc9fc6224d40bc55d63457bb52e2", "e1cbb382bfac45358b7042d17ddfa68b",
  ),
  development: expectedWorker(
    "learn-mcp-step-19-dev", false,
    "00000000-0000-4000-8000-000000000191", "00000000000000000000000000000191",
    "00000000000000000000000000000192", "00000000000000000000000000000193",
  ),
  test: expectedWorker(
    "learn-mcp-step-19-test", false,
    "00000000-0000-4000-8000-000000000194", "00000000000000000000000000000194",
    "00000000000000000000000000000195", "00000000000000000000000000000196",
  ),
};
