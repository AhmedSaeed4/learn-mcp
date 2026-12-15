import {
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getUserStateStub } from "../durable-objects/user-state";
import {
  getRuntimeEnvFromMcpContext,
  getTenantFromMcpContext,
} from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";

/**
 * Human confirmation for destructive/irreversible tools (Step 18, R2).
 *
 * Two client paths, one sealed payload:
 * - **Elicitation (MRTR):** the tool returns `inputRequired` with a form-mode
 *   elicitation and a `requestState` sealed by the SDK's
 *   `createRequestStateCodec` (HMAC-SHA256). The client retries with the
 *   answer in `inputResponses`; the seam verifies the state before the
 *   handler runs (`ServerOptions.requestState.verify`, wired in
 *   `src/server.ts`), and the handler re-checks tool/args binding below.
 * - **Two-call fallback:** clients without elicitation (legacy-era, incl.
 *   ChatGPT today — the agents legacy transport cannot carry server→client
 *   elicitation requests) get a summary plus a sealed confirmation token;
 *   the second call must return the token unchanged and type the confirm
 *   word the summary names.
 *
 * Binding, four layers (defense in depth):
 * 1. Codec `bind` (below): JSON-RPC method + OAuth client + company + user,
 *    evaluated at mint and verify; a replay under another principal fails.
 * 2. Signed payload: `{v, tool, orgId, userId, argsHash, jti}` — tampering breaks
 *    the HMAC; the handler re-derives `argsHash` from the live arguments, so
 *    a confirmation for one call cannot be reused for a changed call.
 * 3. Typed word: the user types a tool-specific value (an email, an ID, or a
 *    fixed word like `IMPORT`); checked after schema validation. A declined
 *    or cancelled elicitation ends the flow with a refusal — never a re-prompt.
 * 4. Single use: once payload + args + word all pass, the payload's unique
 *    `jti` is consumed in the caller's `UserState` Durable Object (rows are
 *    TTL-pruned) right before the mutation runs, so the same sealed
 *    token/state cannot execute twice within its 600s validity window.
 *    Wrong words are NOT consuming — only a fully valid confirmation burns
 *    its nonce, and the burn happens before any tool-side mutation.
 *
 * The payload is signed, not encrypted — it carries only IDs and a hash,
 * never secrets or personal data beyond what the caller already supplied.
 */

export const CONFIRMATION_TTL_SECONDS = 600;
export const CONFIRMATION_MIN_SECRET_LENGTH = 32;
const PLACEHOLDER_SECRET = "replace-with-a-random-32-plus-character-secret-value";

/** Shape sealed into `requestState` / the two-call token. No secrets, ever. */
export interface ConfirmationPayload {
  v: 1;
  tool: string;
  orgId: string;
  userId: string;
  /** Live D1 membership ID at confirmation request time; blocks use if caller left and rejoined. */
  callerMembershipId: string;
  /** SHA-256 hex of the canonical bound arguments for this tool call. */
  argsHash: string;
  /** Unique nonce (UUID) minted per confirmation; consumed single-use in UserState. */
  jti: string;
}

/** Output arm returned by Tier-A tools while awaiting confirmation. */
export const confirmationRequiredOutputSchema = z.object({
  organizationId: z.string(),
  status: z.literal("confirmation_required"),
  confirmationToken: z.string(),
  expiresAt: z.string(),
  typedValue: z.string(),
  summary: z.string(),
});

export type ConfirmationRequiredOutput = z.infer<
  typeof confirmationRequiredOutputSchema
>;

/** Optional second-call fields every gated tool's input gains. */
export const confirmationInputFields = {
  confirmationToken: z
    .string()
    .trim()
    .min(1)
    .max(8192)
    .optional()
    .describe(
      "Confirmation token returned by this tool's first (unconfirmed) call. Send it back unchanged with `confirmation` to run the action.",
    ),
  confirmation: z
    .string()
    .trim()
    .min(1)
    .max(254)
    .optional()
    .describe(
      "The confirm word/value named in the first call's summary, typed by the user to approve the action.",
    ),
};

const confirmationAnswerSchema = z.object({
  confirmation: z.string().trim().min(1).max(254),
});

export class ConfirmationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfirmationConfigError";
  }
}

