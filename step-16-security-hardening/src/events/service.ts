import { ProtocolError } from "@modelcontextprotocol/server";
import { sanitizeDbError } from "../db/client";
import {
  MAX_COMPANY_SUBSCRIPTIONS,
  getCompanyEventsStub,
} from "../durable-objects/company-events";
import {
  publishNewEvents,
  sweepPendingEvents,
} from "../queues/events";
import { tenantLogPrefix, type TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  OUTBOX_OCCURRENCE_COLUMNS,
  type OutboxRow,
  toEventOccurrence,
} from "./occurrence";
import {
  EVENT_TYPE_DEFINITIONS,
  EVENTS_ERROR_CODES,
  type EventOccurrence,
  type PollEventsParams,
  type PollEventsResult,
  type SubscribeEventsParams,
  type SubscribeEventsResult,
  type UnsubscribeEventsParams,
  type UnsubscribeEventsResult,
  canonicalJsonStringify,
  deriveSubscriptionId,
  grantSubscriptionTtlMs,
  isEventName,
  parseEventCursor,
} from "./types";
import {
  deliverVerificationChallenge,
  validateWebhookSecret,
  type WebhookCallDeps,
} from "./webhook";
import {
  checkWebhookUrlSyntax,
  validateWebhookUrl,
} from "./webhook-security";

export interface EventsServiceDeps extends WebhookCallDeps {
  nowMs?: () => number;
}

const DEFAULT_MAX_EVENTS = 50;
const MAX_BACKLOG_EVENTS = 100;
const POLL_NEXT_MS = 30_000;

function invalidParams(message: string, data?: Record<string, unknown>): ProtocolError {
  return new ProtocolError(EVENTS_ERROR_CODES.InvalidParams, message, data);
}

function unknownEvent(name: string): ProtocolError {
  return new ProtocolError(
    EVENTS_ERROR_CODES.NotFound,
    `Unknown event "${name}". Call events/list for supported event types.`,
    { kind: "event" },
  );
}

function assertKnownEvent(name: string): void {
  if (!isEventName(name)) {
    throw unknownEvent(name);
  }
}

/**
 * Best-effort outbox sweep before reads: republishes rows whose original
 * relay died with the request that created them. Failures are logged only —
 * a poll or recent-events read must still answer from the database.
 */
async function sweepBestEffort(env: Env, caller: TenantContext): Promise<void> {
  try {
    await sweepPendingEvents(env, caller);
  } catch (error) {
    console.error(
      `${tenantLogPrefix(caller)} [events] Outbox sweep deferred: ${sanitizeDbError(error)}`,
    );
  }
}

/** Descriptors for `events/list` (OpenAI adds `description` + `nextCursor`; see types.ts). */
export function listEventTypes(): typeof EVENT_TYPE_DEFINITIONS {
  return EVENT_TYPE_DEFINITIONS;
}

interface CursorWindow {
  headSeq: number;
  startSeq: number;
  truncated: boolean;
}

/**
 * Resolves the replay window for a poll/subscribe cursor: the org's head seq,
 * the seq to start after, and whether a `maxAgeMs` floor skipped history.
 */
