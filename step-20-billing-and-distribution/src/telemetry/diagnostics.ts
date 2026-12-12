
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
