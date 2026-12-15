export const releaseAccountId = "95ae90a2d695a1b7fb82f1859ab0fc21";
export const releaseWorkerNames = {
  staging: "learn-mcp-step-21-staging",
  production: "learn-mcp-step-21",
} as const;

export const step20ForbiddenResourceIds = new Set([
  "ed484554-b1be-433d-9bff-f24bbff2a73f",
  "f47592d1ce1c4b7ba63db514498028fd",
  "76d44b3d3edc4f97bdd50d8cb5c94e83",
  "706ed56f98f542fdb2346c9e21f2bc59",
  "cae15f3c-bacb-4f49-bcea-1943e337e35e",
  "4602c8cf124a49f3a6c6480cacf43734",
  "100284e269a54bb8af16835050c0a395",
  "b02a4341ad0b42bfaac16234a6a363af",
]);

export function isUnprovisionedResourceId(id: string | undefined): boolean {
  if (!id || !id.trim()) return true;
  return id.startsWith("PLACEHOLDER_") || /^0{8}-0{4}-4000-8000-0{12}$|^0{32}$/.test(id);
}

export function releaseOrigin(mode: keyof typeof releaseWorkerNames, subdomain: string | undefined): string {
  if (subdomain !== "foodninja2069") {
    throw new Error("Set STOCKROOM_WORKERS_DEV_SUBDOMAIN to the Account #4 label.");
  }
  return "https://" + releaseWorkerNames[mode] + ".foodninja2069.workers.dev";
}
