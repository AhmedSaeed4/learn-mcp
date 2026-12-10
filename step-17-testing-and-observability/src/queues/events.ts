import { logDiagnostic } from "../telemetry/diagnostics";
import { inSpan } from "../telemetry/spans";
import type { PendingOutboxEvent } from "../db/queries";
import { getCompanyEventsStub } from "../durable-objects/company-events";
import {
  OUTBOX_OCCURRENCE_COLUMNS,
  type OutboxRow,
  toEventOccurrence,
} from "../events/occurrence";
import {
  type EventName,
  type EventQueueMessage,
  eventEnvelopeSchema,
  eventQueueMessageSchema,
  isEventName,
} from "../events/types";

export { eventEnvelopeSchema, eventQueueMessageSchema };
export type { EventQueueMessage };
import {
  type WebhookCallDeps,
  deliverWebhookEvent,
  validateWebhookSecret,
} from "../events/webhook";
import {
  resolveTenantContext,
  resolveTenantRoutingForOrg,
  type TenantRoutingTarget,
} from "../tenant/context";
import {
  type TenantContext,
  type TenantEnvelope,
  createTenantEnvelope,
} from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import { isTransientQueueError } from "./csv";
import { sendEventQueueMessages } from "./event-messages";

/**
 * `EVENTS_QUEUE` producer helpers (outbox relay + sweep) and consumer.
 * Delivery is at-least-once end to end: the relay may send twice (sweep race,
 * retry after a partial failure) and the queue may redeliver, so the consumer
 * is idempotent per (subscription, event) via `public.event_deliveries`.
 * `webhook-id` is the eventId (OpenAI ChatGPT alignment; SEP-3415 would use a
 * fresh message id), so it is stable across retries and identical across
 * subscriptions for one event: clients dedupe on it.
 */

export const MAIN_EVENTS_QUEUE = "learn-mcp-step-17-events";
export const DLQ_EVENTS_QUEUE = "learn-mcp-step-17-events-dlq";
export const MAX_SWEEP_BATCH = 50;

// eventEnvelopeSchema / eventQueueMessageSchema / EventQueueMessage are
// defined in src/events/types.ts (pure, unit-testable) and re-exported above.

export interface EventDeliveryOutcome {
  delivered: number;
  skippedDuplicates: number;
  failedTransient: number;
  failedPermanent: number;
  droppedSubscriptions: number;
}


type TenantDbLike = Pick<
  TenantContext,
  "orgId" | "tier" | "dbBinding" | "requestId"
>;

function buildEventQueueMessage(
  envelope: TenantEnvelope,
  eventId: string,
  name: EventName,
): EventQueueMessage {
  return { version: 1, envelope, eventId, name };
}

async function sendEventMessages(
  env: Env,
  messages: EventQueueMessage[],
): Promise<void> {
  const queue = env.EVENTS_QUEUE;
  if (!queue) {
    throw new Error("EVENTS_QUEUE binding is not configured.");
  }
  await sendEventQueueMessages(queue, messages);
}

async function markEventsPublished(
  env: Env,
  tenant: TenantDbLike,
  eventIds: string[],
): Promise<void> {
  if (eventIds.length === 0) {
    return;
  }
  await withTenantDb(env, tenant, async (tx) => {
    await tx.query(
      `UPDATE public.event_outbox
       SET published_at = now()
       WHERE org_id = $1 AND event_id = ANY($2::text[]) AND published_at IS NULL`,
      [tenant.orgId, eventIds],
    );
  });
}

/**
 * Publishes events that were inserted into the outbox by a transaction that has
 * now committed. Also heals older unpublished rows for the same company
 * (bounded by `MAX_SWEEP_BATCH`) so a prior post-commit enqueue hiccup recovers
 * even when no client is polling. Callers treat failures as non-fatal (the
 * order already succeeded): unpublished rows are retried by
 * `sweepPendingEvents`, so a failed publish can delay `list_recent_events`
 * freshness but never lose an event.
 */
