export const releaseWorkerNames = {
  staging: "learn-mcp-step-18-staging",
  production: "learn-mcp-step-18",
} as const;

export function workersDevOrigin(workerName: string): string | undefined {
  const subdomain = process.env.STOCKROOM_WORKERS_DEV_SUBDOMAIN?.trim();
  if (!subdomain) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
    throw new Error("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN to the account's workers.dev subdomain label.");
  }
  return `https://${workerName}.${subdomain}.workers.dev`;
}