async function resolveCursorWindow(input: {
  env: Env;
  caller: TenantContext;
  cursor: string | null;
  maxAgeMs?: number;
  nowMs: number;
}): Promise<CursorWindow> {
  return withTenantDb(input.env, input.caller, async (tx) => {
    const headRes = await tx.query<{ head: string }>(
      `SELECT COALESCE(MAX(seq), 0)::TEXT AS head
       FROM public.event_outbox WHERE org_id = $1`,
      [input.caller.orgId],
    );
    const headSeq = Number(headRes.rows[0]?.head ?? 0);

    if (input.cursor === null) {
      return { headSeq, startSeq: headSeq, truncated: false };
    }
    const cursorSeq = parseEventCursor(input.cursor);
    if (cursorSeq === null) {
      throw invalidParams("cursor is invalid.");
    }
    if (input.maxAgeMs === undefined) {
      return { headSeq, startSeq: cursorSeq, truncated: false };
    }
    const floorMs = input.nowMs - input.maxAgeMs;
    const cursorRes = await tx.query<{ created_at: string }>(
      `SELECT created_at::TEXT AS created_at FROM public.event_outbox
       WHERE org_id = $1 AND seq = $2 LIMIT 1`,
      [input.caller.orgId, cursorSeq],
    );
    const cursorTimeText = cursorRes.rows[0]?.created_at;
    const cursorMs = cursorTimeText ? new Date(cursorTimeText).getTime() : 0;
    if (Number.isNaN(cursorMs) || cursorMs >= floorMs) {
      return { headSeq, startSeq: cursorSeq, truncated: false };
    }
    const floorRes = await tx.query<{ first_seq: string | null }>(
      `SELECT MIN(seq)::TEXT AS first_seq FROM public.event_outbox
       WHERE org_id = $1 AND created_at >= $2::timestamptz`,
      [input.caller.orgId, new Date(floorMs).toISOString()],
    );
    const firstSeq = floorRes.rows[0]?.first_seq;
    const startSeq = firstSeq === null || firstSeq === undefined
      ? headSeq
      : Number(firstSeq) - 1;
    return { headSeq, startSeq: Math.max(startSeq, cursorSeq), truncated: true };
  });
}

/**
 * `events/poll` (SEP-3415): returns this company's occurrences after the
 * cursor, in order. `cursor: null` means "start from now" (fresh cursor, no
 * events). The server holds no per-client state; the client persists cursors.
 */
export async function pollEvents(
  env: Env,
  caller: TenantContext,
  params: PollEventsParams,
  deps?: EventsServiceDeps,
): Promise<PollEventsResult> {
  assertKnownEvent(params.name);
  await sweepBestEffort(env, caller);
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const window = await resolveCursorWindow({
    env,
    caller,
    cursor: params.cursor ?? null,
    maxAgeMs: params.maxAgeMs,
    nowMs,
  });

  if (params.cursor === null || params.cursor === undefined) {
    return {
      resultType: "complete",
      events: [],
      cursor: String(window.headSeq),
      truncated: false,
      hasMore: false,
      nextPollMs: POLL_NEXT_MS,
    };
  }

  const maxEvents = params.maxEvents ?? DEFAULT_MAX_EVENTS;
  const rows = await withTenantDb(env, caller, async (tx) => {
    const res = await tx.query<OutboxRow>(
      `SELECT ${OUTBOX_OCCURRENCE_COLUMNS}
       FROM public.event_outbox
       WHERE org_id = $1 AND name = $2 AND seq > $3
       ORDER BY seq ASC
       LIMIT $4`,
      [caller.orgId, params.name, window.startSeq, maxEvents + 1],
    );
    return res.rows;
  });

  const hasMore = rows.length > maxEvents;
  const page = hasMore ? rows.slice(0, maxEvents) : rows;
  const events = page
    .map((row) => toEventOccurrence(row))
    .filter((occurrence): occurrence is EventOccurrence => occurrence !== null);
  const lastSeq = page.length > 0 ? Number(page[page.length - 1]!.seq) : null;
  const cursor =
    lastSeq !== null
      ? String(lastSeq)
      : String(Math.max(window.headSeq, window.startSeq));

  return {
    resultType: "complete",
    events,
    cursor,
    truncated: window.truncated,
    hasMore,
    nextPollMs: POLL_NEXT_MS,
  };
}

export interface RecentEventsResult {
  organizationId: string;
  events: EventOccurrence[];
}

