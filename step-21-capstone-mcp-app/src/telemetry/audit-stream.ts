
function asPayloadList(parsed: unknown): Record<string, unknown>[] {
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.filter((entry): entry is Record<string, unknown> =>
    !!entry && typeof entry === "object" && !Array.isArray(entry),
  );
}

const AUDIT_RESPONSE_CAP_BYTES = 262_144;

/** Read a bounded audit copy of response frames and leave the client branch intact. */
export async function readAuditPayloads(
  response: Response,
  ids: Iterable<string | number>,
  timeoutMs: number,
): Promise<Record<string, unknown>[]> {
  const contentType = response.headers.get("content-type") ?? "";
  const sse = contentType.includes("text/event-stream");
  if ((!sse && !contentType.includes("application/json")) || !response.body) return [];
  if (Number(response.headers.get("content-length")) > AUDIT_RESPONSE_CAP_BYTES) return [];

  const payloads: Record<string, unknown>[] = [];
  const remaining = new Map<string | number, number>();
  for (const id of ids) remaining.set(id, (remaining.get(id) ?? 0) + 1);
  const filterById = remaining.size > 0;
  try {
    const copy = response.clone().body;
    if (!copy) return [];
    const reader = copy.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      for (;;) {
        const chunk = await Promise.race([reader.read(), timeout]);
        if (!chunk) return payloads;
        if (chunk.done) {
          text += decoder.decode();
          if (!sse) return asPayloadList(JSON.parse(text));
        } else {
          bytes += chunk.value.byteLength;
          if (bytes > AUDIT_RESPONSE_CAP_BYTES) return payloads;
          text += decoder.decode(chunk.value, { stream: true });
        }
        if (!sse) continue;
        const frames = text.split(/\r?\n\r?\n/);
        text = chunk.done ? "" : frames.pop() ?? "";
        for (const frame of frames) {
          const data = frame.split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") continue;
          let entries: Record<string, unknown>[];
          try {
            entries = asPayloadList(JSON.parse(data));
          } catch {
            continue;
          }
          for (const payload of entries) {
            const id = payload.id;
            if (typeof id !== "string" && typeof id !== "number") continue;
            if (filterById) {
              const count = remaining.get(id);
              if (!count) continue;
              if (count === 1) remaining.delete(id);
              else remaining.set(id, count - 1);
            }
            payloads.push(payload);
          }
          if (remaining.size === 0 && payloads.length) return payloads;
        }
        if (chunk.done) return payloads;
      }
    } finally {
      clearTimeout(timer);
      // A tee cancellation can wait for the client's branch.
      void reader.cancel().catch(() => undefined);
    }
  } catch {
    return payloads;
  }
}
