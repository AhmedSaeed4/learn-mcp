import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { TASKS_EXTENSION_ID } from "./types";

/**
 * Tasks are negotiated per request: the client lists the extension in
 * `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`.
 */
export function declaresTasksExtension(clientCapabilities: unknown): boolean {
  if (
    !clientCapabilities ||
    typeof clientCapabilities !== "object" ||
    Array.isArray(clientCapabilities)
  ) {
    return false;
  }
  const extensions = (clientCapabilities as { extensions?: unknown }).extensions;
  if (!extensions || typeof extensions !== "object" || Array.isArray(extensions)) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(
    extensions,
    TASKS_EXTENSION_ID,
  );
}

export function clientDeclaresTasks(
  ctx: Pick<ServerContext, "mcpReq">,
): boolean {
  // The 2026-07-28 envelope lift moves the reserved `io.modelcontextprotocol/*`
  // keys out of `_meta` into `envelope`; `_meta` is kept as a fallback for
  // handlers built against an older shape.
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const meta = ctx.mcpReq._meta as Record<string, unknown> | undefined;
  return declaresTasksExtension(
    envelope?.[CLIENT_CAPABILITIES_META_KEY] ??
      meta?.[CLIENT_CAPABILITIES_META_KEY],
  );
}

/**
 * The extension requires `-32021` (Missing Required Client Capability) for
 * task methods from clients that did not declare support.
 */
export function assertClientDeclaresTasks(
  ctx: Pick<ServerContext, "mcpReq">,
): void {
  if (clientDeclaresTasks(ctx)) {
    return;
  }
  throw new MissingRequiredClientCapabilityError({
    requiredCapabilities: {
      extensions: { [TASKS_EXTENSION_ID]: {} },
    },
  });
}