export async function publishNewEvents(
  env: Env,
  caller: TenantContext,
  pending: PendingOutboxEvent[],
): Promise<number> {
  if (pending.length === 0) {
    return 0;
  }
  if (!env.EVENTS_QUEUE) {
    logDiagnostic("warn", "events.binding_missing", undefined, caller.requestId);
    return 0;
  }
  const envelope = createTenantEnvelope(caller);
  const messages = pending.map((event) =>
    buildEventQueueMessage(envelope, event.eventId, event.name),
  );
  await sendEventMessages(env, messages);
  await markEventsPublished(env, caller, pending.map((e) => e.eventId));
  // Flush any older backlog left by a previous enqueue failure. At-least-once:
  // a race with another sweep can resend, and the consumer dedupes. The sweep
  // is best-effort: the new events are already published, so its failure must
  // not turn a successful publish into an error.
  let swept = 0;
  try {
    swept = await sweepPendingEvents(env, caller);
  } catch (error) {
    logDiagnostic("error", "events.sweep_deferred", error, caller.requestId);
  }
  return pending.length + swept;
}

/**
 * Republishes up to `limit` unpublished outbox rows for one company, oldest
 * first. Called opportunistically before polls, subscribes, and recent-event
 * reads so no cron is needed in v1. At-least-once: a crash between send and
 * mark simply sends again, and the consumer dedupes.
 */
export async function sweepPendingEvents(
  env: Env,
  tenant: TenantDbLike & { userId?: string },
  limit: number = MAX_SWEEP_BATCH,
): Promise<number> {
  if (!env.EVENTS_QUEUE) {
    return 0;
  }
  const rows = await withTenantDb(env, tenant, async (tx) => {
    const res = await tx.query<{
      event_id: string;
      name: string;
      actor_user_id: string | null;
      request_id: string | null;
    }>(
      `SELECT event_id, name, actor_user_id, request_id
       FROM public.event_outbox
       WHERE org_id = $1 AND published_at IS NULL
       ORDER BY seq ASC
       LIMIT $2`,
      [tenant.orgId, Math.min(Math.max(limit, 1), MAX_SWEEP_BATCH)],
    );
    return res.rows;
  });
  if (rows.length === 0) {
    return 0;
  }
  const messages: EventQueueMessage[] = [];
  for (const row of rows) {
    if (!isEventName(row.name)) {
      continue;
    }
    messages.push(
      buildEventQueueMessage(
        {
          orgId: tenant.orgId,
          userId: row.actor_user_id ?? tenant.userId ?? "system",
          requestId: row.request_id ?? tenant.requestId,
        },
        row.event_id,
        row.name,
      ),
    );
  }
  await sendEventMessages(env, messages);
  await markEventsPublished(
    env,
    tenant,
    messages.map((m) => m.eventId),
  );
  return messages.length;
}

async function recordDeliveryAttempt(
  env: Env,
  tenant: TenantDbLike,
  subscriptionId: string,
  eventId: string,
): Promise<{ alreadyDelivered: boolean }> {
  return withTenantDb(env, tenant, async (tx) => {
    const res = await tx.query<{ delivered_at: string | null }>(
      `INSERT INTO public.event_deliveries (org_id, subscription_id, event_id, attempts)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (org_id, subscription_id, event_id) DO UPDATE SET
         attempts = public.event_deliveries.attempts + 1,
         updated_at = now()
       RETURNING delivered_at`,
      [tenant.orgId, subscriptionId, eventId],
    );
    return { alreadyDelivered: res.rows[0]?.delivered_at != null };
  });
}

async function recordDeliveryResult(
  env: Env,
  tenant: TenantDbLike,
  subscriptionId: string,
  eventId: string,
  outcome: { ok: boolean; errorCategory?: string },
): Promise<void> {
  await withTenantDb(env, tenant, async (tx) => {
    if (outcome.ok) {
      await tx.query(
        `UPDATE public.event_deliveries
         SET delivered_at = now(), last_error = NULL, updated_at = now()
         WHERE org_id = $1 AND subscription_id = $2 AND event_id = $3`,
        [tenant.orgId, subscriptionId, eventId],
      );
    } else {
      await tx.query(
        `UPDATE public.event_deliveries
         SET last_error = $4, updated_at = now()
         WHERE org_id = $1 AND subscription_id = $2 AND event_id = $3`,
        [tenant.orgId, subscriptionId, eventId, outcome.errorCategory ?? "connection_refused"],
      );
    }
  });
}

