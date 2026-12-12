
import { assertIsolatedTestBranchUrl, extractNeonEndpointKey } from "./env.ts";

const neonHost = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech$/;

function databaseKey(value: string, name: string): string {
  try {
    const url = new URL(value);
    const database = decodeURI(url.pathname.slice(1));
    if (["postgres:", "postgresql:"].includes(url.protocol) && neonHost.test(url.hostname.toLowerCase()) &&
        database && !url.searchParams.has("host") && !url.searchParams.has("dbname")) {
      return JSON.stringify([extractNeonEndpointKey(value), database]);
    }
  } catch {
    // Avoid displaying connection URLs in CI output.
  }
  throw new Error(name + " must identify a Neon endpoint and an explicit Postgres database path.");
}

export function verifyCiTestEndpoints(
  candidates: Record<string, string>,
  forbiddenHosts: string | undefined,
): void {
  const hosts = (forbiddenHosts ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (!hosts.length || hosts.some((host) => !neonHost.test(host))) {
    throw new Error("Set TEST_FORBIDDEN_DEV_HOSTS to the comma-separated Neon dev endpoint hostnames.");
  }
  const forbidden = hosts.map((host) => "postgresql://" + host);
  for (const [name, value] of Object.entries(candidates)) {
    assertIsolatedTestBranchUrl(value, forbidden, name);
  }
  const connectorDatabases = [];
  for (const [connector, owner] of [
    ["TEST_CONNECTOR_DATABASE_URL", "TEST_OWNER_DATABASE_URL"],
    ["TEST_ENTERPRISE_CONNECTOR_DATABASE_URL", "TEST_ENTERPRISE_OWNER_DATABASE_URL"],
  ] as const) {
    const connectorDatabase = databaseKey(candidates[connector] ?? "", connector);
    if (connectorDatabase !== databaseKey(candidates[owner] ?? "", owner)) {
      throw new Error("Each connector and owner URL must identify the same isolated Neon endpoint and database.");
    }
    connectorDatabases.push(connectorDatabase);
  }
  if (connectorDatabases[0] === connectorDatabases[1]) {
    throw new Error("Shared and enterprise integration tests must target distinct Neon databases.");
  }
}