/** Reads the caller's company's most recent occurrences (the fallback data source). */
export async function getRecentEvents(
  env: Env,
  caller: TenantContext,
  options: { limit: number; name?: string },
): Promise<RecentEventsResult> {
  await sweepBestEffort(env, caller);
  const events = await withTenantDb(env, caller, async (tx) => {
    const res = await tx.query<OutboxRow>(
      options.name
        ? `SELECT ${OUTBOX_OCCURRENCE_COLUMNS}
           FROM public.event_outbox
           WHERE org_id = $1 AND name = $2
           ORDER BY seq DESC
           LIMIT $3`
        : `SELECT ${OUTBOX_OCCURRENCE_COLUMNS}
           FROM public.event_outbox
           WHERE org_id = $1
           ORDER BY seq DESC
           LIMIT $2`,
      options.name
        ? [caller.orgId, options.name, options.limit]
        : [caller.orgId, options.limit],
    );
    return res.rows
      .map((row) => toEventOccurrence(row))
      .filter((occurrence): occurrence is EventOccurrence => occurrence !== null);
  });
  return { organizationId: caller.orgId, events };
}

/**
 * `events/subscribe` (webhook): validates the secret and callback URL,
 * verifies the callback with the signed challenge handshake (cached per
 * principal+URL), upserts the subscription in the company DO by its
 * deterministic id, and republishes any replay backlog after the cursor.
 */
