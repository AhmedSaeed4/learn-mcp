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
    compatibilityDate: "2026-12-10",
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
    "learn-mcp-step-18", true,
    "b14e9b6b-65ab-49fa-bb0b-9f87be97ffd5", "b9b1e3221d4549beaf0ca36383a722a4",
    "e9dd3f4fb89342d5b1aeb08eb6f41cf6", "4240e5c8280f42739f5fb820cd903ea8",
  ),
  staging: expectedWorker(
    "learn-mcp-step-18-staging", true,
    "841f0b1c-ccba-45f3-a24c-9a9d69e5ac51", "e439ead6a2a64ddca1f692e2f525df9e",
    "4445c79607b141cdb8dc8295bea30106", "7ce0f9a071c64ed586abc8b8074b0c6f",
  ),
  development: expectedWorker(
    "learn-mcp-step-18-dev", false,
    "00000000-0000-4000-8000-000000000181", "00000000000000000000000000000181",
    "00000000000000000000000000000182", "00000000000000000000000000000183",
  ),
  test: expectedWorker(
    "learn-mcp-step-18-test", false,
    "00000000-0000-4000-8000-000000000184", "00000000000000000000000000000184",
    "00000000000000000000000000000185", "00000000000000000000000000000186",
  ),
};
