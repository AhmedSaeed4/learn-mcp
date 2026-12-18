import {before,pinned,deploymentReceipt} from "./production-release.ts";
import {tmpdir} from "node:os";
import {appendFileSync,mkdtempSync,readFileSync,rmSync} from "node:fs";
import {productionTarget,stagingTarget,check} from "./staging-guard.ts";
import {checkObjectBindings,continuity} from "./staging-guard.ts";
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
  if (env.PRODUCTION_MAIL || env.STAGING_MAIL || env.BETTER_AUTH_SECRET || env.REQUEST_STATE_HMAC_SECRET || env.STOCKROOM_BOOTSTRAP_RELEASE === "true" || env.BOOTSTRAP_AUTH || env.BOOTSTRAP_HMAC) {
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
  validateReleaseOutput(mode);
  const target=mode==="production"?productionTarget:stagingTarget;
  const old=pinned(process.env);
  if(mode==="production") check(old.version===process.env.PRODUCTION_CHECKED_VERSION);
  continuity(old,await before(process.env,target),old.version,false);

  const { BOOTSTRAP_AUTH, BOOTSTRAP_HMAC, ...childEnv } = process.env;
  const deploy = (env:NodeJS.ProcessEnv) => withBootstrapFile(process.env, (extra) =>
    spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args, ...extra], {
      stdio: "inherit", env,
    }),
  );
  {
    const output=process.env.GITHUB_OUTPUT;
    check(output);
    const directory=mkdtempSync(resolve(tmpdir(),"step21-deploy-"));
    const receipt=resolve(directory,"receipt.jsonl");
    try {
      const result=deploy({...childEnv,GITHUB_OUTPUT:undefined,
        WRANGLER_OUTPUT_FILE_DIRECTORY:undefined,WRANGLER_OUTPUT_FILE_PATH:receipt});
      check(!result.error && result.status===0);
      const version=deploymentReceipt(readFileSync(receipt,"utf8"),old.version,target);
      appendFileSync(output,"version="+version+"\n");
    } finally {
      rmSync(directory,{recursive:true,force:true});
    }
  }
}

export function validateReleaseOutput(mode:"production"|"staging") {
  const target=mode==="production"?productionTarget:stagingTarget;
  const read=(p:string)=>JSON.parse(readFileSync(resolve(".cloudflare/output/v1",p),"utf8"));
  const ctx=read("config.json").buildContext;
  const w=read("workers/default/worker.config.json");
  checkObjectBindings(w);
  check(ctx.mode===mode && ctx.isPreview===false && w.name===target.worker &&
    w.workersDev===true && w.previewUrls===false && !w.domains?.length && !w.routes?.length &&
    w.env.AUTH_DB.id===target.d1 && w.env.HYPERDRIVE.id===target.hd &&
    w.env.BETTER_AUTH_URL.value===target.origin && w.env.QUEUE_NAME_PREFIX.value===target.worker &&
    target.runtimeKeys.every(k=>w.env[k].type==="secret") && w.triggers.length===2 &&
    w.env.CSV_IMPORTS_QUEUE.name===target.worker+"-csv-imports" &&
    w.env.STOCKROOM_WORKFLOW.worker===target.worker && w.env.STOCKROOM_WORKFLOW.name===target.worker+"-lifecycle" &&
    w.env.USER_STATE.worker===target.worker && w.observability.traces.enabled===false &&
    w.triggers.every((trigger:{type:string;name:string},i:number)=>trigger.type==="queue" &&
      trigger.name===target.worker+"-csv-imports"+(i?"-dlq":"")) &&
    w.triggers[0].deadLetterQueue===w.triggers[1].name);
}