export async function subscribeToWebhook(
  env: Env,
  caller: TenantContext,
  params: SubscribeEventsParams,
  deps?: EventsServiceDeps,
): Promise<SubscribeEventsResult> {
  assertKnownEvent(params.name);

  const secret = validateWebhookSecret(params.delivery.secret);
  if (!secret.ok) {
    throw invalidParams(secret.message, { reason: "invalid_secret" });
  }

  const validation = await validateWebhookUrl(params.delivery.url, {
    resolveDns: deps?.resolveDns,
  });
  if (!validation.ok) {
    throw invalidParams(validation.message, { reason: validation.reason });
  }
  const callbackUrl = validation.url.toString();

  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const stub = getCompanyEventsStub(env, caller.orgId);
  const subscriptionId = await deriveSubscriptionId({
    orgId: caller.orgId,
    userId: caller.userId,
    url: callbackUrl,
    name: params.name,
    arguments: params.arguments ?? {},
  });

  // Step 16 (L4): per-company subscription cap — checked before the costly
  // verification handshake; refreshes of an existing subscription (same
  // deterministic key) are exempt. The DO re-checks atomically on upsert.
  const existingSubscription = await stub.findSubscriptionByKey({
    userId: caller.userId,
    url: callbackUrl,
    name: params.name,
    argumentsJson: canonicalJsonStringify(params.arguments ?? {}),
  });
  if (!existingSubscription) {
    const activeCount = await stub.countActiveSubscriptions(nowMs);
    if (activeCount >= MAX_COMPANY_SUBSCRIPTIONS) {
      throw new ProtocolError(
        EVENTS_ERROR_CODES.ResourceExhausted,
        "Subscription limit reached for this company. Unsubscribe an existing webhook first.",
        { reason: "subscription_limit" },
      );
    }
  }

  const alreadyVerified = await stub.isUrlVerified(caller.userId, callbackUrl, nowMs);
  if (!alreadyVerified) {
    const verification = await deliverVerificationChallenge(
      { url: callbackUrl, secretBytes: secret.bytes, subscriptionId },
      deps,
    );
    if (!verification.ok) {
      throw new ProtocolError(
        EVENTS_ERROR_CODES.CallbackEndpointError,
        "Callback endpoint verification failed.",
        { reason: verification.category },
      );
    }
    await stub.recordUrlVerified(caller.userId, callbackUrl, nowMs);
  }

  await sweepBestEffort(env, caller);
  const window = await resolveCursorWindow({
    env,
    caller,
    cursor: params.cursor ?? null,
    maxAgeMs: params.maxAgeMs,
    nowMs,
  });

  const grantedTtlMs = grantSubscriptionTtlMs(params.ttlMs);
  const refreshBeforeMs = grantedTtlMs === null ? null : nowMs + grantedTtlMs;
  const storedSubscription = await stub.upsertSubscription({
    subscriptionId,
    userId: caller.userId,
    name: params.name,
    argumentsJson: canonicalJsonStringify(params.arguments ?? {}),
    url: callbackUrl,
    secret: params.delivery.secret,
    refreshBeforeMs,
    nowMs,
  });
  if (!storedSubscription) {
    // Lost the race against the cap backstop inside the DO (concurrent
    // subscribes): same clean protocol error as the pre-check above.
    throw new ProtocolError(
      EVENTS_ERROR_CODES.ResourceExhausted,
      "Subscription limit reached for this company. Unsubscribe an existing webhook first.",
      { reason: "subscription_limit" },
    );
  }

  // Replay backlog after the requested cursor through the normal queue path
  // (the consumer dedupes per subscription). If publishing fails, answer with
  // the pre-backlog cursor so the client's next refresh retries from there.
  let responseCursor = window.headSeq;
  if (window.startSeq < window.headSeq) {
    try {
      const backlog = await withTenantDb(env, caller, async (tx) => {
        const res = await tx.query<{
          event_id: string;
          name: string;
          seq: string;
        }>(
          `SELECT event_id, name, seq::TEXT AS seq FROM public.event_outbox
           WHERE org_id = $1 AND name = $2 AND seq > $3
           ORDER BY seq ASC
           LIMIT $4`,
          [caller.orgId, params.name, window.startSeq, MAX_BACKLOG_EVENTS],
        );
        return res.rows.filter((row) => isEventName(row.name));
      });
      await publishNewEvents(
        env,
        caller,
        backlog.map((row) => ({
          eventId: row.event_id,
          name: row.name as EventOccurrence["name"],
        })),
      );
      // Watermark: the head when the whole backlog fit in one batch, else the
      // last queued row's seq (the rest stays after the returned cursor).
      responseCursor =
        backlog.length < MAX_BACKLOG_EVENTS
          ? window.headSeq
          : Number(backlog[backlog.length - 1]!.seq);
    } catch (error) {
      console.error(
        `${tenantLogPrefix(caller)} [events] Backlog publish deferred: ${sanitizeDbError(error)}`,
      );
      responseCursor = window.startSeq;
    }
  }

  return {
    resultType: "complete",
    id: subscriptionId,
    refreshBefore:
      refreshBeforeMs === null ? null : new Date(refreshBeforeMs).toISOString(),
    cursor: String(responseCursor),
    truncated: window.truncated,
  };
}

/**
 * `events/unsubscribe`: removes the caller's own subscription by its spec key
 * (principal, URL, name, arguments). URL syntax is checked without DNS —
 * unsubscribing is cleanup and must work even if the callback host is gone.
 */
export async function unsubscribeFromWebhook(
  env: Env,
  caller: TenantContext,
  params: UnsubscribeEventsParams,
): Promise<UnsubscribeEventsResult> {
  assertKnownEvent(params.name);
  const syntax = checkWebhookUrlSyntax(params.delivery.url);
  if (!syntax.ok) {
    throw invalidParams(syntax.message, { reason: syntax.reason });
  }
  const callbackUrl = syntax.url.toString();
  const stub = getCompanyEventsStub(env, caller.orgId);
  const existing = await stub.findSubscriptionByKey({
    userId: caller.userId,
    url: callbackUrl,
    name: params.name,
    argumentsJson: canonicalJsonStringify(params.arguments ?? {}),
  });
  if (!existing) {
    throw new ProtocolError(
      EVENTS_ERROR_CODES.NotFound,
      "No subscription matches that name, arguments, and callback URL.",
      { kind: "subscription" },
    );
  }
  await stub.unsubscribe(existing.subscriptionId, caller.userId);
  return { resultType: "complete" };
}
