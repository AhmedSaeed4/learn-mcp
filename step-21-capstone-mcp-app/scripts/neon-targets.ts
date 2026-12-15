import { normalizeDatabaseUrl } from "../src/db/client.ts";
import { extractNeonEndpointKey } from "./env.ts";

export const STEP21_NEON_PROJECT = "stockroom-part-4" as const;
export const STEP21_NEON_PROJECT_ID = "small-hall-05859873" as const;
export const STEP21_NEON_DATABASE = "neondb" as const;
export const STEP21_NEON_OWNER_ROLE = "neondb_owner" as const;
export const STEP21_NEON_CONNECTOR_ROLE = "stockroom_app" as const;

export type NeonExpectedRole =
  | typeof STEP21_NEON_OWNER_ROLE
  | typeof STEP21_NEON_CONNECTOR_ROLE;

/**
 * Trusted non-secret Neon branch-to-endpoint mapping for project `small-hall-05859873`.
 * Every branch runs Postgres 17 with database `neondb`. Before updating any entry here,
 * verify the new branch ID and direct `.neon.tech` endpoint hostname directly from
 * Neon project `stockroom-part-4` (`small-hall-05859873`) — never accept an unverified
 * hostname twice from CLI args or local env files.
 */
export const STEP21_NEON_BRANCHES = {
  development: {
    branchId: "br-small-silence-av9zzgej",
    endpoint: "ep-dry-voice-aviqzedh.c-11.us-east-1.aws.neon.tech",
    database: STEP21_NEON_DATABASE,
  },
  test: {
    branchId: "br-floral-pond-avbnqimo",
    endpoint: "ep-old-river-avfyofuk.c-11.us-east-1.aws.neon.tech",
    database: STEP21_NEON_DATABASE,
  },
  staging: {
    branchId: "br-divine-dream-av27m9wo",
    endpoint: "ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech",
    database: STEP21_NEON_DATABASE,
  },
  production: {
    branchId: "br-delicate-dawn-avtrpoo5",
    endpoint: "ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech",
    database: STEP21_NEON_DATABASE,
  },
} as const;

export type NeonTargetMode = keyof typeof STEP21_NEON_BRANCHES;

export const NEON_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech$/;

export interface ValidatedNeonUrl {
  normalizedUrl: string;
  endpointKey: string;
  hostname: string;
  database: string;
  role: string;
  isPooled: boolean;
}

/**
 * Rejects unknown or misspelled CLI flags so typos like `--staigng` or `--tst`
 * can never fall back to the default `development` target.
 */
export function assertOnlyAllowedFlags(
  args: string[],
  booleanFlags: readonly string[],
  valueFlags: readonly string[],
  scriptName: string,
): void {
  const boolSet = new Set(booleanFlags);
  const valueSet = new Set(valueFlags);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("-")) {
      const eqIdx = arg.indexOf("=");
      const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
      if (boolSet.has(flagName)) {
        if (eqIdx !== -1) {
          throw new Error(`${scriptName}: flag "${flagName}" does not take a value.`);
        }
        continue;
      }
      if (valueSet.has(flagName)) {
        if (eqIdx === -1) {
          const next = args[i + 1];
          if (!next || next.startsWith("-")) {
            throw new Error(`${scriptName}: flag "${flagName}" requires a value.`);
          }
          i++;
        } else if (!arg.slice(eqIdx + 1).trim()) {
          throw new Error(`${scriptName}: flag "${flagName}" requires a non-empty value.`);
        }
        continue;
      }
      throw new Error(
        `${scriptName}: unknown or misspelled flag "${arg}". No fallback target is permitted.`,
      );
    }
    throw new Error(
      `${scriptName}: unexpected positional argument "${arg}".`,
    );
  }
}

/**
 * Validates a Neon Postgres URL against Step 21's trusted branch-to-endpoint mapping,
 * required database (`neondb`), required role (`neondb_owner` vs `stockroom_app`), and
 * direct/pooled constraints BEFORE any socket connection or SQL query.
 */
export function validateStep21NeonUrl(
  rawUrl: string,
  options: {
    label: string;
    expectedMode?: NeonTargetMode;
    expectedRole?: NeonExpectedRole;
    requireDirectHost?: boolean;
    expectedDatabase?: string;
    requireNeonHost?: boolean;
  },
): ValidatedNeonUrl {
  const normalizedUrl = normalizeDatabaseUrl(rawUrl, {
    forWorkersRuntime: false,
    requireDirectHost: options.requireDirectHost ?? true,
  });
  const parsed = new URL(normalizedUrl);
  const hostname = parsed.hostname.toLowerCase();
  const firstLabel = hostname.split(".")[0] ?? "";
  const isPooled = firstLabel.endsWith("-pooler");

  if ((options.requireNeonHost ?? true) && !NEON_HOST_RE.test(hostname)) {
    throw new Error(
      `${options.label} must target a Neon (*.neon.tech) endpoint.`,
    );
  }
  if (parsed.searchParams.has("host") || parsed.searchParams.has("dbname")) {
    throw new Error(
      `${options.label} must not override Postgres host or dbname in query parameters.`,
    );
  }

  const database = decodeURI(parsed.pathname.replace(/^\//, ""));
  const expectedDb = options.expectedDatabase ?? STEP21_NEON_DATABASE;
  if (database !== expectedDb) {
    throw new Error(
      `${options.label} targets database "${database || "(none)"}" instead of "${expectedDb}".`,
    );
  }

  const role = decodeURIComponent(parsed.username || "");
  if (options.expectedRole && role !== options.expectedRole) {
    throw new Error(
      `${options.label} must use Postgres role "${options.expectedRole}" (got "${role || "none"}").`,
    );
  }

  const endpointKey = extractNeonEndpointKey(normalizedUrl);
  if (options.expectedMode) {
    const trusted = STEP21_NEON_BRANCHES[options.expectedMode];
    if (endpointKey !== trusted.endpoint) {
      throw new Error(
        `Safety abort: ${options.label} endpoint "${hostname}" does not match trusted Step 21 ${options.expectedMode} endpoint "${trusted.endpoint}" (${trusted.branchId}).`,
      );
    }
  }

  return {
    normalizedUrl,
    endpointKey,
    hostname,
    database,
    role,
    isPooled,
  };
}
