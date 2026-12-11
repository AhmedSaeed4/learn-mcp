import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (!args.includes("--allow-ungated")) {
  console.error("Use the approved CI release or an explicit prebuilt deployment. For an ungated local deployment, pass npm run deploy -- --allow-ungated.");
  process.exit(1);
}

const build = spawnSync(process.execPath, ["scripts/build-widgets.ts"], { stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const deployment = spawnSync(process.execPath, [
  "node_modules/cf/bin/cf", "deploy", "--mode", "production",
  ...args.filter((arg) => arg !== "--allow-ungated"),
], { stdio: "inherit" });
process.exitCode = deployment.status ?? 1;
