import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { releaseOrigin, releaseWorkerNames } from "./scripts/deployment-target.ts";
import { queueNames } from "./src/queues/names.ts";

const distribution = process.env.STOCKROOM_DISTRIBUTION ?? "private";
if (distribution !== "private" && distribution !== "chatgpt-public") {
  throw new Error("Unsupported Stockroom distribution profile");
}

const resources = {
  production: {
    worker: releaseWorkerNames.production,
    d1: "ed484554-b1be-433d-9bff-f24bbff2a73f",
    kv: "f47592d1ce1c4b7ba63db514498028fd",
    sharedHyperdrive: "76d44b3d3edc4f97bdd50d8cb5c94e83",
    enterpriseHyperdrive: "706ed56f98f542fdb2346c9e21f2bc59",
  },
  staging: {
    worker: releaseWorkerNames.staging,
    d1: "cae15f3c-bacb-4f49-bcea-1943e337e35e",
    kv: "4602c8cf124a49f3a6c6480cacf43734",
    sharedHyperdrive: "100284e269a54bb8af16835050c0a395",
    enterpriseHyperdrive: "b02a4341ad0b42bfaac16234a6a363af",
  },
  // The local IDs are placeholders. Hyperdrive's connector URLs are supplied
  // by scripts/dev.ts or the isolated Vitest configuration at runtime.
  development: {
    worker: "learn-mcp-step-20-dev",
    d1: "00000000-0000-4000-8000-000000000201",
    kv: "00000000000000000000000000000201",
    sharedHyperdrive: "00000000000000000000000000000202",
    enterpriseHyperdrive: "00000000000000000000000000000203",
  },
  test: {
    worker: "learn-mcp-step-20-test",
    d1: "00000000-0000-4000-8000-000000000204",
    kv: "00000000000000000000000000000204",
    sharedHyperdrive: "00000000000000000000000000000205",
    enterpriseHyperdrive: "00000000000000000000000000000206",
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
      throw new Error(`Unknown Step 20 mode "${mode}". Use development, test, staging, or production.`);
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
    compatibilityDate: "2026-12-12",
    exports: {
      CompanyCredits: exports.durableObject({ storage: "sqlite" }),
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
        DISTRIBUTION: bindings.text<string>(distribution),
        PORTAL_CONFIGURATION: bindings.text<string>(process.env.STEP20_PORTAL_CONFIGURATION || "unconfigured"),
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        COMPANY_CREDITS: bindings.durableObject<typeof stockroomWorker, "CompanyCredits">({
          worker: stockroomWorker, exportName: "CompanyCredits",
        }),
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
