export const releaseAccountId = "95ae90a2d695a1b7fb82f1859ab0fc21";
export const releaseWorkerNames = {
  staging: "learn-mcp-step-19-staging",
  production: "learn-mcp-step-19",
} as const;

export function releaseOrigin(mode: keyof typeof releaseWorkerNames, subdomain: string | undefined): string {
  if (subdomain !== "foodninja2069") {
    throw new Error("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN to the Account #4 label.");
  }
  return "https://" + releaseWorkerNames[mode] + ".foodninja2069.workers.dev";
}
