/**
 * Structured audit log for `/mcp` calls (Step 16, threat model R4).
 *
 * One JSON line per call, written with `console.log` so it lands in Workers
 * Logs (`wrangler tail` / dashboard) — whom, which company, which tool, when,
 * how long, with what outcome. The line NEVER carries arguments, result
 * text, tokens, emails, names or any other personal data: only opaque IDs
 * (org/user/request) that the security questionnaire and an incident review
 * actually ask for ("who did what, for which company?"). There is
 * deliberately no database table here: logs are the append-only record, and
 * Step 17 formalises observability on top of them.
 *
 * Hardening (security audit M3):
 * - The `tool` field is allowlisted to known MCP methods and snake_case
 *   registered tool names. Caller-chosen text (an email or `sk-…` string
 *   smuggled in `params.name`, especially on pre-auth 401/403 paths where the
 *   attacker controls the whole body) becomes `"unknown"`, never log content.
 * - JSON-RPC batch arrays are audited per entry (capped), matched to batch
 *   responses by request id — a batch is never flattened to `tool: null`.
 * - Extension scope refusals (`insufficient_scope`, codes -32001/-32003)
 *   classify as `refused`, not generic `error`.
 * - Request bodies are read with a size cap before dispatch (see
 *   `src/index.ts`), so multi-megabyte pre-auth bodies are never buffered
 *   whole just to write an audit line.
 */

export type AuditOutcome = "ok" | "tool_error" | "refused" | "error";

export interface AuditEntry {
  /** ISO timestamp of the call. */
  ts: string;
  /** Verified company ID, or null when the call was refused before tenant resolution. */
  orgId: string | null;
  /** Verified user ID, or null as above. */
  userId: string | null;
  /** Tool name for `tools/call`, otherwise the JSON-RPC method (`tasks/get`, …). */
  tool: string | null;
  outcome: AuditOutcome;
  httpStatus: number;
  durationMs: number;
  requestId: string;
}

/** Maximum batch entries audited individually per HTTP request. */
export const AUDIT_BATCH_CAP = 10;

/** Request-body size cap for audit target parsing (exported for index.ts). */
export const AUDIT_BODY_CAP_BYTES = 1_000_000;

const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

/** Keeps only plain opaque IDs; anything else (names, emails, tokens) becomes null. */
function safeId(value: unknown): string | null {
  return typeof value === "string" && SAFE_ID_RE.test(value) ? value : null;
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

const KNOWN_METHODS = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/call",
  "tools/list",
  "prompts/get",
  "prompts/list",
  "resources/read",
  "resources/list",
  "resources/templates/list",
  "tasks/get",
  "tasks/update",
  "tasks/cancel",
  "events/list",
  "events/poll",
  "events/subscribe",
  "events/unsubscribe",
  "events/stream",
]);

/**
 * Allowlist for the audit `tool` field: a known MCP method, a
 * `notifications/<word>` method, or a snake_case registered tool name.
 * Anything caller-chosen that does not match (emails, `sk-…` secrets, free
 * text) becomes `"unknown"` — log injection through `params.name` is closed.
 */
export function sanitizeAuditTool(raw: unknown): string {
  if (typeof raw !== "string") {
    return "unknown";
  }
  const value = raw.trim();
  if (KNOWN_METHODS.has(value)) {
    return value;
  }
  if (/^notifications\/[a-z_]+$/.test(value)) {
    return value;
  }
  if (/^[a-z][a-z0-9_]{0,63}$/.test(value)) {
    return value;
  }
  return "unknown";
}

/**
 * Builds the single audit JSON line. Kept pure (no `console`) so unit tests
 * can assert the exact field set and the absence of secrets/PII.
 */
export function buildAuditLine(entry: AuditEntry): string {
  return JSON.stringify({
    ts: entry.ts,
    event: "mcp_tool_call",
    orgId: safeId(entry.orgId),
    userId: safeId(entry.userId),
    tool: sanitizeAuditTool(entry.tool),
    outcome: entry.outcome,
    httpStatus: safeCount(entry.httpStatus),
    durationMs: safeCount(entry.durationMs),
    requestId: safeId(entry.requestId) ?? "unknown",
  });
}

/**
 * Emits one audit line. Logging must never break a request: any failure in
 * serialisation or the console is swallowed.
 */
