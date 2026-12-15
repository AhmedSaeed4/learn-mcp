import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** Parses KEY=VALUE lines from a local `.dev.vars*` file without mutating `process.env`, stripping matching quotes. */
export function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) {
    return {};
  }
  const result: Record<string, string> = {};
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    let value = line.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1).trim();
    }
    result[line.slice(0, eqIdx).trim()] = value;
  }
  return result;
}

/** Updates or appends a KEY=VALUE entry inside a local git-ignored `.dev.vars*` file. */
export function upsertEnvFileVar(
  filePath: string,
  key: string,
  value: string,
): void {
  const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  let updated = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      return line;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0 && trimmed.slice(0, eqIdx).trim() === key) {
      updated = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!updated) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== "") {
      nextLines.push("");
    }
    nextLines.push(`${key}=${value}`);
  }
  writeFileSync(filePath, `${nextLines.join("\n").replace(/\n+$/, "")}\n`, "utf8");
}

/** Extracts a normalized Neon endpoint host key with any `-pooler` suffix stripped for branch isolation checks. */
export function extractNeonEndpointKey(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      "Invalid Postgres connection URL in local env config (check .dev.vars* formatting).",
    );
  }
  const [firstLabel = "", ...rest] = parsed.hostname.toLowerCase().split(".");
  const baseLabel = firstLabel.endsWith("-pooler")
    ? firstLabel.slice(0, -"-pooler".length)
    : firstLabel;
  return [baseLabel, ...rest].join(".");
}

/** Verifies a Neon test URL is distinct from all dev branch URLs in `.dev.vars` / `.dev.vars.owner`. */
export function assertIsolatedTestBranchUrl(
  testUrl: string,
  devUrls: Array<string | undefined>,
  label = "TEST_URL",
): void {
  const validDevUrls = devUrls
    .map((u) => u?.trim() ?? "")
    .filter((u) => u.length > 0);
  if (validDevUrls.length === 0) {
    throw new Error(
      `Safety abort: .dev.vars and .dev.vars.owner are missing dev branch Postgres URLs, so ${label} isolation against the dev branch cannot be verified.`,
    );
  }
  const testKey = extractNeonEndpointKey(testUrl);
  const testDb = decodeURI(new URL(testUrl).pathname.replace(/^\//, ""));
  for (const devUrl of validDevUrls) {
    if (extractNeonEndpointKey(devUrl) === testKey) {
      throw new Error(
        `Safety abort: ${label} points to the same Neon endpoint as an excluded/non-target branch (${testDb || "unknown"}). Point .dev.vars.test ONLY at Neon branch br-floral-pond-avbnqimo (${testKey}).`,
      );
    }
  }
}
