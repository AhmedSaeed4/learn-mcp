export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const MAX_EMBED_BATCH_SIZE = 50;

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export interface EmbedderEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "any",
  "anything",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "get",
  "give",
  "have",
  "how",
  "i",
  "in",
  "is",
  "it",
  "may",
  "many",
  "much",
  "my",
  "of",
  "on",
  "or",
  "our",
  "sell",
  "something",
  "that",
  "the",
  "their",
  "this",
  "to",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "with",
  "you",
  "your",
]);

const CONCEPT_MAP: Record<string, string> = {
  discount: "concept_discount",
  discounts: "concept_discount",
  discounted: "concept_discount",
  rebate: "concept_discount",
  markdown: "concept_discount",
  promotional: "concept_discount",
  promo: "concept_discount",
  introductory: "concept_new_customer",
  new: "concept_new_customer",
  first: "concept_new_customer",
  return: "concept_return",
  returns: "concept_return",
  returnable: "concept_return",
  refund: "concept_return",
  refundable: "concept_return",
  restock: "concept_return",
  restocking: "concept_return",
  exchange: "concept_return",
  open: "concept_opened",
  opened: "concept_opened",
  unseal: "concept_opened",
  unsealed: "concept_opened",
  broken: "concept_opened",
  unopened: "concept_unopened",
  seal: "concept_opened",
  sealed: "concept_opened",
  credit: "concept_credit",
  net: "concept_credit",
  invoice: "concept_credit",
  invoices: "concept_credit",
  overdue: "concept_credit",
  late: "concept_credit",
  prepayment: "concept_credit",
  cod: "concept_credit",
  payment: "concept_credit",
  terms: "concept_credit",
  cold: "concept_cold",
  chilled: "concept_cold",
  chill: "concept_cold",
  cool: "concept_cold",
  cooling: "concept_cold",
  refrigerate: "concept_cold",
  refrigerated: "concept_cold",
  temperature: "concept_cold",
  perishable: "concept_cold",
  vaccine: "concept_cold",
  vaccines: "concept_cold",
  oil: "concept_oil",
  canola: "concept_oil",
  cooking: "concept_oil",
  frying: "concept_oil",
  fry: "concept_oil",
  rice: "concept_rice",
  basmati: "concept_rice",
  grain: "concept_rice",
  grains: "concept_rice",
  flour: "concept_flour",
  wheat: "concept_flour",
  chakki: "concept_flour",
  bakery: "concept_flour",
  bakeries: "concept_flour",
  tea: "concept_tea",
  beverage: "concept_tea",
  beverages: "concept_tea",
  cafe: "concept_tea",
  cafes: "concept_tea",
  detergent: "concept_detergent",
  laundry: "concept_detergent",
  washing: "concept_detergent",
  wash: "concept_detergent",
  bleach: "concept_disinfectant",
  disinfectant: "concept_disinfectant",
  chlorine: "concept_disinfectant",
  sanitizing: "concept_disinfectant",
  surface: "concept_disinfectant",
  pepper: "concept_spice",
  peppercorns: "concept_spice",
  spice: "concept_spice",
  sanitizer: "concept_sanitizer",
  alcohol: "concept_sanitizer",
  hand: "concept_sanitizer",
  bulk: "concept_bulk",
  volume: "concept_bulk",
  wholesale: "concept_wholesale",
  carrier: "concept_shipping",
  shipping: "concept_shipping",
  delivery: "concept_shipping",
  transit: "concept_shipping",
  damage: "concept_damage",
  damaged: "concept_damage",
  defective: "concept_damage",
};

function stemToken(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) {
    return token.slice(0, -3);
  }
  if (token.length > 4 && token.endsWith("ed")) {
    return token.slice(0, -2);
  }
  if (token.length > 4 && token.endsWith("es")) {
    return token.slice(0, -2);
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Validates that an embedding vector has exact length 1,024 and contains only finite numbers. */
export function validateEmbeddingVector(vector: unknown): number[] {
  if (!Array.isArray(vector)) {
    throw new EmbeddingError(
      `Invalid embedding vector: expected array of ${EMBEDDING_DIMENSIONS} numbers.`,
    );
  }
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `Embedding dimension mismatch: expected ${EMBEDDING_DIMENSIONS} numbers from ${EMBEDDING_MODEL}, got ${vector.length}.`,
    );
  }
  const validated = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const val = vector[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new EmbeddingError(
        `Invalid embedding element at index ${i}: expected finite number.`,
      );
    }
    validated[i] = val;
  }
  return validated;
}

/** Validates a batch of embedding vectors against the expected item count and 1,024-dimension contract. */
export function validateEmbeddingBatch(
  vectors: unknown,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(vectors)) {
    throw new EmbeddingError(
      `Invalid embedding batch from ${EMBEDDING_MODEL}: expected array of ${expectedCount} vectors.`,
    );
  }
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `Embedding count mismatch from ${EMBEDDING_MODEL}: requested ${expectedCount} text(s), received ${vectors.length} vector(s).`,
    );
  }
  return vectors.map((vec) => validateEmbeddingVector(vec));
}

