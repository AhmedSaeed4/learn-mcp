import { z } from "zod";
import {
  EMBEDDING_DIMENSIONS,
  formatPgVectorLiteral,
} from "../embeddings/embedder.ts";
import type { PgClientLike } from "./client.ts";
import { ToolInputError } from "./queries.ts";

export const MAX_POLICY_DOCUMENT_CHARS = 16_000;
export const MAX_POLICY_PASSAGES = 100;
export const MAX_POLICY_PASSAGE_CHARS = 2_000;
export const DEFAULT_POLICY_SIMILARITY_THRESHOLD = 0.58;

export const policyDocumentIdSchema = z
  .string()
  .trim()
  .min(1, "documentId cannot be empty.")
  .max(120, "documentId must be 120 characters or fewer.")
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    "documentId must start with a letter or digit and contain only letters, digits, '.', '_', or '-'.",
  );

export const policyTitleSchema = z
  .string()
  .trim()
  .min(1, "title cannot be empty.")
  .max(160, "title must be 160 characters or fewer.");

export interface SplitPolicyPassage {
  line: number;
  content: string;
}

/**
 * Splits a policy document into one passage per non-empty, non-heading rule line,
 * preserving 1-based line numbers so every search result cites its exact source line.
 */
export function splitPolicyIntoPassages(rawContent: string): SplitPolicyPassage[] {
  if (typeof rawContent !== "string") {
    throw new ToolInputError("Policy document content must be a string.");
  }
  const normalized = rawContent.replace(/\r\n/g, "\n");
  if (normalized.length > MAX_POLICY_DOCUMENT_CHARS) {
    throw new ToolInputError(
      `Policy document is too large (${normalized.length} chars; maximum is ${MAX_POLICY_DOCUMENT_CHARS} chars). Split it into smaller documents.`,
    );
  }
  if (!normalized.trim()) {
    throw new ToolInputError(
      "Policy document cannot be empty. Provide at least one rule line.",
    );
  }

  const lines = normalized.split("\n");
  const passages: SplitPolicyPassage[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx]?.trim() ?? "";
    if (!trimmed) {
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      continue;
    }
    if (trimmed.length > MAX_POLICY_PASSAGE_CHARS) {
      throw new ToolInputError(
        `Rule at line ${idx + 1} is too long (${trimmed.length} chars; maximum is ${MAX_POLICY_PASSAGE_CHARS} chars per rule).`,
      );
    }
    passages.push({
      line: idx + 1,
      content: trimmed,
    });
  }

  if (passages.length === 0) {
    throw new ToolInputError(
      "Policy document has no rule lines (headings and blank lines alone are not searchable passages).",
    );
  }
  if (passages.length > MAX_POLICY_PASSAGES) {
    throw new ToolInputError(
      `Policy document has too many rules (${passages.length}; maximum is ${MAX_POLICY_PASSAGES} rules per document).`,
    );
  }

  return passages;
}

/** Extracts the first markdown `# Heading` from a policy file, falling back to `fallbackTitle`. */
export function extractPolicyTitle(
  rawContent: string,
  fallbackTitle: string,
): string {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  for (const line of normalized.split("\n")) {
    const match = /^#\s+(.+)$/.exec(line.trim());
    if (match?.[1]) {
      return match[1].trim().slice(0, 160);
    }
  }
  return fallbackTitle.trim().slice(0, 160) || "Sales Policy";
}

/** Resolves the similarity threshold from runtime config, rejecting `<= 0`, `> 1`, or `NaN`. */
export function resolvePolicySimilarityThreshold(rawValue?: string): number {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return DEFAULT_POLICY_SIMILARITY_THRESHOLD;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    console.warn(
      `Invalid POLICY_SIMILARITY_THRESHOLD "${trimmed}" (must be > 0 and <= 1); falling back to ${DEFAULT_POLICY_SIMILARITY_THRESHOLD}.`,
    );
    return DEFAULT_POLICY_SIMILARITY_THRESHOLD;
  }
  return parsed;
}

export interface EmbeddedPolicyPassage extends SplitPolicyPassage {
  embedding: number[];
}

export const replacePolicyDocumentOutputSchema = z.object({
  organizationId: z.string(),
  documentId: z.string(),
  title: z.string(),
  passageCount: z.number().int().positive(),
  replacedPrevious: z.boolean(),
  updatedAt: z.string(),
  summary: z.string(),
});

export type ReplacePolicyDocumentResult = z.infer<
  typeof replacePolicyDocumentOutputSchema
>;

/**
 * Replaces a company's policy document and all of its embedded passages inside the caller's
 * active tenant transaction (`app.tenant_id` already set via `withTenantDb` or migration script).
 */