/**
 * Processes one events-queue message: loads the occurrence under the org's RLS
 * transaction, fans out to that company's webhook subscriptions (re-checking
 * each subscriber's current membership first), and delivers signed POSTs.
 * Duplicate deliveries no-op via the delivery ledger.
 */
export async function processEventMessage(
  env: Env,
  message: EventQueueMessage,
  deps?: WebhookCallDeps,
): Promise<EventDeliveryOutcome> {
  const outcome: EventDeliveryOutcome = {
    delivered: 0,
    skippedDuplicates: 0,
    failedTransient: 0,
    failedPermanent: 0,
    droppedSubscriptions: 0,
  };

  const routing: TenantRoutingTarget | null =
    await resolveTenantRoutingForOrg(
      env.AUTH_DB,
      message.envelope.orgId,
      message.envelope.requestId,
    );
  if (!routing) {
    logDiagnostic("warn", "events.unknown_company", undefined, message.envelope.requestId);
    return outcome;
  }
  const tenant: TenantDbLike = {
    orgId: routing.orgId,
    tier: routing.tier,
    dbBinding: routing.dbBinding,
    requestId: message.envelope.requestId,
  };

  const occurrence = await withTenantDb(env, tenant, async (tx) => {
    const res = await tx.query<OutboxRow>(
      `SELECT ${OUTBOX_OCCURRENCE_COLUMNS}
       FROM public.event_outbox
       WHERE org_id = $1 AND event_id = $2
       LIMIT 1`,
      [tenant.orgId, message.eventId],
    );
    const row = res.rows[0];
    return row ? toEventOccurrence(row) : null;
  });
  if (!occurrence || occurrence.name !== message.name) {
    logDiagnostic("warn", "events.occurrence_mismatch", undefined, message.envelope.requestId);
    return outcome;
  }

  const stub = getCompanyEventsStub(env, tenant.orgId);
  const nowMs = Date.now();
  const subscriptions = await stub.listSubscriptionsForEvent(
    occurrence.name,
    nowMs,
  );
  if (subscriptions.length === 0) {
    return outcome;
  }

  // Serialize once: the signature covers these exact bytes for every subscriber.
  const body = JSON.stringify(occurrence);

  for (const subscription of subscriptions) {
    const membership = await resolveTenantContext(
      env.AUTH_DB,
      subscription.userId,
      tenant.orgId,
      message.envelope.requestId,
    );
    if (!membership) {
      await stub.dropSubscription(subscription.subscriptionId);
      outcome.droppedSubscriptions += 1;
      logDiagnostic("warn", "events.owner_removed", undefined, message.envelope.requestId);
      continue;
    }

    const attempt = await recordDeliveryAttempt(
      env,
      tenant,
      subscription.subscriptionId,
      message.eventId,
    );
    if (attempt.alreadyDelivered) {
      outcome.skippedDuplicates += 1;
      continue;
    }

    const secret = validateWebhookSecret(subscription.secret);
    if (!secret.ok) {
      await recordDeliveryResult(env, tenant, subscription.subscriptionId, message.eventId, {
        ok: false,
        errorCategory: "invalid_secret",
      });
      await stub.recordDeliveryOutcome(subscription.subscriptionId, {
        ok: false,
        errorCategory: "invalid_secret",
        nowMs: Date.now(),
      });
      outcome.failedPermanent += 1;
      continue;
    }

    const result = await deliverWebhookEvent(
      {
        url: subscription.url,
        secretBytes: secret.bytes,
        subscriptionId: subscription.subscriptionId,
        webhookId: message.eventId,
        body,
      },
      deps,
    );

    if (result.ok) {
      await recordDeliveryResult(env, tenant, subscription.subscriptionId, message.eventId, {
        ok: true,
      });
      await stub.recordDeliveryOutcome(subscription.subscriptionId, {
        ok: true,
        nowMs: Date.now(),
      });
      outcome.delivered += 1;
    } else {
      await recordDeliveryResult(env, tenant, subscription.subscriptionId, message.eventId, {
        ok: false,
        errorCategory: result.category,
      });
      await stub.recordDeliveryOutcome(subscription.subscriptionId, {
        ok: false,
        errorCategory: result.category,
        nowMs: Date.now(),
      });
      if (result.retryable) {
        outcome.failedTransient += 1;
      } else {
        outcome.failedPermanent += 1;
      }
    }
  }
  return outcome;
}

