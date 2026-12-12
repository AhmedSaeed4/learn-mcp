import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { releaseOrigin, releaseWorkerNames } from "./scripts/deployment-target.ts";
import { queueNames } from "./src/queues/names.ts";

const resources = {
  production: {
    worker: releaseWorkerNames.production,
    d1: "321f91e6-777c-4e4a-a661-2ea421100e17",
    kv: "e79968abf375461299c2facf9262436d",
    sharedHyperdrive: "44be19a4926b422e97b25330549a87f8",
    enterpriseHyperdrive: "0d6d17cbc4cd4d6886a9f3a8d73d98b5",
  },
  staging: {
    worker: releaseWorkerNames.staging,
    d1: "d57f80f6-8207-4161-af25-a8a66c40e069",
    kv: "d9af71ce832f44b4a2a83432fe7e3fc6",
    sharedHyperdrive: "3a08dc9fc6224d40bc55d63457bb52e2",
    enterpriseHyperdrive: "e1cbb382bfac45358b7042d17ddfa68b",
  },
  // The local IDs are placeholders. Hyperdrive's connector URLs are supplied
  // by scripts/dev.ts or the isolated Vitest configuration at runtime.
  development: {
    worker: "learn-mcp-step-19-dev",
    d1: "00000000-0000-4000-8000-000000000191",
    kv: "00000000000000000000000000000191",
    sharedHyperdrive: "00000000000000000000000000000192",
    enterpriseHyperdrive: "00000000000000000000000000000193",
  },
  test: {
    worker: "learn-mcp-step-19-test",
    d1: "00000000-0000-4000-8000-000000000194",
    kv: "00000000000000000000000000000194",
    sharedHyperdrive: "00000000000000000000000000000195",
    enterpriseHyperdrive: "00000000000000000000000000000196",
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
      throw new Error(`Unknown Step 19 mode "${mode}". Use development, test, staging, or production.`);
  }
}

export default defineConfig(({ mode }) => {
  const selected = workerMode(mode);
  const resource = resources[selected];
  const isLocal = selected === "development" || selected === "test";
  const authOrigin = isLocal
    ? (selected === "development" ? process.env.BETTER_AUTH_URL?.trim() : undefined)
    : releaseOrigin(selected, process.env.STOCKROOM_WORKERS_DEV_SUBDOMAIN);
  const policySimilarityThreshold = process.env.POLICY_SIMILARITY_THRESHOLD?.trim();

  const workflowName = `${resource.worker}-sales-report`;
  const { orderImports, orderImportsDlq, events, eventsDlq } = queueNames(resource.worker);
  const stockroomWorker = defineWorker({
    name: resource.worker,
    entrypoint,
    compatibilityDate: "2026-12-11",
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
