import { expect, it } from "vitest";
import { expectedStep17WorkerConfig } from "./expected-worker-config.ts";
import { loadWorkerConfigProjection } from "./worker-config.ts";

it("preserves the Step 17 Worker bindings, SQLite exports, and Queue consumers", async () => {
  expect(await loadWorkerConfigProjection()).toEqual(expectedStep17WorkerConfig);
});
