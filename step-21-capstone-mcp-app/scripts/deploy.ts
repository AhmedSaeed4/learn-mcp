import {accountReader,installed} from "./staging-guard.ts";
import { loadAndParseConfig, type ParsedWorkerConfig } from "@cloudflare/config";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  isUnprovisionedResourceId,
  releaseAccountId,
  releaseOrigin,
  releaseWorkerNames,
  step20ForbiddenResourceIds,
} from "./deployment-target.ts";

/** The workflow verifies the live main SHA and GitHub approval before invoking this wrapper. */
export function deploymentArgs(args: string[], env: NodeJS.ProcessEnv) {
  const [mode, ...extra] = args;
  const sha = env.GITHUB_SHA ?? "";
  if (
    (mode !== "staging" && mode !== "production") ||
    extra.length ||
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "") ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    env.STOCKROOM_RELEASE_MODE !== mode ||
    (mode === "production" && env.STOCKROOM_APPROVED_SHA !== sha)
  ) {
    throw new Error(
      "Use the Step 21 main release workflow and its production approval gate.",
    );
  }
  if (
    env.CLOUDFLARE_ACCOUNT_ID !== releaseAccountId ||
    !env.CLOUDFLARE_API_TOKEN?.trim()
  ) {
    throw new Error(
      "Configure the Step 21 environment for Cloudflare Account #4.",
    );
  }
  releaseOrigin(mode, env.STOCKROOM_WORKERS_DEV_SUBDOMAIN);
  return [
    "deploy",
    "--prebuilt",
    "--mode",
    mode,
    "--no-provision",
    "--message",
    "Step 21 " + sha,
  ];
}

/** Existing Workers keep their own secrets. No release can replace them. */
export function withBootstrapFile<T>(
  env: NodeJS.ProcessEnv,
  run: (extra: string[]) => T,
): T {
  if (env.STOCKROOM_BOOTSTRAP_RELEASE === "true" || env.BOOTSTRAP_AUTH || env.BOOTSTRAP_HMAC) {
    throw new Error("Bootstrap disabled until isolated provisioning is established.");
  }
  return run([]);
}

export function assertValidWorkerBindings(
  mode: "staging" | "production",
  worker: ParsedWorkerConfig | undefined,
): void {
  if (!worker) {
    throw new Error("Missing Step 21 Worker config.");
  }
  if (worker.name !== releaseWorkerNames[mode]) {
    throw new Error(
      `Expected Worker ${releaseWorkerNames[mode]}, got ${worker.name ?? "undefined"}.`,
    );
  }
  const resourceBindings = [
    ["AUTH_DB", worker.env?.AUTH_DB],
    ["HYPERDRIVE", worker.env?.HYPERDRIVE],
  ] as const;
  for (const [label, binding] of resourceBindings) {
    const id = binding && "id" in binding ? binding.id : undefined;
    if (typeof id !== "string" || isUnprovisionedResourceId(id)) {
      throw new Error(
        `Step 21 ${mode} binding ${label} still uses a placeholder ID. Provision real Step 21 Cloudflare resources before deploying.`,
      );
    }
    if (step20ForbiddenResourceIds.has(id)) {
      throw new Error(
        `Safety abort: Step 21 ${mode} binding ${label} references a Step 20 resource ID.`,
      );
    }
  }
}

export async function assertDeployableConfig(
  mode: "staging" | "production",
  configPath = resolve("cloudflare.config.ts"),
): Promise<void> {
  const { config } = await loadAndParseConfig(configPath, {
    isPreview: false,
    mode,
  });
  assertValidWorkerBindings(mode, config.worker);
}

if (import.meta.main) {
  const args = deploymentArgs(process.argv.slice(2), process.env);
  const mode = process.argv[2] as "staging" | "production";
  await assertDeployableConfig(mode);
  if (mode === "staging") await installed(accountReader(process.env));
  const { BOOTSTRAP_AUTH, BOOTSTRAP_HMAC, ...childEnv } = process.env;
  const result = withBootstrapFile(process.env, (extra) =>
    spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args, ...extra], {
      stdio: "inherit",
      env: childEnv,
    }),
  );
  process.exitCode = result.status ?? 1;
}
