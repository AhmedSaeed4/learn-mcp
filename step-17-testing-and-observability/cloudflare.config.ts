import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const workerName = "learn-mcp-step-17";
const workflowName = "learn-mcp-step-17-sales-report";
const betterAuthUrl = process.env.BETTER_AUTH_URL?.trim();
const policySimilarityThreshold = process.env.POLICY_SIMILARITY_THRESHOLD?.trim();

const stockroomWorker = defineWorker({
  name: workerName,
  entrypoint,
  compatibilityDate: "2026-12-10",
  exports: {
    UserState: exports.durableObject({ storage: "sqlite" }),
    CompanyEvents: exports.durableObject({ storage: "sqlite" }),
    SalesReportWorkflow: exports.workflow({ name: workflowName }),
  },
});

export default defineConfig({
  worker: {
    ...stockroomWorker,
    observability: {
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: false },
      traces: { enabled: true, headSamplingRate: 1 },
    },
    env: {
      // D1 migrations use cf d1 migrations apply <database-id> --dir ./migrations.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-17-auth",
        id: "9372ab83-f783-4469-8e00-0c93e95963a2",
      }),
      TENANT_KV: bindings.kv({ id: "2b48809d576b4ce091e9b74982951b25" }),
      HYPERDRIVE: bindings.hyperdrive({ id: "72614235a6ef47168741a603ae5f8a2c" }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "3df924dc9c6042ce9ad4f89cb018a7ed",
      }),
      AI: bindings.ai(),
      ORDER_IMPORTS_QUEUE: bindings.queue({ name: "learn-mcp-step-17-order-imports" }),
      EVENTS_QUEUE: bindings.queue({ name: "learn-mcp-step-17-events" }),
      USER_STATE: bindings.durableObject<typeof stockroomWorker, "UserState">({
        worker: stockroomWorker,
        exportName: "UserState",
      }),
      COMPANY_EVENTS: bindings.durableObject<typeof stockroomWorker, "CompanyEvents">({
        worker: stockroomWorker,
        exportName: "CompanyEvents",
      }),
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: workflowName,
        worker: stockroomWorker,
        exportName: "SalesReportWorkflow",
      }),
      BETTER_AUTH_SECRET: bindings.secret(),
      REQUEST_STATE_HMAC_SECRET: bindings.secret(),
      // The public origin can be omitted to use the request origin.
      BETTER_AUTH_URL: betterAuthUrl ? bindings.text(betterAuthUrl) : undefined,
      POLICY_SIMILARITY_THRESHOLD: policySimilarityThreshold
        ? bindings.text(policySimilarityThreshold)
        : undefined,
    },

    triggers: [
      triggers.queue({
        name: "learn-mcp-step-17-order-imports",
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
      }),
      triggers.queue({
        name: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 10,
        retryDelay: 60,
      }),
      triggers.queue({
        name: "learn-mcp-step-17-events",
        deadLetterQueue: "learn-mcp-step-17-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
      }),
      triggers.queue({
        name: "learn-mcp-step-17-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 10,
        retryDelay: 60,
      }),
    ],
  },
});
