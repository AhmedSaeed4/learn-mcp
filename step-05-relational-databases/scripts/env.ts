import { existsSync, readFileSync } from "node:fs";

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

/** Extracts a normalized Neon endpoint host key with any `-pooler` suffix stripped for branch isolation checks. */
export function extractNeonEndpointKey(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const [firstLabel = "", ...rest] = parsed.hostname.toLowerCase().split(".");
  const baseLabel = firstLabel.endsWith("-pooler")
    ? firstLabel.slice(0, -"-pooler".length)
    : firstLabel;
  return [baseLabel, ...rest].join(".");
}

/** Verifies a Neon test URL is distinct from `.dev.vars` `DATABASE_URL` (comparing endpoint IDs without `-pooler`). */
export function assertIsolatedTestBranchUrl(
  testUrl: string,
  devUrl: string | undefined,
): void {
  const trimmedDevUrl = devUrl?.trim();
  if (!trimmedDevUrl) {
    throw new Error(
      "Safety abort: .dev.vars is missing DATABASE_URL, so test isolation against the dev branch cannot be verified.",
    );
  }
  if (extractNeonEndpointKey(testUrl) === extractNeonEndpointKey(trimmedDevUrl)) {
    throw new Error(
      "Safety abort: TEST_DATABASE_URL points to the same Neon endpoint as .dev.vars DATABASE_URL (dev branch). Point .dev.vars.test ONLY at the Neon 'test' branch.",
    );
  }
}
