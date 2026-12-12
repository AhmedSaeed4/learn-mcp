import { z } from "zod";
import { SCOPE_READ } from "../src/security/tool-catalogue.ts";

const claims = z.object({
  sub: z.string().trim().min(1),
  org_id: z.string().trim().min(1),
  sid: z.string().trim().min(1),
  aud: z.union([z.string(), z.tuple([z.string()])]),
  scope: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  cnf: z.record(z.string(), z.unknown()).optional(),
});

/** Preflight and response correlation only. The Worker verifies signature and live membership. */
export function readOnlyIdentity(token: string, audience: string, now = Date.now() / 1000) {
  if (/\s/.test(token) || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  try {
    const payload = claims.parse(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()));
    const actualAudience = typeof payload.aud === "string" ? payload.aud : payload.aud[0];
    const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : payload.scope;
    const stockroomScopes = scopes.filter((scope) => scope.startsWith("stockroom:"));
    if (actualAudience !== audience || payload.exp <= now || Object.hasOwn(payload.cnf ?? {}, "jkt") ||
        stockroomScopes.length !== 1 || stockroomScopes[0] !== SCOPE_READ) return null;
    return { userId: payload.sub, organizationId: payload.org_id };
  } catch {
    // The Worker validates the token signature. Never expose the token or its claims.
    return null;
  }
}

export function isReadOnlyBearerToken(token: string, audience: string, now = Date.now() / 1000): boolean {
  return readOnlyIdentity(token, audience, now) !== null;
}

const eventBoundary = /(?:\r\n|\n|\r(?!\n)){2}/;
const maxStreamChars = 512 * 1024;

export async function readMcpResponse(response: Response, id: number): Promise<unknown> {
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mime !== "text/event-stream") return response.json();
  if (!response.body) throw new Error("Missing MCP event stream.");

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error("MCP event stream ended before the reply.");
      received += value.length;
      if (received > maxStreamChars) throw new Error("MCP event stream exceeded the read limit.");
      pending += value;

      let boundary = eventBoundary.exec(pending);
      while (boundary) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r\n|\r|\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""));
        if (data.length) {
          const reply: unknown = JSON.parse(data.join("\n"));
          if (reply && typeof reply === "object" && "id" in reply && reply.id === id) return reply;
        }
        boundary = eventBoundary.exec(pending);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
