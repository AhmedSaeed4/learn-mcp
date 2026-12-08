import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_POLICY_SIMILARITY_THRESHOLD,
  MAX_POLICY_DOCUMENT_CHARS,
  MAX_POLICY_PASSAGES,
  resolvePolicySimilarityThreshold,
  splitPolicyIntoPassages,
} from "../../src/db/policies";
import { ToolInputError } from "../../src/db/queries";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingError,
  deterministicTestEmbed,
  embed,
  embedBatch,
  validateEmbeddingBatch,
  validateEmbeddingVector,
} from "../../src/embeddings/embedder";

describe("embedder validation, deterministic test embedder, and policy rule splitting", () => {
  it("validates 1,024-dimension vectors and fails loudly on dimension or type mismatches", async () => {
    const valid = deterministicTestEmbed("New customers receive up to 20% off.");
    expect(valid).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(validateEmbeddingVector(valid)).toHaveLength(1024);

    // 768-dim mismatch must fail loudly.
    expect(() => validateEmbeddingVector(new Array(768).fill(0.1))).toThrow(
      EmbeddingError,
    );
    expect(() => validateEmbeddingVector(new Array(1025).fill(0.1))).toThrow(
      EmbeddingError,
    );
    expect(() => validateEmbeddingVector("not-a-vector")).toThrow(
      EmbeddingError,
    );

    const withNaN = [...valid];
    withNaN[10] = Number.NaN;
    expect(() => validateEmbeddingVector(withNaN)).toThrow(EmbeddingError);

    expect(() => validateEmbeddingBatch([valid], 2)).toThrow(EmbeddingError);

    // Mock env.AI returning 768 numbers -> embed() throws loudly.
    const badAiEnv = {
      AI: {
        run: async () => ({
          data: [new Array(768).fill(0.25)],
        }),
      } as unknown as Ai,
      USE_TEST_EMBEDDER: "false",
    };
    await expect(embed(badAiEnv, "test question")).rejects.toThrow(
      /dimension mismatch.*1024.*768/i,
    );

    // Mock env.AI returning valid 1,024-dim vector -> embed() succeeds and passes model + text.
    const seenCalls: Array<{ model: string; text: unknown }> = [];
    const goodAiEnv = {
      AI: {
        run: async (model: string, input: { text: string[] }) => {
          seenCalls.push({ model, text: input.text });
          return { data: [valid] };
        },
      } as unknown as Ai,
      USE_TEST_EMBEDDER: "false",
    };
    const result = await embed(goodAiEnv, "New customer discount");
    expect(result).toHaveLength(1024);
    expect(seenCalls).toEqual([
      { model: EMBEDDING_MODEL, text: ["New customer discount"] },
    ]);

    // Missing AI binding when test embedder is disabled fails loudly.
    await expect(
      embed({ USE_TEST_EMBEDDER: "false" }, "hello"),
    ).rejects.toThrow(EmbeddingError);
  });

  it("produces deterministic 1,024-dim offline embeddings without network calls when USE_TEST_EMBEDDER is enabled", async () => {
    const a1 = await embed(
      { USE_TEST_EMBEDDER: "true" },
      "Can I give a 15% discount to a new customer?",
    );
    const a2 = await embed(
      { USE_TEST_EMBEDDER: "true" },
      "Can I give a 15% discount to a new customer?",
    );
    expect(a1).toEqual(a2);
    expect(a1).toHaveLength(1024);

    const batch = await embedBatch({ USE_TEST_EMBEDDER: "true" }, [
      "1. New customers receive up to 20% off.",
      "2. Opened containers cannot be returned.",
    ]);
    expect(batch).toHaveLength(2);
    expect(batch[0]).toHaveLength(1024);
    expect(batch[1]).toHaveLength(1024);

    await expect(
      embed({ USE_TEST_EMBEDDER: "true" }, "   "),
    ).rejects.toThrow(EmbeddingError);
  });

  it("splits policy documents into one passage per rule with 1-based line numbers and rejects oversized inputs", () => {
    const doc = [
      "# Discounts Policy",
      "",
      "1. New customers get up to 20% off.",
      "2. Bulk orders over $2,500 get 12% off.",
    ].join("\n");

    expect(splitPolicyIntoPassages(doc)).toEqual([
      { line: 3, content: "1. New customers get up to 20% off." },
      { line: 4, content: "2. Bulk orders over $2,500 get 12% off." },
    ]);

    expect(() => splitPolicyIntoPassages("   \n# Heading Only\n")).toThrow(
      ToolInputError,
    );

    const tooBig = "x".repeat(MAX_POLICY_DOCUMENT_CHARS + 1);
    expect(() => splitPolicyIntoPassages(tooBig)).toThrow(ToolInputError);

    const tooManyRules = Array.from(
      { length: MAX_POLICY_PASSAGES + 1 },
      (_, idx) => `${idx + 1}. Rule ${idx + 1}`,
    ).join("\n");
    expect(() => splitPolicyIntoPassages(tooManyRules)).toThrow(ToolInputError);
  });

  it("guards POLICY_SIMILARITY_THRESHOLD against <= 0, > 1, and non-numeric values", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(resolvePolicySimilarityThreshold(undefined)).toBe(
        DEFAULT_POLICY_SIMILARITY_THRESHOLD,
      );
      expect(resolvePolicySimilarityThreshold("  ")).toBe(
        DEFAULT_POLICY_SIMILARITY_THRESHOLD,
      );
      expect(resolvePolicySimilarityThreshold("0.65")).toBe(0.65);
      expect(resolvePolicySimilarityThreshold("1")).toBe(1);

      for (const bad of ["0", "-0.1", "1.01", "NaN", "abc"]) {
        expect(resolvePolicySimilarityThreshold(bad)).toBe(
          DEFAULT_POLICY_SIMILARITY_THRESHOLD,
        );
      }
      expect(warnSpy).toHaveBeenCalledTimes(5);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
