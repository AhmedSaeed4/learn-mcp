
import { z } from "zod";

export interface TraceCarrier {
  traceId: string;
  spanId: string;
}

export function readTraceCarrier(value: unknown): TraceCarrier | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { traceId, spanId } = value as Partial<TraceCarrier>;
  if (typeof traceId !== "string" || !/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId) ||
      typeof spanId !== "string" || !/^[0-9a-f]{16}$/.test(spanId) || /^0+$/.test(spanId)) {
    return undefined;
  }
  return { traceId, spanId };
}

export const traceCarrierField = z.preprocess(readTraceCarrier, z.object({
  traceId: z.string(),
  spanId: z.string(),
}).optional());

export function safeTelemetryId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

export function diagnosticErrorType(error: unknown): "timeout" | "connection" | "cancelled" | "internal" {
  const candidate = error && typeof error === "object" ? error as { name?: unknown; code?: unknown } : {};
  if (candidate.name === "TimeoutError" || candidate.name === "WorkflowTimeoutError" ||
      candidate.code === "ETIMEDOUT" || candidate.code === "57014") return "timeout";
  if (candidate.code === "ECONNRESET" || candidate.code === "ECONNREFUSED" ||
      candidate.code === "ENOTFOUND" || candidate.code === "08006") return "connection";
  if (candidate.name === "AbortError") return "cancelled";
  return "internal";
}
