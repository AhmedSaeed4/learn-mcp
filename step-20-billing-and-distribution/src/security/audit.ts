
import { TOOL_SCOPES } from "./tool-catalogue";
import { safeTelemetryId } from "../telemetry/trace-context";

export type AuditOutcome = "ok" | "tool_error" | "refused" | "error" | "pending" | "unknown";
export type AuditErrorType =
  | "auth_required"
  | "insufficient_scope"
  | "role_refused"
  | "membership_refused"
  | "invalid_input"
  | "rate_limited"
  | "confirmation_required"
  | "dependency_timeout"
  | "method_not_found"
  | "tool_error"
  | "internal"
  | "unknown";

export interface AuditClassification {
  outcome: AuditOutcome;
  errorType: AuditErrorType | null;
}

export interface AuditEntry extends AuditClassification {
  timestamp: string;
  orgId: string | null;
  userId: string | null;
  tool: string | null;
  httpStatus: number;
  durationMs: number;
  requestId: string;
}

/** Bounds the audit copy of client-controlled bodies and batches. */
export const AUDIT_BATCH_CAP = 10;
export const AUDIT_BODY_CAP_BYTES = 1_000_000;

const KNOWN_METHODS = new Set([
  "initialize", "ping", "server/discover",
  "tools/call", "tools/list", "prompts/get", "prompts/list",
  "resources/read", "resources/list", "resources/templates/list",
  "skills/list", "skills/get", "skills/read",
  "tasks/get", "tasks/update", "tasks/cancel",
  "events/list", "events/poll", "events/subscribe", "events/unsubscribe", "events/stream",
  "subscriptions/listen", "subscriptions/ack",
  "notifications/initialized", "notifications/cancelled", "notifications/progress",
  "notifications/tools/list_changed", "notifications/resources/list_changed",
  "notifications/resources/updated", "notifications/prompts/list_changed",
  "notifications/elicitation/complete", "notifications/tasks/status",
]);

export function sanitizeAuditTool(raw: unknown): string {
  return typeof raw === "string" && (KNOWN_METHODS.has(raw) || Object.hasOwn(TOOL_SCOPES, raw))
    ? raw
    : "unknown";
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

export function buildAuditLine(entry: AuditEntry): string {
  return JSON.stringify({
    timestamp: entry.timestamp,
    event: "mcp_tool_call",
    orgId: safeTelemetryId(entry.orgId) ?? null,
    userId: safeTelemetryId(entry.userId) ?? null,
    tool: sanitizeAuditTool(entry.tool),
    outcome: entry.outcome,
    errorType: entry.errorType,
    httpStatus: safeCount(entry.httpStatus),
    durationMs: safeCount(entry.durationMs),
    requestId: safeTelemetryId(entry.requestId) ?? "unknown",
  });
}

export function logAudit(entry: AuditEntry): void {
  try { console.log(buildAuditLine(entry)); }
  catch { /* A logger failure cannot change the response. */ }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Classify known wire shapes and server-generated error prefixes. Never return error text. */
export function classifyAuditResult(
  status: number,
  payload: Record<string, unknown> | null,
  incomplete = false,
): AuditClassification {
  const error = record(payload?.error);
  const data = record(error?.data);
  const result = record(payload?.result);
  const detail = Array.isArray(result?.content) ? record(result.content[0])?.text : undefined;
  const errText = typeof error?.message === "string" ? error.message : "";
  const resultText = typeof detail === "string" ? detail : "";
  const code = error?.code;

  if (status === 401) return { outcome: "refused", errorType: "auth_required" };
  if (status === 429 || /^(?:Too many requests|Rate limit exceeded)/i.test(errText) ||
      data?.reason === "rate_limited" ||
      (result?.isError === true && /^Rate limit exceeded/i.test(resultText))) {
    return { outcome: "refused", errorType: "rate_limited" };
  }
  if (code === -32001 || code === -32003 || data?.reason === "insufficient_scope" ||
      errText.startsWith("insufficient_scope")) {
    return { outcome: "refused", errorType: "insufficient_scope" };
  }
  if (status === 403) return { outcome: "refused", errorType: "membership_refused" };
  if (result?.resultType === "input_required" || data?.resultType === "input_required" ||
      record(result?.structuredContent)?.status === "confirmation_required" ||
      record(record(result?.structuredContent)?.result)?.status === "confirmation_required") {
    return { outcome: "pending", errorType: "confirmation_required" };
  }
  if (result?.isError === true && /^403 Forbidden: Only company admins/i.test(resultText)) {
    return { outcome: "tool_error", errorType: "role_refused" };
  }
  if (/^(?:Dependency timed out|Request timed out)/i.test(errText) || status === 504 ||
      data?.reason === "dependency_timeout") {
    return { outcome: "error", errorType: "dependency_timeout" };
  }
  if (code === -32601 || status === 405) return { outcome: "error", errorType: "method_not_found" };
  if (code === -32602 || code === -32600 || code === -32700 || status === 400) {
    return { outcome: "error", errorType: "invalid_input" };
  }
  if (error || status >= 400) return { outcome: "error", errorType: "internal" };
  if (result?.isError === true) return { outcome: "tool_error", errorType: "tool_error" };
  return incomplete && !payload
    ? { outcome: "unknown", errorType: "unknown" }
    : { outcome: "ok", errorType: null };
}

export function classifyAuditOutcome(
  httpStatus: number,
  payload: Record<string, unknown> | null,
): AuditOutcome {
  return classifyAuditResult(httpStatus, payload).outcome;
}

export interface McpCallTarget {
  method: string | null;
  tool: string;
  id: string | number | null;
}

const UNKNOWN_TARGET: McpCallTarget = { method: null, tool: "unknown", id: null };

function parseOneTarget(value: unknown): McpCallTarget {
  const entry = record(value);
  if (!entry) return { ...UNKNOWN_TARGET };
  const method = typeof entry.method === "string" ? entry.method : null;
  const id = typeof entry.id === "string" || typeof entry.id === "number" ? entry.id : null;
  const name = record(entry.params)?.name;
  const tool = method === "tools/call"
    ? typeof name === "string" && Object.hasOwn(TOOL_SCOPES, name) ? name : "unknown"
    : method && KNOWN_METHODS.has(method) ? method : "unknown";
  return { method, id, tool };
}

export function parseMcpCallTargets(bodyText: string): McpCallTarget[] {
  if (!bodyText || bodyText.length > AUDIT_BODY_CAP_BYTES) return [{ ...UNKNOWN_TARGET }];
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (Array.isArray(parsed)) {
      return parsed.length ? parsed.slice(0, AUDIT_BATCH_CAP).map(parseOneTarget) : [{ ...UNKNOWN_TARGET }];
    }
    return [parseOneTarget(parsed)];
  } catch {
    return [{ ...UNKNOWN_TARGET }];
  }
}

export function parseMcpCallTarget(bodyText: string): McpCallTarget {
  return parseMcpCallTargets(bodyText)[0] ?? { ...UNKNOWN_TARGET };
}
