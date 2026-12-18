import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { releaseOrigin, releaseWorkerNames } from "./scripts/deployment-target.ts";
import { queueNames } from "./src/queues/names.ts";

const resources = {
  production: {
    worker: releaseWorkerNames.production,
    d1: "d09385bd-4afc-4174-b753-28c1b106ce92",
    hyperdrive: "cb254bcd05704ea89fa95451d3f2dcb3",
  },
  staging: {
    worker: releaseWorkerNames.staging,
    d1: "555d00e8-284a-44b4-b31c-efce4db8326c",
    hyperdrive: "dc1cfc4541974b2eaf1d73dbc66135db",
  },
  // Local placeholder IDs only. Hyperdrive connector URLs are supplied by
  // scripts/dev.ts or the isolated Vitest configuration at runtime.
  development: {
    worker: "learn-mcp-step-21-dev",
    d1: "00000000-0000-4000-8000-000000000211",
    hyperdrive: "00000000-0000-4000-8000-000000000212",
  },
  test: {
    worker: "learn-mcp-step-21-test",
    d1: "00000000-0000-4000-8000-000000000214",
    hyperdrive: "00000000-0000-4000-8000-000000000215",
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
      throw new Error(`Unknown Step 21 mode "${mode}". Use development, test, staging, or production.`);
  }
}

export default defineConfig(({ mode }) => {
  const isolated = mode === "staging-private" || mode === "production-private";
  const selected = workerMode(isolated ? mode.slice(0,-8) : mode);
  const resource = resources[selected];
  const isLocal = selected === "development" || selected === "test";
  const authOrigin = isLocal
    ? (selected === "development" ? process.env.BETTER_AUTH_URL?.trim() : undefined)
    : releaseOrigin(selected, process.env.STOCKROOM_WORKERS_DEV_SUBDOMAIN);

  const { csvImports, csvImportsDlq } = queueNames(resource.worker);
  const workflowName = `${resource.worker}-lifecycle`;
  // cf computes the additive SQLite migration from these exports in both modes.
  const objects = {
    UserState: exports.durableObject({ storage: "sqlite" }),
    PasswordKdf: exports.durableObject({ storage: "sqlite" }),
  };
  const inventoryWorker = defineWorker({
    name: resource.worker,
    entrypoint,
    compatibilityDate: "2026-12-14",
    exports: {
      ...objects,
      StockroomLifecycleWorkflow: exports.workflow({ name: workflowName }),
    },
  });

  return {
    worker: {
      ...inventoryWorker,
      ...(isolated ? {exports:objects} : {}),
      workersDev: !isLocal && !isolated,
      previewUrls: false,
      observability: {
        redactQueryString: true,
        logs: { enabled: !isolated, headSamplingRate: 1, invocationLogs: false },
        traces: { enabled: isLocal, headSamplingRate: 1 },
      },
      env: {
        AUTH_DB: bindings.d1({ name: `${resource.worker}-auth`, id: resource.d1 }),
        HYPERDRIVE: bindings.hyperdrive({ id: resource.hyperdrive }),
        QUEUE_NAME_PREFIX: bindings.text<string>(resource.worker),
        CSV_IMPORTS_QUEUE: isolated ? undefined : bindings.queue({ name: csvImports }),
        PASSWORD_KDF: bindings.durableObject<typeof inventoryWorker, "PasswordKdf">({
          worker: inventoryWorker,
          exportName: "PasswordKdf",
        }),
        USER_STATE: bindings.durableObject<typeof inventoryWorker, "UserState">({
          worker: inventoryWorker,
          exportName: "UserState",
        }),
        STOCKROOM_WORKFLOW: isolated ? undefined : bindings.workflow({
          name: workflowName,
          worker: inventoryWorker,
          exportName: "StockroomLifecycleWorkflow",
        }),
        BETTER_AUTH_SECRET: bindings.secret(),
        ...(selected === "staging" ? { STAGING_MAIL: bindings.secret() } : selected === "production" ? { PRODUCTION_MAIL: bindings.secret() } : {}),
        REQUEST_STATE_HMAC_SECRET: bindings.secret(),
        BETTER_AUTH_URL: authOrigin ? bindings.text(authOrigin) : undefined,
      },
      triggers: isolated ? [] : [
        triggers.queue({
          name: csvImports,
          deadLetterQueue: csvImportsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
        }),
        triggers.queue({
          name: csvImportsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 10,
          retryDelay: 60,
        }),
      ],
    },
  };
});
