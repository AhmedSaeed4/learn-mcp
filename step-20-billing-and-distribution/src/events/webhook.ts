import {
  type DnsResolver,
  validateWebhookUrl,
} from "./webhook-security";

/**
 * Standard Webhooks delivery for the Events extension: HMAC signing,
 * the subscribe-time verification handshake, and signed event POSTs.
 * Every outbound request goes through the SSRF checks in
 * `validateWebhookUrl`, never follows redirects, and carries a timeout.
 * The fetch implementation and DNS resolver are injectable so unit and
 * `workerd` integration tests run deterministically offline.
 */

export type WebhookFetch = typeof fetch;

export interface WebhookCallDeps {
  fetchImpl?: WebhookFetch;
  resolveDns?: DnsResolver;
  timeoutMs?: number;
  /** Injectable clock (unix seconds) for deterministic signature tests. */
  nowSec?: () => number;
}

export type WebhookErrorCategory =
  | "challenge_failed"
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_3xx"
  | "http_4xx"
  | "http_5xx"
  | "http_410"
  | "http_413"
  | "non_public_ip"
  | "dns_lookup_failed"
  | "invalid_url"
  | "not_https"
  | "credentials_in_url"
  | "port_not_allowed"
  | "hostname_blocked";

export type WebhookCallResult =
  | { ok: true; status: number }
  | {
      ok: false;
      category: WebhookErrorCategory;
      status?: number;
      retryable: boolean;
    };

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_TEXT_CHARS = 4_096;
const MAX_RESPONSE_BODY_BYTES = 8_192;

/**
 * Reads at most `maxBytes` of a response body, then cancels the stream so an
 * oversized or endless response can never be buffered into memory. Used for
 * the verification echo; delivery bodies are never surfaced.
 */
async function readCappedBodyText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const take = value.subarray(
        0,
        Math.min(value.byteLength, maxBytes - total),
      );
      chunks.push(take);
      total += take.byteLength;
      if (take.byteLength < value.byteLength) {
        break; // Cap reached: stop reading and cancel below.
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Transient categories worth a queue retry (bounded by queue max_retries → DLQ). */
export function isRetryableWebhookCategory(category: WebhookErrorCategory): boolean {
  return (
    category === "timeout" ||
    category === "connection_refused" ||
    category === "tls_error" ||
    category === "http_5xx" ||
    category === "http_4xx" ||
    category === "dns_lookup_failed"
  );
}

function categoryForStatus(status: number): WebhookErrorCategory {
  if (status === 410) return "http_410";
  if (status === 413) return "http_413";
  if (status >= 300 && status < 400) return "http_3xx";
  if (status >= 500) return "http_5xx";
  return "http_4xx";
}

function isRetryableStatus(status: number): boolean {
  if (status === 408 || status === 429) return true;
  if (status >= 500) return true;
  return false;
}

/** Constant-time string comparison for the verification challenge echo. */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export type WebhookSecretValidation =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; message: string };

/**
 * Validates a client-supplied signing secret: `whsec_` + base64 decoding to
 * 24–64 random bytes (SEP-3415/OpenAI). The server never generates secrets.
 */
export function validateWebhookSecret(secret: string): WebhookSecretValidation {
  if (!secret.startsWith("whsec_")) {
    return { ok: false, message: "delivery.secret must start with whsec_." };
  }
  const encoded = secret.slice("whsec_".length).replace(/-/g, "+").replace(/_/g, "/");
  const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
  let binary: string;
  try {
    binary = globalThis.atob(padded);
  } catch {
    return { ok: false, message: "delivery.secret is not valid base64." };
  }
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  if (bytes.length < 24 || bytes.length > 64) {
    return {
      ok: false,
      message: "delivery.secret must base64-decode to 24–64 bytes.",
    };
  }
  return { ok: true, bytes };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return globalThis.btoa(binary);
}

/**
 * Standard Webhooks signature: `v1,<base64 HMAC-SHA256(secret, id.ts.body)>`
 * over the exact body bytes. `webhookId` is the eventId (OpenAI alignment —
 * see the note in `src/events/types.ts`), stable across retries of the same
 * event while the timestamp/signature refresh per attempt.
 */
