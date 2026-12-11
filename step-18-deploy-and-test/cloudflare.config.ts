import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { releaseWorkerNames, workersDevOrigin } from "./scripts/deployment-target.ts";
import { queueNames } from "./src/queues/names.ts";

const resources = {
  production: {
    worker: releaseWorkerNames.production,
    d1: "b14e9b6b-65ab-49fa-bb0b-9f87be97ffd5",
    kv: "b9b1e3221d4549beaf0ca36383a722a4",
    sharedHyperdrive: "e9dd3f4fb89342d5b1aeb08eb6f41cf6",
    enterpriseHyperdrive: "4240e5c8280f42739f5fb820cd903ea8",
  },
  staging: {
    worker: releaseWorkerNames.staging,
    d1: "841f0b1c-ccba-45f3-a24c-9a9d69e5ac51",
    kv: "e439ead6a2a64ddca1f692e2f525df9e",
    sharedHyperdrive: "4445c79607b141cdb8dc8295bea30106",
    enterpriseHyperdrive: "7ce0f9a071c64ed586abc8b8074b0c6f",
  },
  // The local IDs are placeholders. Hyperdrive's connector URLs are supplied
  // by scripts/dev.ts or the isolated Vitest configuration at runtime.
  development: {
    worker: "learn-mcp-step-18-dev",
    d1: "00000000-0000-4000-8000-000000000181",
    kv: "00000000000000000000000000000181",
    sharedHyperdrive: "00000000000000000000000000000182",
    enterpriseHyperdrive: "00000000000000000000000000000183",
  },
  test: {
    worker: "learn-mcp-step-18-test",
    d1: "00000000-0000-4000-8000-000000000184",
    kv: "00000000000000000000000000000184",
    sharedHyperdrive: "00000000000000000000000000000185",
    enterpriseHyperdrive: "00000000000000000000000000000186",
  },
} as const;

function workerMode(mode: string | undefined): keyof typeof resources {
  switch (mode) {
    case undefined:
    case "production":
      return "production";
    case "staging":
    case "development":
    case "test":
      return mode;
    default:
      throw new Error(`Unknown Step 18 mode "${mode}". Use development, test, staging, or production.`);
  }
}

export default defineConfig(({ mode }) => {
  const selected = workerMode(mode);
  const resource = resources[selected];
  const isLocal = selected === "development" || selected === "test";
  const authOrigin = isLocal
    ? (selected === "development" ? process.env.BETTER_AUTH_URL?.trim() : undefined)
    : workersDevOrigin(resource.worker);
  if (!isLocal && !authOrigin && process.env.STOCKROOM_ALLOW_UNPINNED_BUILD !== "1") {
    throw new Error("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN for staging and production builds. Use STOCKROOM_ALLOW_UNPINNED_BUILD=1 only for a local or CI dry check.");
  }
  const policySimilarityThreshold = process.env.POLICY_SIMILARITY_THRESHOLD?.trim();

  const workflowName = `${resource.worker}-sales-report`;
  const { orderImports, orderImportsDlq, events, eventsDlq } = queueNames(resource.worker);
  const stockroomWorker = defineWorker({
    name: resource.worker,
    entrypoint,
    compatibilityDate: "2026-12-10",
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      CompanyEvents: exports.durableObject({ storage: "sqlite" }),
      SalesReportWorkflow: exports.workflow({ name: workflowName }),
    },
  });

  return {
    worker: {
      ...stockroomWorker,
      workersDev: !isLocal,
      previewUrls: false,
      observability: {
        redactQueryString: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: false },
        traces: { enabled: true, headSamplingRate: 1 },
      },
      env: {
        AUTH_DB: bindings.d1({ name: `${resource.worker}-auth`, id: resource.d1 }),
        TENANT_KV: bindings.kv({ id: resource.kv }),
        HYPERDRIVE: bindings.hyperdrive({ id: resource.sharedHyperdrive }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: resource.enterpriseHyperdrive }),
        AI: bindings.ai(),
        QUEUE_NAME_PREFIX: bindings.text<string>(resource.worker),
        ORDER_IMPORTS_QUEUE: bindings.queue({ name: orderImports }),
        EVENTS_QUEUE: bindings.queue({ name: events }),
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
        BETTER_AUTH_URL: authOrigin ? bindings.text(authOrigin) : undefined,
        POLICY_SIMILARITY_THRESHOLD: policySimilarityThreshold
          ? bindings.text(policySimilarityThreshold)
          : undefined,
      },
      triggers: [
        ...[[orderImports, orderImportsDlq], [events, eventsDlq]].flatMap(([name, deadLetterQueue]) => [
          triggers.queue({
            name,
            deadLetterQueue,
            maxBatchSize: 10,
            maxBatchTimeout: 5,
            maxRetries: 3,
          }),
          triggers.queue({
            name: deadLetterQueue,
            maxBatchSize: 10,
            maxBatchTimeout: 5,
            maxRetries: 10,
            retryDelay: 60,
          }),
        ]),
      ],
    },
  };
});