export async function replacePolicyDocumentInDb(
  tx: PgClientLike,
  orgId: string,
  input: {
    documentId: string;
    title: string;
    passages: EmbeddedPolicyPassage[];
  },
): Promise<ReplacePolicyDocumentResult> {
  if (input.passages.length === 0) {
    throw new ToolInputError("Cannot store a policy document with 0 passages.");
  }

  const existingRes = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM public.policy_documents
       WHERE org_id = $1 AND document_id = $2
     ) AS exists`,
    [orgId, input.documentId],
  );
  const replacedPrevious = Boolean(existingRes.rows[0]?.exists);

  const docRes = await tx.query<{ updated_at: string }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       updated_at = now()
     RETURNING updated_at::text AS updated_at`,
    [orgId, input.documentId, input.title],
  );
  const updatedAt = docRes.rows[0]?.updated_at ?? new Date().toISOString();

  await tx.query(
    `DELETE FROM public.policy_passages
     WHERE org_id = $1 AND document_id = $2`,
    [orgId, input.documentId],
  );

  const serializedPassages = input.passages.map((p) => {
    if (p.embedding.length !== EMBEDDING_DIMENSIONS) {
      throw new ToolInputError(
        `Passage at line ${p.line} has invalid embedding length ${p.embedding.length} (expected ${EMBEDDING_DIMENSIONS}).`,
      );
    }
    return {
      line: p.line,
      content: p.content,
      embedding: formatPgVectorLiteral(p.embedding),
    };
  });

  await tx.query(
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
     SELECT
       $1,
       $2,
       r.line,
       r.content,
       r.embedding::vector(1024)
     FROM jsonb_to_recordset($3::jsonb) AS r(line integer, content text, embedding text)`,
    [orgId, input.documentId, JSON.stringify(serializedPassages)],
  );

  const summary = replacedPrevious
    ? `Replaced policy document "${input.documentId}" (${input.title}) for company ${orgId} with ${input.passages.length} embedded rule passage(s).`
    : `Added policy document "${input.documentId}" (${input.title}) for company ${orgId} with ${input.passages.length} embedded rule passage(s).`;

  return {
    organizationId: orgId,
    documentId: input.documentId,
    title: input.title,
    passageCount: input.passages.length,
    replacedPrevious,
    updatedAt,
    summary,
  };
}

export const policyCitationSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  line: z.number().int().positive(),
  content: z.string(),
  similarity: z.number(),
});

export const searchSalesPolicyOutputSchema = z.object({
  organizationId: z.string(),
  abstained: z.boolean(),
  threshold: z.number(),
  bestSimilarity: z.number().nullable(),
  passages: z.array(policyCitationSchema),
  message: z.string(),
});

export type SearchSalesPolicyResult = z.infer<
  typeof searchSalesPolicyOutputSchema
>;

/**
 * Searches `public.policy_passages` by cosine distance for `orgId`, returning up to `limit`
 * (max 3) cited passages meeting `threshold`, or abstaining when no passage is close enough.
 */
export async function searchPolicyPassagesInDb(
  tx: PgClientLike,
  orgId: string,
  queryEmbedding: number[],
  options: { limit?: number; threshold?: number } = {},
): Promise<SearchSalesPolicyResult> {
  const limit = options.limit ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 3) {
    throw new ToolInputError("Limit must be between 1 and 3.");
  }
  const threshold = options.threshold ?? DEFAULT_POLICY_SIMILARITY_THRESHOLD;
  const vectorLiteral = formatPgVectorLiteral(queryEmbedding);

  // pgvector 0.8+: keep filtered HNSW scans complete when per-tenant selectivity grows.
  await tx.query("SET LOCAL hnsw.iterative_scan = strict_order");

  const res = await tx.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       pp.document_id,
       pd.title,
       pp.line::INTEGER AS line,
       pp.content,
       (1 - (pp.embedding <=> $2::vector))::DOUBLE PRECISION AS similarity
     FROM public.policy_passages AS pp
     INNER JOIN public.policy_documents AS pd
       ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
     WHERE pp.org_id = $1
     ORDER BY pp.embedding <=> $2::vector ASC
     LIMIT $3`,
    [orgId, vectorLiteral, limit],
  );

  const bestSimilarity =
    res.rows[0] !== undefined ? Number(res.rows[0].similarity.toFixed(4)) : null;

  const passing = res.rows
    .filter((row) => row.similarity >= threshold)
    .map((row) => ({
      documentId: row.document_id,
      title: row.title,
      line: row.line,
      content: row.content,
      similarity: Number(row.similarity.toFixed(4)),
    }));

  if (passing.length === 0) {
    return {
      organizationId: orgId,
      abstained: true,
      threshold,
      bestSimilarity,
      passages: [],
      message:
        bestSimilarity === null
          ? "Abstained: this company has no embedded policy documents yet. Tell the user plainly that the policies do not cover this question and advise checking with a manager."
          : `Abstained: top similarity (${bestSimilarity.toFixed(4)}) is below threshold (${threshold.toFixed(2)}). Tell the user plainly that the company's policies do not cover this question and advise checking with a manager.`,
    };
  }

  return {
    organizationId: orgId,
    abstained: false,
    threshold,
    bestSimilarity,
    passages: passing,
    message: `Found ${passing.length} matching policy passage(s) for company ${orgId}. Cite the documentId and line number for every rule you reference.`,
  };
}

