import { captureTrace } from "./spans.ts";
import { diagnosticErrorType, safeTelemetryId } from "./trace-context.ts";

/** Operation names are constants at the call site. No external diagnostic text crosses this boundary. */
export function logDiagnostic(
  level: "warn" | "error",
  operation: string,
  error?: unknown,
  requestId?: unknown,
): void {
  try {
    console[level](JSON.stringify({
      timestamp: new Date().toISOString(),
      event: "stockroom_diagnostic",
      operation,
      errorType: error === undefined ? null : diagnosticErrorType(error),
      requestId: safeTelemetryId(requestId) ?? null,
    }));
  } catch {
    // Reporting must not affect delivery, retries, or responses.
  }
}

export interface AsyncJobTelemetryInput {
  level?: "info" | "warn" | "error";
  kind: "queue" | "workflow";
  operation: string;
  outcome: "started" | "applied" | "ok" | "retry" | "refused" | "dead_lettered" | "overdue" | "error";
  orgId?: unknown;
  jobId?: unknown;
  requestId?: unknown;
  batchIndex?: number;
  attempt?: number;
  durationMs?: number;
  failureClass?: string;
}

/**
 * Structured JSON telemetry for background Queue and Workflow paths.
 * Strictly emits opaque IDs, correlation fields, timing, and constant classes —
 * never CSV cells, supplier notes, prices, PII, or credentials.
 */
export function logAsyncJobTelemetry(input: AsyncJobTelemetryInput): void {
  try {
    const trace = captureTrace();
    const level = input.level ?? (input.outcome === "error" || input.outcome === "dead_lettered" ? "error" : "info");
    const writer = level === "error" ? console.error : level === "warn" ? console.warn : console.info;
    writer(JSON.stringify({
      timestamp: new Date().toISOString(),
      event: `stockroom_${input.kind}_job`,
      operation: input.operation,
      outcome: input.outcome,
      orgId: safeTelemetryId(input.orgId) ?? null,
      jobId: safeTelemetryId(input.jobId) ?? null,
      requestId: safeTelemetryId(input.requestId) ?? null,
      traceId: trace?.traceId ?? null,
      spanId: trace?.spanId ?? null,
      batchIndex: typeof input.batchIndex === "number" ? input.batchIndex : null,
      attempt: typeof input.attempt === "number" ? input.attempt : null,
      durationMs:
        typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
          ? Math.max(0, Math.round(input.durationMs))
          : null,
      failureClass:
        typeof input.failureClass === "string" && /^[a-z0-9_.-]{1,64}$/i.test(input.failureClass)
          ? input.failureClass
          : null,
    }));
  } catch {
    // Telemetry must not interfere with queue/workflow execution.
  }
}
