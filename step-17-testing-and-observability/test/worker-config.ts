import { loadAndParseConfig, type ParsedWorkerConfig } from "@cloudflare/config";
import { isAbsolute, relative, resolve, sep } from "node:path";

export async function loadWorkerConfigProjection() {
  const root = process.cwd();
  const { config } = await loadAndParseConfig(resolve(root, "cloudflare.config.ts"), {
    isPreview: false,
    mode: "test",
  });
  if (!config.worker) {
    throw new Error("Could not resolve the Step 17 Worker config for Vitest.");
  }
  return projectWorkerConfig(config.worker, root);
}

/** Project deployable declarations without copying binding values into the test Worker. */
function projectWorkerConfig(worker: ParsedWorkerConfig, root: string) {
  const bindings = Object.fromEntries(
    Object.entries(worker.env ?? {}).flatMap(([name, binding]) => {
      if (!binding || name === "BETTER_AUTH_URL") return [];
      if (name === "POLICY_SIMILARITY_THRESHOLD" && binding.type === "text") return [];
      return [[name, {
        type: binding.type,
        id: "id" in binding ? binding.id : undefined,
        name: "name" in binding ? binding.name : undefined,
        worker: "worker" in binding && typeof binding.worker === "string" ? binding.worker : undefined,
        exportName: "exportName" in binding ? binding.exportName : undefined,
        hasLocalConnectionString: binding.type === "hyperdrive"
          ? binding.dev?.connectionString !== undefined
          : undefined,
      }]];
    }),
  );
  const workerExports = Object.fromEntries(
    Object.entries(worker.exports ?? {}).map(([name, declaration]) => [
      name,
      {
        type: declaration.type,
        storage: "storage" in declaration ? declaration.storage : undefined,
        name: "name" in declaration ? declaration.name : undefined,
      },
    ]),
  );
  const queueConsumers = (worker.triggers ?? []).filter((trigger) => trigger.type === "queue");
  const authUrlBinding = worker.env?.BETTER_AUTH_URL;

  return {
    name: worker.name,
    entrypoint: typeof worker.entrypoint === "string"
      ? (isAbsolute(worker.entrypoint) ? relative(root, worker.entrypoint) : worker.entrypoint)
        .split(sep).join("/")
      : undefined,
    compatibilityDate: worker.compatibilityDate,
    compatibilityFlags: worker.compatibilityFlags ?? [],
    observability: worker.observability,
    bindings,
    authUrlCanBeOmitted: !authUrlBinding || authUrlBinding.type === "text",
    workerExports,
    queueConsumers,
  };
}
