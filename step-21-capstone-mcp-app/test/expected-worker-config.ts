function expectedWorker(
  name: string,
  workersDev: boolean,
  d1: string,
  sharedHyperdrive: string,
) {
  return {
    name,
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-14",
    compatibilityFlags: [],
    workersDev,
    previewUrls: false,
    domains: [],
    queueNamePrefix: name,
    observability: {
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: false },
      traces: { enabled: name.endsWith("-dev") || name.endsWith("-test"), headSamplingRate: 1 },
    },
    bindings: {
      AUTH_DB: { type: "d1", id: d1, name: `${name}-auth` },
      HYPERDRIVE: {
        type: "hyperdrive",
        id: sharedHyperdrive,
        hasLocalConnectionString: false,
      },
      QUEUE_NAME_PREFIX: { type: "text" },
      CSV_IMPORTS_QUEUE: { type: "queue", name: `${name}-csv-imports` },
      PASSWORD_KDF: {type:"durable-object",worker:name,exportName:"PasswordKdf"},
      USER_STATE: {
        type: "durable-object",
        worker: name,
        exportName: "UserState",
      },
      STOCKROOM_WORKFLOW: {
        type: "workflow",
        name: `${name}-lifecycle`,
        worker: name,
        exportName: "StockroomLifecycleWorkflow",
      },
      ...(name.endsWith("-staging") ? { STAGING_MAIL: { type:"secret" } } : name==="learn-mcp-step-21" ? { PRODUCTION_MAIL:{type:"secret"} } : {}),
      BETTER_AUTH_SECRET: { type: "secret" },
      REQUEST_STATE_HMAC_SECRET: { type: "secret" },
    },
    workerExports: {
      PasswordKdf: { type: "durable-object", storage: "sqlite" },
      UserState: { type: "durable-object", storage: "sqlite" },
      StockroomLifecycleWorkflow: { type: "workflow", name: `${name}-lifecycle` },
    },
    queueConsumers: [
      {
        type: "queue",
        name: `${name}-csv-imports`,
        deadLetterQueue: `${name}-csv-imports-dlq`,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
      },
      {
        type: "queue",
        name: `${name}-csv-imports-dlq`,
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
    "learn-mcp-step-21",
    true,
    "d09385bd-4afc-4174-b753-28c1b106ce92",
    "cb254bcd05704ea89fa95451d3f2dcb3",
  ),
  staging: expectedWorker(
    "learn-mcp-step-21-staging",
    true,
    "555d00e8-284a-44b4-b31c-efce4db8326c",
    "dc1cfc4541974b2eaf1d73dbc66135db",
  ),
  development: expectedWorker(
    "learn-mcp-step-21-dev",
    false,
    "00000000-0000-4000-8000-000000000211",
    "00000000-0000-4000-8000-000000000212",
  ),
  test: expectedWorker(
    "learn-mcp-step-21-test",
    false,
    "00000000-0000-4000-8000-000000000214",
    "00000000-0000-4000-8000-000000000215",
  ),
};
