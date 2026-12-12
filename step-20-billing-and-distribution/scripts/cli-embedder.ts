import { resolve } from "node:path";
import {
  EMBEDDING_MODEL,
  MAX_EMBED_BATCH_SIZE,
  deterministicTestEmbed,
  validateEmbeddingBatch,
} from "../src/embeddings/embedder.ts";
import { parseEnvFile } from "./env.ts";

export interface CliEmbedder {
  mode: "test" | "workers-ai";
  embedTexts: (texts: string[]) => Promise<number[][]>;
}

/**
 * Resolves the CLI embedding client for `npm run embed` and `npm run eval:retrieval`:
 * either the offline deterministic test embedder (`--test-embedder` / `USE_TEST_EMBEDDER=true`)
 * or Cloudflare Workers AI REST API using `WORKERS_AI_API_TOKEN` (never `CLOUDFLARE_API_TOKEN`).
 */
export function createCliEmbedder(): CliEmbedder {
  const args = process.argv.slice(2);
  const useTestEmbedder =
    args.includes("--test-embedder") ||
    process.env.USE_TEST_EMBEDDER?.trim().toLowerCase() === "true" ||
    process.env.USE_TEST_EMBEDDER?.trim() === "1";

  if (useTestEmbedder) {
    return {
      mode: "test",
      embedTexts: async (texts: string[]) =>
        validateEmbeddingBatch(
          texts.map((text) => deterministicTestEmbed(text)),
          texts.length,
        ),
    };
  }

  const devVars = parseEnvFile(resolve(".dev.vars"));
  const apiToken =
    process.env.WORKERS_AI_API_TOKEN?.trim() ||
    devVars.WORKERS_AI_API_TOKEN?.trim() ||
    "";
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ||
    devVars.CLOUDFLARE_ACCOUNT_ID?.trim() ||
    "";

  if (!apiToken || !accountId) {
    throw new Error(
      "WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required in .dev.vars (or env) to call Workers AI. Set USE_TEST_EMBEDDER=true or pass --test-embedder for offline test mode.",
    );
  }

  return {
    mode: "workers-ai",
    embedTexts: async (texts: string[]) => {
      if (texts.length === 0) {
        return [];
      }
      const allVectors: number[][] = [];
      for (let offset = 0; offset < texts.length; offset += MAX_EMBED_BATCH_SIZE) {
        const chunk = texts.slice(offset, offset + MAX_EMBED_BATCH_SIZE);
        const response = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              text: chunk,
              truncate_inputs: true,
            }),
          },
        );

        const payload = (await response.json().catch(() => null)) as {
          success?: boolean;
          result?: { data?: unknown; response?: unknown };
          errors?: Array<{ message?: string }>;
        } | null;

        if (!response.ok || payload?.success === false) {
          const apiMessage =
            payload?.errors
              ?.map((e) => e.message)
              .filter(Boolean)
              .join("; ") || `HTTP ${response.status}`;
          throw new Error(`Workers AI embed request failed: ${apiMessage}`);
        }

        const rawVectors = payload?.result?.data ?? payload?.result?.response;
        allVectors.push(...validateEmbeddingBatch(rawVectors, chunk.length));
      }
      return allVectors;
    },
  };
}