export async function signWebhookPayload(input: {
  secretBytes: Uint8Array;
  webhookId: string;
  timestampSec: number;
  body: string;
}): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    input.secretBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedContent = `${input.webhookId}.${input.timestampSec}.${input.body}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedContent),
  );
  return `v1,${bytesToBase64(new Uint8Array(signature))}`;
}

function categorizeFetchError(error: unknown): WebhookErrorCategory {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error ?? "").toLowerCase();
  if (/redirect/.test(message)) {
    return "http_3xx";
  }
  if (name === "TimeoutError" || name === "AbortError" || /timed? ?out|timeout|abort/.test(message)) {
    return "timeout";
  }
  if (/tls|ssl|certificate|handshake/.test(message)) {
    return "tls_error";
  }
  return "connection_refused";
}

async function postSignedWebhook(
  input: {
    url: string;
    secretBytes: Uint8Array;
    webhookId: string;
    subscriptionId: string;
    body: string;
  },
  deps?: WebhookCallDeps,
): Promise<WebhookCallResult & { text?: string }> {
  const validation = await validateWebhookUrl(input.url, {
    resolveDns: deps?.resolveDns,
  });
  if (!validation.ok) {
    return {
      ok: false,
      category: validation.reason,
      retryable: validation.reason === "dns_lookup_failed",
    };
  }

  const timestampSec = deps?.nowSec
    ? deps.nowSec()
    : Math.floor(Date.now() / 1000);
  const signature = await signWebhookPayload({
    secretBytes: input.secretBytes,
    webhookId: input.webhookId,
    timestampSec,
    body: input.body,
  });

  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(validation.url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "webhook-id": input.webhookId,
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
        "X-MCP-Subscription-Id": input.subscriptionId,
      },
      body: input.body,
      // A redirect could bounce a validated public URL onto a private one.
      redirect: "error",
      signal: AbortSignal.timeout(deps?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const category = categorizeFetchError(error);
    return {
      ok: false,
      category,
      retryable: isRetryableWebhookCategory(category),
    };
  }

  const status = response.status;
  if (status >= 200 && status < 300) {
    let text = "";
    try {
      text = (await readCappedBodyText(response, MAX_RESPONSE_BODY_BYTES)).slice(
        0,
        MAX_RESPONSE_TEXT_CHARS,
      );
    } catch {
      text = "";
    }
    return { ok: true, status, text };
  }
  // Never read a failure body: cancel the stream so the connection closes
  // without buffering (possibly huge or non-JSON) error content.
  try {
    await response.body?.cancel();
  } catch {
    // Ignore: the categorized status is all the caller may use.
  }
  const category = categoryForStatus(status);
  return {
    ok: false,
    category,
    status,
    retryable: isRetryableWebhookCategory(category) && isRetryableStatus(status),
  };
}

/**
 * Subscribe-time verification handshake: POSTs a signed
 * `{"type":"verification","challenge":nonce}` envelope and requires a 2xx
 * echo of exactly `{"challenge":nonce}` (constant-time compared) before any
 * delivery to that callback is allowed.
 */
export async function deliverVerificationChallenge(
  input: {
    url: string;
    secretBytes: Uint8Array;
    subscriptionId: string;
  },
  deps?: WebhookCallDeps,
): Promise<WebhookCallResult> {
  const challenge = crypto.randomUUID();
  const body = JSON.stringify({ type: "verification", challenge });
  const webhookId = `msg_verification_${challenge.replace(/-/g, "")}`;
  const outcome = await postSignedWebhook(
    { ...input, webhookId, body },
    deps,
  );
  if (!outcome.ok) {
    return outcome;
  }
  let echoed: unknown;
  try {
    echoed = JSON.parse(outcome.text ?? "");
  } catch {
    return { ok: false, category: "challenge_failed", retryable: false };
  }
  const echoedChallenge =
    echoed && typeof echoed === "object"
      ? (echoed as { challenge?: unknown }).challenge
      : undefined;
  if (
    typeof echoedChallenge !== "string" ||
    !constantTimeEqual(echoedChallenge, challenge)
  ) {
    return { ok: false, category: "challenge_failed", retryable: false };
  }
  return { ok: true, status: outcome.status };
}

/**
 * Delivers one event occurrence body (already serialized — the signature
 * covers those exact bytes) to a verified webhook subscription.
 * `410`/`413` and other permanent failures come back non-retryable.
 */
export async function deliverWebhookEvent(
  input: {
    url: string;
    secretBytes: Uint8Array;
    subscriptionId: string;
    /** Stable across retries of this delivery; equal to the occurrence eventId. */
    webhookId: string;
    body: string;
  },
  deps?: WebhookCallDeps,
): Promise<WebhookCallResult> {
  return postSignedWebhook(input, deps);
}