/** Formats a validated 1,024-dim vector into a pgvector literal (`[0.1,0.2,...]`). */
export function formatPgVectorLiteral(vector: number[]): string {
  const checked = validateEmbeddingVector(vector);
  return `[${checked.join(",")}]`;
}

/** Returns true when `USE_TEST_EMBEDDER` selects the deterministic offline test embedder. */
export function isTestEmbedderEnabled(env?: EmbedderEnv): boolean {
  const raw = env?.USE_TEST_EMBEDDER?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Deterministic 1,024-dimension offline test embedder for unit tests and CI.
 * Uses signed feature hashing over stemmed tokens, concept buckets, bigrams, and 3-grams,
 * then L2-normalizes to unit length so cosine distance works without network calls.
 */
export function deterministicTestEmbed(text: string): number[] {
  const normalized = text.trim().toLowerCase();
  if (!normalized) {
    throw new EmbeddingError("Cannot embed empty or whitespace-only text.");
  }

  const rawTokens = normalized
    .replace(/[^a-z0-9%\s-]/g, " ")
    .split(/[\s-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const contentTokens: string[] = [];
  for (const raw of rawTokens) {
    if (STOP_WORDS.has(raw)) {
      continue;
    }
    contentTokens.push(raw);
  }

  const features: Array<{ key: string; weight: number }> = [];
  const activeTokens = contentTokens.length > 0 ? contentTokens : rawTokens;

  for (const token of activeTokens) {
    const stemmed = stemToken(token);
    features.push({ key: `tok:${stemmed}`, weight: 1.5 });
    const concept = CONCEPT_MAP[token] ?? CONCEPT_MAP[stemmed];
    if (concept) {
      features.push({ key: `con:${concept}`, weight: 2.0 });
    }
    if (stemmed.length >= 3) {
      for (let i = 0; i <= stemmed.length - 3; i++) {
        features.push({ key: `tri:${stemmed.slice(i, i + 3)}`, weight: 0.3 });
      }
    }
  }

  for (let i = 0; i < activeTokens.length - 1; i++) {
    features.push({
      key: `bi:${stemToken(activeTokens[i]!)}_${stemToken(activeTokens[i + 1]!)}`,
      weight: 0.8,
    });
  }

  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const feature of features) {
    const idx = fnv1a32(feature.key, 0x811c9dc5) % EMBEDDING_DIMENSIONS;
    const signHash = fnv1a32(feature.key, 0x9e3779b9);
    const sign = (signHash & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * feature.weight;
  }

  let sumSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const v = vec[i] ?? 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) {
    vec[0] = 1;
    return vec;
  }

  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    vec[i] = Number(((vec[i] ?? 0) / norm).toFixed(6));
  }
  return validateEmbeddingVector(vec);
}

/**
 * Embeds a batch of non-empty texts using Cloudflare Workers AI (`@cf/baai/bge-m3`),
 * or the deterministic offline test embedder when `USE_TEST_EMBEDDER` is enabled.
 * Fails loudly if any returned vector does not have exact length 1,024.
 */
export async function embedBatch(
  env: EmbedderEnv,
  texts: string[],
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  const cleaned = texts.map((text, idx) => {
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) {
      throw new EmbeddingError(`Text at index ${idx} is empty.`);
    }
    return trimmed;
  });

  if (isTestEmbedderEnabled(env)) {
    return validateEmbeddingBatch(
      cleaned.map((text) => deterministicTestEmbed(text)),
      cleaned.length,
    );
  }

  if (!env.AI || typeof env.AI.run !== "function") {
    throw new EmbeddingError(
      "Workers AI binding (env.AI) is not configured. Add \"ai\": { \"binding\": \"AI\" } to wrangler.jsonc or enable USE_TEST_EMBEDDER for tests.",
    );
  }

  const vectors: number[][] = [];
  for (let offset = 0; offset < cleaned.length; offset += MAX_EMBED_BATCH_SIZE) {
    const chunk = cleaned.slice(offset, offset + MAX_EMBED_BATCH_SIZE);
    const output = (await env.AI.run(EMBEDDING_MODEL, {
      text: chunk,
      truncate_inputs: true,
    })) as { data?: unknown; response?: unknown };

    const rawVectors = output?.data ?? output?.response;
    const validatedChunk = validateEmbeddingBatch(rawVectors, chunk.length);
    vectors.push(...validatedChunk);
  }

  return vectors;
}

/** Embeds a single non-empty text into a validated 1,024-dimension vector. */
export async function embed(env: EmbedderEnv, text: string): Promise<number[]> {
  const [vector] = await embedBatch(env, [text]);
  if (!vector) {
    throw new EmbeddingError(`No embedding vector returned from ${EMBEDDING_MODEL}.`);
  }
  return vector;
}
