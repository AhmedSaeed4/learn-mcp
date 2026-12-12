
import { readTraceCarrier, safeTelemetryId, type TraceCarrier } from "./trace-context.ts";

type TraceRuntime = Pick<Tracing, "enterSpan" | "getActiveSpan">;
let runtime: TraceRuntime | undefined;

/** The Worker entrypoint installs the native driver. Node-only callers need no driver. */
export function installWorkerTracing(driver: TraceRuntime | undefined): () => void {
  const previous = runtime;
  runtime = driver;
  return () => { runtime = previous; };
}

export function captureTrace(): TraceCarrier | undefined {
  try { return readTraceCarrier(runtime?.getActiveSpan()?.spanContext()); }
  catch { return undefined; }
}

export function inSpan<T>(
  name: string,
  context: { requestId?: unknown; traceContext?: unknown; phase?: string },
  run: () => T,
): T {
  if (!runtime) return run();
  // Never retry business actions if the callback already started.
  let started = false;
  try {
    return runtime.enterSpan(name, (span) => {
      try {
        const requestId = safeTelemetryId(context.requestId);
        if (requestId) span.setAttribute("stockroom.request_id", requestId);
        if (context.phase && /^[a-z0-9 #_-]{1,80}$/i.test(context.phase)) {
          span.setAttribute("stockroom.phase", context.phase);
        }
        const producer = readTraceCarrier(context.traceContext);
        if (producer) {
          // Links use opaque IDs. Worker traceFlags are not a downstream sampling decision.
          span.addLink({ context: { ...producer, traceFlags: 0 } });
        }
      } catch {
        // Telemetry is best-effort and must not stop the action.
      }
      started = true;
      return run();
    });
  } catch (error) {
    if (!started) return run();
    throw error;
  }
}
