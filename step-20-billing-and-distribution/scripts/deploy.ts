import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { releaseAccountId, releaseOrigin } from "./deployment-target.ts";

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
      "Use the Step 20 main release workflow and its production approval gate.",
    );
  }
  if (
    env.CLOUDFLARE_ACCOUNT_ID !== releaseAccountId ||
    !env.CLOUDFLARE_API_TOKEN?.trim()
  ) {
    throw new Error(
      "Configure the Step 20 environment for Cloudflare Account #4.",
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
    "Step 20 " + sha,
  ];
}

/** Existing Workers keep their own secrets. Only an explicit bootstrap may supply all four. */
export function withBootstrapFile<T>(
  env: NodeJS.ProcessEnv,
  run: (extra: string[]) => T,
): T {
  const auth = env.BOOTSTRAP_AUTH;
  const hmac = env.BOOTSTRAP_HMAC;
  const stripe = env.BOOTSTRAP_STRIPE;
  const webhook = env.BOOTSTRAP_WEBHOOK;
  if (
    !auth &&
    !hmac &&
    !stripe &&
    !webhook &&
    env.STOCKROOM_BOOTSTRAP_RELEASE !== "true"
  )
    return run([]);
  if (
    env.STOCKROOM_BOOTSTRAP_RELEASE !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    env.STOCKROOM_SMOKE_TOKEN ||
    !auth ||
    !hmac ||
    auth.trim().length < 32 ||
    hmac.trim().length < 32 ||
    auth === hmac ||
    !/^sk_test_[A-Za-z0-9]{16,}$/.test(stripe ?? "") ||
    !/^whsec_[A-Za-z0-9]{16,}$/.test(webhook ?? "") ||
    new Set([auth, hmac, stripe, webhook]).size !== 4
  ) {
    throw new Error(
      "Initial Worker secrets require a first-attempt bootstrap with four valid distinct bindings.",
    );
  }
  const directory = mkdtempSync(join(tmpdir(), "stockroom-bootstrap-"));
  const path = join(directory, "bindings.json");
  try {
    writeFileSync(
      path,
      JSON.stringify({
        BETTER_AUTH_SECRET: auth,
        REQUEST_STATE_HMAC_SECRET: hmac,
        STRIPE_SECRET_KEY: stripe,
        STRIPE_WEBHOOK_SECRET: webhook,
      }),
      { mode: 0o600, flag: "wx" },
    );
    return run(["--secrets-file", path]);
  } finally {
    rmSync(path, { force: true });
    rmdirSync(directory);
  }
}

if (import.meta.main) {
  const args = deploymentArgs(process.argv.slice(2), process.env);
  const {
    BOOTSTRAP_AUTH,
    BOOTSTRAP_HMAC,
    BOOTSTRAP_STRIPE,
    BOOTSTRAP_WEBHOOK,
    ...childEnv
  } = process.env;
  const result = withBootstrapFile(process.env, (extra) =>
    spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args, ...extra], {
      stdio: "inherit",
      env: childEnv,
    }),
  );
  process.exitCode = result.status ?? 1;
}