async function processDeadLetterEventMessage(
  env: Env,
  message: EventQueueMessage,
): Promise<void> {

  const routing = await resolveTenantRoutingForOrg(
    env.AUTH_DB,
    message.envelope.orgId,
    message.envelope.requestId,
  );
  if (!routing) {
    logDiagnostic("warn", "events.dlq_unknown_company", undefined, message.envelope.requestId);
    return;
  }
  const tenant: TenantDbLike = {
    orgId: routing.orgId,
    tier: routing.tier,
    dbBinding: routing.dbBinding,
    requestId: message.envelope.requestId,
  };
  // Only subscriptions with an undelivered ledger row for THIS event are in
  // scope: a subscription that already delivered, or never received the
  // event, must not be marked as failed.
  const undeliveredSubscriptionIds = await withTenantDb(
    env,
    tenant,
    async (tx) => {
      const res = await tx.query<{ subscription_id: string }>(
        `UPDATE public.event_deliveries
         SET last_error = 'exhausted_retries', updated_at = now()
         WHERE org_id = $1 AND event_id = $2 AND delivered_at IS NULL
         RETURNING subscription_id`,
        [tenant.orgId, message.eventId],
      );
      return res.rows.map((row) => row.subscription_id);
    },
  );
  const stub = getCompanyEventsStub(env, tenant.orgId);
  for (const subscriptionId of undeliveredSubscriptionIds) {
    await stub.recordDeliveryOutcome(subscriptionId, {
      ok: false,
      errorCategory: "exhausted_retries",
      nowMs: Date.now(),
    });
  }
  logDiagnostic("error", "events.dlq_exhausted", undefined, message.envelope.requestId);
}

/**
 * Worker `queue()` entry point for `learn-mcp-step-17-events` and its DLQ.
 * Transient failures retry (bounded by the queue's max_retries, then DLQ);
 * permanent problems are recorded and acked so one bad message cannot poison
 * the batch. Unknown queues are acked, mirroring the imports consumer.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
  deps?: WebhookCallDeps,
): Promise<void> {
  const isDlq = batch.queue === DLQ_EVENTS_QUEUE;
  const isMain = batch.queue === MAIN_EVENTS_QUEUE;
  if (!isMain && !isDlq) {
    logDiagnostic("warn", "events.unexpected_queue");
    batch.ackAll();
    return;
  }

  for (const msg of batch.messages) {
    const parsed = eventQueueMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      logDiagnostic("warn", "events.malformed_message");
      msg.ack();
      continue;
    }

    await inSpan(isDlq ? "stockroom.queue.events.dlq" : "stockroom.queue.events.consume", {
      requestId: parsed.data.envelope.requestId,
      traceContext: parsed.data.traceContext,
    }, async () => {
      try {
        if (isDlq) {
          await processDeadLetterEventMessage(env, parsed.data);
          msg.ack();
          return;
        }
        const outcome = await processEventMessage(env, parsed.data, deps);
        if (outcome.failedTransient > 0) {
          logDiagnostic("error", "events.delivery_retry", undefined, parsed.data.envelope.requestId);
          msg.retry();
        } else {
          if (outcome.failedPermanent > 0) {
            logDiagnostic("warn", "events.permanent_delivery_failure", undefined, parsed.data.envelope.requestId);
          }
          msg.ack();
        }
      } catch (error) {
        if (isTransientQueueError(error)) {
          logDiagnostic("error", "events.processing_retry", error, parsed.data.envelope.requestId);
          msg.retry();
        } else {
          logDiagnostic("error", "events.processing_failure", error, parsed.data.envelope.requestId);
          msg.ack();
        }
      }
    });
  }
}