export function logAudit(entry: AuditEntry): void {
  try {
    console.log(buildAuditLine(entry));
  } catch {
    // Audit is best-effort by design; the MCP response is already decided.
  }
}

/**
 * Classifies the JSON-RPC outcome from an HTTP status plus, for JSON
 * responses only, the parsed payload (`error` member or a tool `isError`
 * result). Pass `payload: null` for streamed/other responses.
 *
 * Scope refusals are `refused`, not `error`: the SDK's transport-level
 * challenge answers HTTP 403 (handled above), while extension-method scope
 * guards answer in-band JSON-RPC errors carrying `insufficient_scope`
 * (message or `data.reason`, codes -32001/-32003 included).
 */
export function classifyAuditOutcome(
  httpStatus: number,
  payload: Record<string, unknown> | null,
): AuditOutcome {
  if (httpStatus === 401 || httpStatus === 403) {
    return "refused";
  }
  const error = payload?.error;
  if (error && typeof error === "object") {
    const { code, message, data } = error as {
      code?: unknown;
      message?: unknown;
      data?: unknown;
    };
    const reason =
      data && typeof data === "object"
        ? (data as { reason?: unknown }).reason
        : undefined;
    if (
      code === -32001 ||
      code === -32003 ||
      reason === "insufficient_scope" ||
      (typeof message === "string" && message.includes("insufficient_scope"))
    ) {
      return "refused";
    }
    if (httpStatus >= 500) {
      return "error";
    }
    return "error";
  }
  if (httpStatus >= 500) {
    return "error";
  }
  const result = payload?.result;
  if (
    result &&
    typeof result === "object" &&
    (result as { isError?: unknown }).isError === true
  ) {
    return "tool_error";
  }
  return "ok";
}

export interface McpCallTarget {
  method: string | null;
  /**
   * Audited target: the registered tool name for `tools/call`/`prompts/get`,
   * otherwise the JSON-RPC method itself; always allowlist-sanitised
   * (`"unknown"` when the caller supplied anything else).
   */
  tool: string;
  /** JSON-RPC request id, for matching batch response entries. */
  id: string | number | null;
}

const UNKNOWN_TARGET: McpCallTarget = { method: null, tool: "unknown", id: null };

function parseOneTarget(entry: unknown): McpCallTarget {
  if (!entry || typeof entry !== "object") {
    return { ...UNKNOWN_TARGET };
  }
  const record = entry as { method?: unknown; id?: unknown; params?: unknown };
  const method = typeof record.method === "string" ? record.method : null;
  const id =
    typeof record.id === "string" || typeof record.id === "number"
      ? record.id
      : null;
  const params =
    record.params && typeof record.params === "object"
      ? (record.params as { name?: unknown })
      : undefined;
  // `params.name` is a tool/prompt name ONLY for tools/call and prompts/get.
  // Extension methods reuse the field for other things (events/poll carries
  // the event type, e.g. "order.created") — auditing that as the tool would
  // misattribute the call, so those methods log as themselves.
  const rawCandidate =
    (method === "tools/call" || method === "prompts/get") &&
    typeof params?.name === "string"
      ? params.name
      : method;
  return { method, tool: sanitizeAuditTool(rawCandidate), id };
}

/**
 * Extracts the audited target(s) from a JSON-RPC request body — arguments
 * are never read beyond `params.name` on tools/prompts calls. Batch arrays
 * yield one target per entry (capped at {@link AUDIT_BATCH_CAP}); oversized
 * or unparseable bodies yield a single `"unknown"` target (the call is
 * still audited, unattributed).
 */
export function parseMcpCallTargets(bodyText: string): McpCallTarget[] {
  if (!bodyText || bodyText.length > AUDIT_BODY_CAP_BYTES) {
    return [{ ...UNKNOWN_TARGET }];
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return [{ ...UNKNOWN_TARGET }];
      }
      return parsed.slice(0, AUDIT_BATCH_CAP).map(parseOneTarget);
    }
    return [parseOneTarget(parsed)];
  } catch {
    return [{ ...UNKNOWN_TARGET }];
  }
}

/** First target of a (possibly batched) body; see {@link parseMcpCallTargets}. */
export function parseMcpCallTarget(bodyText: string): McpCallTarget {
  return parseMcpCallTargets(bodyText)[0] ?? { ...UNKNOWN_TARGET };
}