export const foundProductSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  categoryName: z.string(),
  catalogPrice: z.number().positive(),
  active: z.boolean(),
  description: z.string(),
  similarity: z.number(),
  keywordMatch: z.boolean(),
});

export const findProductsOutputSchema = z.object({
  organizationId: z.string(),
  products: z.array(foundProductSchema),
  returned: z.number().int().nonnegative(),
  summary: z.string(),
});

export type FindProductsResult = z.infer<typeof findProductsOutputSchema>;

/** Extracts uppercase alphanumeric/hyphen code tokens (e.g. `SKU-BLCH-10`, `PROD-OIL05`) for exact lexical matching. */
export function extractProductCodeTokens(searchText: string): string[] {
  const matches = searchText.toUpperCase().match(/[A-Z0-9]+(?:-[A-Z0-9]+)+/g);
  if (!matches) {
    return [];
  }
  return Array.from(new Set(matches)).slice(0, 5);
}

/**
 * Searches company `public.products` using hybrid word+code matching beside pgvector cosine
 * similarity over `description_embedding`, scoped strictly to `orgId`.
 */
export async function findProductsByMeaningInDb(
  tx: PgClientLike,
  orgId: string,
  queryEmbedding: number[],
  options: { limit?: number; includeInactive?: boolean; searchText?: string } = {},
): Promise<FindProductsResult> {
  const limit = options.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new ToolInputError("Limit must be between 1 and 10.");
  }
  const includeInactive = Boolean(options.includeInactive);
  const vectorLiteral = formatPgVectorLiteral(queryEmbedding);
  const searchText = options.searchText?.trim() ?? "";
  const codeTokens = extractProductCodeTokens(searchText);

  // pgvector 0.8+: keep filtered HNSW scans complete when per-tenant selectivity grows.
  await tx.query("SET LOCAL hnsw.iterative_scan = strict_order");

  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    catalog_price: number;
    active: boolean;
    description: string;
    similarity: number;
    keyword_match: boolean;
  }>(
    `WITH scored AS (
       SELECT
         p.product_id,
         p.sku,
         p.name,
         c.name AS category_name,
         p.catalog_price::DOUBLE PRECISION AS catalog_price,
         p.active,
         p.description,
         COALESCE((1 - (p.description_embedding <=> $2::vector))::DOUBLE PRECISION, 0) AS vec_sim,
         (
           UPPER(p.sku) = ANY($6::text[])
           OR UPPER(p.product_id) = ANY($6::text[])
           OR (
             $5 <> ''
             AND to_tsvector(
               'simple',
               p.sku || ' ' || p.product_id || ' ' || p.name || ' ' || p.description
             ) @@ plainto_tsquery('simple', $5)
           )
         ) AS keyword_match,
         CASE
           WHEN UPPER(p.sku) = ANY($6::text[]) OR UPPER(p.product_id) = ANY($6::text[]) THEN 1.0
           WHEN $5 <> '' THEN LEAST(
             0.5,
             ts_rank_cd(
               to_tsvector(
                 'simple',
                 p.sku || ' ' || p.product_id || ' ' || p.name || ' ' || p.description
               ),
               plainto_tsquery('simple', $5)
             )::DOUBLE PRECISION * 0.5
           )
           ELSE 0
         END AS lexical_boost
       FROM public.products AS p
       INNER JOIN public.categories AS c
         ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1
         AND ($3::boolean OR p.active = true)
         AND (
           p.description_embedding IS NOT NULL
           OR UPPER(p.sku) = ANY($6::text[])
           OR UPPER(p.product_id) = ANY($6::text[])
         )
     )
     SELECT
       product_id,
       sku,
       name,
       category_name,
       catalog_price,
       active,
       description,
       vec_sim AS similarity,
       keyword_match
     FROM scored
     ORDER BY (vec_sim + lexical_boost) DESC, keyword_match DESC, product_id ASC
     LIMIT $4`,
    [orgId, vectorLiteral, includeInactive, limit, searchText, codeTokens],
  );

  const products = res.rows.map((row) => ({
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    categoryName: row.category_name,
    catalogPrice: row.catalog_price,
    active: row.active,
    description: row.description,
    similarity: Number(row.similarity.toFixed(4)),
    keywordMatch: row.keyword_match,
  }));

  const summary =
    products.length === 0
      ? `No matching products found for company ${orgId}. Run npm run embed to embed product descriptions.`
      : `Found ${products.length} product match(es) for company ${orgId}. Cite the SKU and product name when recommending items.`;

  return {
    organizationId: orgId,
    products,
    returned: products.length,
    summary,
  };
}
