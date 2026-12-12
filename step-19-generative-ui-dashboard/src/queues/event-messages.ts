import { captureTrace, inSpan } from "../telemetry/spans";
import type { EventQueueMessage } from "../events/types";

/**
 * Cloudflare Queues accepts at most 100 messages per `sendBatch` call (and
 * 256 KB per batch). Event messages are tiny (tenant envelope + two ids), so
 * only the message-count limit matters here.
 */
export const EVENT_QUEUE_SEND_CHUNK = 100;

/** The minimal queue surface the producer needs; injectable so unit tests stay offline. */
export type EventQueueSender = Pick<Queue, "sendBatch">;

/**
 * Publishes event messages to `EVENTS_QUEUE`, one message object per entry.
 *
 * Each entry must be `{ body: <EventQueueMessage> }`. Passing the array itself
 * as a single body makes the consumer receive `[{...}, {...}]`, fail
 * `eventQueueMessageSchema`, and drop every real event as malformed.
 */
export async function sendEventQueueMessages(
  queue: EventQueueSender,
  messages: EventQueueMessage[],
): Promise<number> {
  let sent = 0;
  for (let i = 0; i < messages.length; i += EVENT_QUEUE_SEND_CHUNK) {
    const chunk = messages.slice(i, i + EVENT_QUEUE_SEND_CHUNK);
    await inSpan("stockroom.queue.events.send", { requestId: chunk[0]?.envelope.requestId }, () => {
      const traceContext = captureTrace();
      return queue.sendBatch(chunk.map((body) => ({
        body: traceContext ? { ...body, traceContext } : body,
      })));
    });
    sent += chunk.length;
  }
  return sent;
}