function readRequestStateSecret(): string {
  const secret = (
    env as { REQUEST_STATE_HMAC_SECRET?: string } | undefined
  )?.REQUEST_STATE_HMAC_SECRET?.trim();
  if (
    !secret ||
    secret.length < CONFIRMATION_MIN_SECRET_LENGTH ||
    secret === PLACEHOLDER_SECRET
  ) {
    throw new ConfirmationConfigError(
      "REQUEST_STATE_HMAC_SECRET must be configured with at least 32 random characters (see .dev.vars.example).",
    );
  }
  return secret;
}

/** Deterministic JSON: sorted object keys, array order preserved. */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalStringify(item)}`);
  }
  return `{${parts.join(",")}}`;
}

/** SHA-256 hex of the canonical bound arguments (the payload's args binding). */
export async function argsHashFor(boundArgs: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalStringify(boundArgs));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface AuthInfoLike {
  clientId?: unknown;
  extra?: {
    props?: {
      tenant?: {
        orgId?: unknown;
        userId?: unknown;
        membershipId?: unknown;
      };
    };
  };
}

function authInfoOf(ctx: ServerContext): AuthInfoLike | undefined {
  const http = ctx.http as { authInfo?: unknown } | undefined;
  return http?.authInfo as AuthInfoLike | undefined;
}

/**
 * Codec bind string: originating method + OAuth client + company + user.
 * The codec stores only an HMAC tag of this value, so principals never appear
 * raw in the wire state. Tenant comes from the verified ALS context, falling
 * back to the authInfo props the index layer attached.
 */
export function confirmationBind(ctx: ServerContext): string {
  const tenant = getTenantFromMcpContext();
  const authInfo = authInfoOf(ctx);
  const propsTenant = authInfo?.extra?.props?.tenant;
  const orgId =
    tenant?.orgId ?? (typeof propsTenant?.orgId === "string" ? propsTenant.orgId : "");
  const userId =
    tenant?.userId ??
    (typeof propsTenant?.userId === "string" ? propsTenant.userId : "");
  const membershipId =
    tenant?.membershipId ??
    (typeof propsTenant?.membershipId === "string"
      ? propsTenant.membershipId
      : "");
  const clientId = typeof authInfo?.clientId === "string" ? authInfo.clientId : "";
  const method = ctx.mcpReq?.method ?? "";
  return [method, clientId, orgId, userId, membershipId].join("\0");
}

/** Builds a confirmation codec for an explicit secret (tests + the env cache). */
export function createConfirmationCodec(
  secret: string,
): RequestStateCodec<ConfirmationPayload> {
  if (secret.trim().length < CONFIRMATION_MIN_SECRET_LENGTH) {
    throw new ConfirmationConfigError(
      `Confirmation secret must be at least ${CONFIRMATION_MIN_SECRET_LENGTH} bytes.`,
    );
  }
  return createRequestStateCodec<ConfirmationPayload>({
    key: secret,
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: confirmationBind,
  });
}

let cached: { secret: string; codec: RequestStateCodec<ConfirmationPayload> } | null =
  null;

/** Lazily-built per-isolate codec from `REQUEST_STATE_HMAC_SECRET`. */
export function getRequestStateCodec(): RequestStateCodec<ConfirmationPayload> {
  const secret = readRequestStateSecret();
  if (!cached || cached.secret !== secret) {
    cached = { secret, codec: createConfirmationCodec(secret) };
  }
  return cached.codec;
}

/**
 * Whether this client can fulfil a form-mode elicitation over MRTR.
 * Only modern-envelope (2026-07-28) rounds qualify: legacy rounds go through
 * the agents legacy-compat transport, which cannot carry server→client
 * elicitation requests, so they take the two-call path instead.
 */
export function declaresElicitation(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq?.envelope as Record<string, unknown> | undefined;
  if (!envelope) {
    return false;
  }
  const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY] as
    | Record<string, unknown>
    | undefined;
  const elicitation = capabilities?.elicitation;
  return (
    typeof elicitation === "object" && elicitation !== null && !Array.isArray(elicitation) && (!("url" in elicitation) || "form" in elicitation)
  );
}

function confirmationRefusal(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function payloadMatches(
  payload: ConfirmationPayload,
  expected: ConfirmationPayload,
): boolean {
  // The presented jti differs from `expected.jti` by construction (a fresh
  // nonce is minted per gate call), so match everything except its value —
  // but require one to be present: pre-jti payloads have no single-use
  // guarantee and are refused.
  return (
    payload.v === 1 &&
    payload.tool === expected.tool &&
    payload.orgId === expected.orgId &&
    payload.userId === expected.userId &&
    typeof payload.callerMembershipId === "string" &&
    payload.callerMembershipId.length > 0 &&
    payload.callerMembershipId === expected.callerMembershipId &&
    payload.argsHash === expected.argsHash &&
    typeof payload.jti === "string" &&
    payload.jti.length > 0
  );
}

function wordsMatch(typed: string, expected: string): boolean {
  return typed.trim().toLowerCase() === expected.trim().toLowerCase();
}

/**
 * Consumes the presented confirmation's nonce exactly once, in the caller's
 * UserState Durable Object, right before the tool mutates. Returns the gate
 * result: confirmed only when this presentation won the nonce; a replayed
 * jti (or a recording failure) refuses without any mutation.
 */
async function finalizeConfirmed(
  caller: TenantContext,
  jti: string,
): Promise<ConfirmationGateResult> {
  let consumed: boolean;
  try {
    const stub = getUserStateStub(getRuntimeEnvFromMcpContext(), caller);
    consumed = await stub.consumeConfirmationJti(
      jti,
      Date.now() + CONFIRMATION_TTL_SECONDS * 1000,
    );
  } catch {
    return {
      confirmed: false,
      response: confirmationRefusal(
        "Confirmation refused: the confirmation could not be recorded, so the action was NOT taken. Call again to get a fresh confirmation.",
      ),
    };
  }
  if (!consumed) {
    return {
      confirmed: false,
      response: confirmationRefusal(
        "Confirmation refused: this confirmation has already been used. Call again for a fresh confirmation; the action was NOT taken a second time.",
      ),
    };
  }
  return { confirmed: true };
}

export interface ConfirmationGateRequest {
  caller: TenantContext;
  ctx: ServerContext;
  tool: string;
  /** Arguments the confirmation binds to (canonicalised + hashed). */
  boundArgs: unknown;
  /** Human summary of exactly what will happen, shown before approval. */
  summary: string;
  /** Value the user must type to approve (already normalised by the tool). */
  typedValue: string;
  /** How `typedValue` is described, e.g. "the member email shown above". */
  typedNoun: string;
  /** Two-call path: sealed token from the first call, if any. */
  confirmationToken?: string;
  /** Two-call path: the user's typed word, if any. */
  confirmation?: string;
}

export type ConfirmationGateResult =
  | { confirmed: true }
  | { confirmed: false; response: CallToolResult | InputRequiredResult };

function buildElicitationResponse(
  summary: string,
  typedNoun: string,
  requestState: string,
): InputRequiredResult {
  return inputRequired({
    inputRequests: {
      confirm: inputRequired.elicit({
        message: `${summary}\n\nTo confirm, type ${typedNoun} exactly.`,
        requestedSchema: confirmationAnswerSchema,
      }),
    },
    requestState,
  });
}

/**
 * The confirmation gate every Tier-A tool runs after its role/rate checks
 * and before any mutation. See the module doc for the binding layers.
 */
export async function requireConfirmation(
  request: ConfirmationGateRequest,
): Promise<ConfirmationGateResult> {
  let codec: RequestStateCodec<ConfirmationPayload>;
  try {
    codec = getRequestStateCodec();
  } catch {
    return {
      confirmed: false,
      response: confirmationRefusal(
        "Confirmation is not configured on this server (REQUEST_STATE_HMAC_SECRET is missing or too short). The action was NOT taken.",
      ),
    };
  }

  const { caller, ctx } = request;
  const expectedPayload: ConfirmationPayload = {
    v: 1,
    tool: request.tool,
    orgId: caller.orgId,
    userId: caller.userId,
    callerMembershipId: caller.membershipId,
    argsHash: await argsHashFor(request.boundArgs),
    jti: crypto.randomUUID(),
  };

  // MRTR retry: the seam has already verified requestState (when configured);
  // `requestState<T>()` hands us the decoded payload. A raw string means no
  // verification ran — treat it as unconfirmed and re-ask below.
  let statePayload: ConfirmationPayload | undefined;
  try {
    const decoded = ctx.mcpReq.requestState<ConfirmationPayload>();
    if (decoded && typeof decoded === "object") {
      statePayload = decoded as ConfirmationPayload;
    }
  } catch {
    statePayload = undefined;
  }

  if (statePayload) {
    // Declined/cancelled elicitation ends the flow with a clear refusal —
    // never re-prompt a user who just said no (M4).
    const confirmAction = (
      ctx.mcpReq.inputResponses?.confirm as { action?: unknown } | undefined
    )?.action;
    if ((confirmAction === "decline" || confirmAction === "cancel") && payloadMatches(statePayload,expectedPayload)) {
      const retired=await finalizeConfirmed(caller,statePayload.jti);
      if(!retired.confirmed)return retired;
      return {
        confirmed: false,
        response: confirmationRefusal(
          "Confirmation declined — no changes were made.",
        ),
      };
    }
    if (!payloadMatches(statePayload, expectedPayload)) {
      return {
        confirmed: false,
        response: confirmationRefusal(
          `Confirmation refused: the approved ${request.tool} call does not match this call (different arguments, company or user). The action was NOT taken; review the summary and confirm again.`,
        ),
      };
    }
    const answer = acceptedContent(
      ctx.mcpReq.inputResponses,
      "confirm",
      confirmationAnswerSchema,
    );
    if (answer && wordsMatch(answer.confirmation, request.typedValue)) {
      return finalizeConfirmed(caller, statePayload.jti);
    }
    // Wrong word: re-ask with fresh sealed state; nothing mutated and the
    // presented nonce is NOT consumed (only a fully valid confirmation burns it).
    const requestState = await codec.mint(expectedPayload, ctx);
    return {
      confirmed: false,
      response: buildElicitationResponse(
        request.summary,
        request.typedNoun,
        requestState,
      ),
    };
  }

  // Two-call fallback: verify the sealed token ourselves (bind applies).
  if (request.confirmationToken) {
    let payload: ConfirmationPayload;
    try {
      payload = await codec.verify(request.confirmationToken, ctx);
    } catch {
      return {
        confirmed: false,
        response: confirmationRefusal(
          "Confirmation refused: the confirmation token is invalid, changed or expired. The action was NOT taken; call again to get a fresh summary and token.",
        ),
      };
    }
    if (!payloadMatches(payload, expectedPayload)) {
      return {
        confirmed: false,
        response: confirmationRefusal(
          `Confirmation refused: the approved ${request.tool} call does not match this call (different arguments, company or user). The action was NOT taken.`,
        ),
      };
    }
    if(/^(decline|cancel)$/i.test(request.confirmation?.trim()??"") && !wordsMatch(request.confirmation!,request.typedValue)){
      const retired=await finalizeConfirmed(caller,payload.jti);
      if(!retired.confirmed)return retired;
      return {confirmed:false,response:confirmationRefusal("Confirmation declined - no changes were made.")};
    }
    if (!request.confirmation || !wordsMatch(request.confirmation, request.typedValue)) {
      return {
        confirmed: false,
        response: confirmationRefusal(
          `Confirmation refused: type ${request.typedNoun} exactly to confirm ${request.tool}. The action was NOT taken.`,
        ),
      };
    }
    return finalizeConfirmed(caller, payload.jti);
  }

  // First call in either path: ask before doing anything.
  if (declaresElicitation(ctx)) {
    const requestState = await codec.mint(expectedPayload, ctx);
    return {
      confirmed: false,
      response: buildElicitationResponse(
        request.summary,
        request.typedNoun,
        requestState,
      ),
    };
  }

  const confirmationToken = await codec.mint(expectedPayload, ctx);
  const expiresAt = new Date(
    Date.now() + CONFIRMATION_TTL_SECONDS * 1000,
  ).toISOString();
  const text =
    `${request.summary}\n\n` +
    `Confirmation required before this runs. Show this summary to the user and ask them to ` +
    `type ${request.typedNoun} (${request.typedValue}) to confirm. Then call ${request.tool} again ` +
    `with the same arguments plus confirmationToken and confirmation set to what they typed.\n` +
    `confirmationToken: ${confirmationToken}\n` +
    `The token expires at ${expiresAt}.`;
  return {
    confirmed: false,
    response: {
      content: [{ type: "text", text }],
      structuredContent: {
        organizationId: caller.orgId,
        status: "confirmation_required",
        confirmationToken,
        expiresAt,
        typedValue: request.typedValue,
        summary: request.summary,
      } satisfies ConfirmationRequiredOutput,
    },
  };
}
