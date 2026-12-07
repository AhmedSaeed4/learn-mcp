import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import {
  DEFAULT_POLICY_SIMILARITY_THRESHOLD,
  extractPolicyTitle,
  findProductsByMeaningInDb,
  resolvePolicySimilarityThreshold,
  searchPolicyPassagesInDb,
  splitPolicyIntoPassages,
} from "../src/db/policies.ts";
import { DEMO_ORG_ID } from "../src/db/seed.ts";
import { assertTestBranchMarker } from "../test/neon-guard.ts";
import { createCliEmbedder } from "./cli-embedder.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";

interface RetrievalEvalCase {
  id: string;
  company: "company-a" | "company-b";
  question: string;
  expected: { document_id: string; line: number } | "abstain";
}

interface ProductCodeEvalCase {
  id: string;
  question: string;
  expectedProductId: string;
  expectedSku: string;
}

interface EvalRowResult {
  id: string;
  company: "company-a" | "company-b";
  type: "answerable" | "abstain";
  passed: boolean;
  topSimilarity: number | null;
  details: string;
}

function getArgValue(flag: string): string | undefined {
  const args = process.argv.slice(2);
  const idx = args.indexOf(flag);
  if (idx !== -1) {
    const next = args[idx + 1]?.trim();
    return next && !next.startsWith("--") ? next : undefined;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1).trim() : undefined;
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function loadLocalPolicies(company: "company-a" | "company-b") {
  const dir = resolve("policies", company);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));
  return files.flatMap((filename) => {
    const raw = readFileSync(resolve(dir, filename), "utf8");
    const title = extractPolicyTitle(raw, filename);
    return splitPolicyIntoPassages(raw).map((p) => ({
      documentId: filename,
      title,
      line: p.line,
      content: p.content,
    }));
  });
}

async function runOfflineEval(
  cases: RetrievalEvalCase[],
  threshold: number,
  embedTexts: (texts: string[]) => Promise<number[][]>,
): Promise<EvalRowResult[]> {
  const companyADocs = loadLocalPolicies("company-a");
  const companyBDocs = loadLocalPolicies("company-b");

  const [aVecs, bVecs, qVecs] = await Promise.all([
    embedTexts(companyADocs.map((d) => d.content)),
    embedTexts(companyBDocs.map((d) => d.content)),
    embedTexts(cases.map((c) => c.question)),
  ]);

  const indexed = {
    "company-a": companyADocs.map((d, i) => ({ ...d, embedding: aVecs[i]! })),
    "company-b": companyBDocs.map((d, i) => ({ ...d, embedding: bVecs[i]! })),
  };

  return cases.map((item, idx) => {
    const qVec = qVecs[idx]!;
    const candidates = indexed[item.company]
      .map((p) => ({
        documentId: p.documentId,
        line: p.line,
        similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
      }))
      .sort(
        (a, b) =>
          b.similarity - a.similarity ||
          a.documentId.localeCompare(b.documentId) ||
          a.line - b.line,
      )
      .slice(0, 3);

    const bestSimilarity = candidates[0]?.similarity ?? null;
    const passing = candidates.filter((c) => c.similarity >= threshold);
    const abstained = passing.length === 0;

    if (item.expected === "abstain") {
      return {
        id: item.id,
        company: item.company,
        type: "abstain",
        passed: abstained,
        topSimilarity: bestSimilarity,
        details: abstained
          ? `abstained cleanly (top=${bestSimilarity?.toFixed(4) ?? "null"})`
          : `FAILED to abstain: returned ${passing[0]!.documentId}:${passing[0]!.line} (${passing[0]!.similarity})`,
      };
    }

    const expected = item.expected;
    const hitIndex = passing.findIndex(
      (p) => p.documentId === expected.document_id && p.line === expected.line,
    );
    const passed = !abstained && hitIndex !== -1;
    return {
      id: item.id,
      company: item.company,
      type: "answerable",
      passed,
      topSimilarity: bestSimilarity,
      details: passed
        ? `hit #${hitIndex + 1} (${expected.document_id}:${expected.line}, sim=${passing[hitIndex]!.similarity.toFixed(4)})`
        : `MISSED ${expected.document_id}:${expected.line} (top=${candidates.map((c) => `${c.documentId}:${c.line}=${c.similarity}`).join(", ")})`,
    };
  });
}

async function runDbEval(
  cases: RetrievalEvalCase[],
  threshold: number,
  embedTexts: (texts: string[]) => Promise<number[][]>,
  useTestBranch: boolean,
): Promise<{ rows: EvalRowResult[]; productCodePassed: number; productCodeTotal: number }> {
  const orgA = getArgValue("--org-a") ?? process.env.EMBED_ORG_A ?? DEMO_ORG_ID;
  const orgB = getArgValue("--org-b") ?? process.env.EMBED_ORG_B ?? DEMO_ORG_ID;

  let sharedUrl = "";
  let enterpriseUrl = "";
  if (useTestBranch) {
    const testVars = parseEnvFile(resolve(".dev.vars.test"));
    const devVars = parseEnvFile(resolve(".dev.vars"));
    const ownerVars = parseEnvFile(resolve(".dev.vars.owner"));
    const devGuardUrls = [
      ownerVars.OWNER_DATABASE_URL,
      ownerVars.OWNER_ENTERPRISE_DATABASE_URL,
      devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
    ];
    sharedUrl =
      process.env.TEST_OWNER_DATABASE_URL?.trim() ||
      testVars.TEST_OWNER_DATABASE_URL?.trim() ||
      "";
    enterpriseUrl =
      process.env.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
      testVars.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
      "";
    assertIsolatedTestBranchUrl(sharedUrl, devGuardUrls, "TEST_OWNER_DATABASE_URL");
    assertIsolatedTestBranchUrl(
      enterpriseUrl,
      devGuardUrls,
      "TEST_ENTERPRISE_OWNER_DATABASE_URL",
    );
  } else {
    const ownerVars = parseEnvFile(resolve(".dev.vars.owner"));
    sharedUrl =
      process.env.OWNER_DATABASE_URL?.trim() ||
      ownerVars.OWNER_DATABASE_URL?.trim() ||
      "";
    enterpriseUrl =
      process.env.OWNER_ENTERPRISE_DATABASE_URL?.trim() ||
      ownerVars.OWNER_ENTERPRISE_DATABASE_URL?.trim() ||
      "";
  }

  if (!sharedUrl || !enterpriseUrl) {
    throw new Error(
      "Database owner URLs are missing for --db/--test retrieval eval.",
    );
  }

  const qVecs = await embedTexts(cases.map((c) => c.question));
  const results: EvalRowResult[] = [];

  const runForTarget = async (
    company: "company-a" | "company-b",
    url: string,
    orgId: string,
  ) => {
    const normalized = normalizeDatabaseUrl(url, { forWorkersRuntime: false });
    await withDirectPgClient(
      normalized,
      async (client) => {
        if (useTestBranch) {
          await assertTestBranchMarker(client, company);
        }
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            orgId,
          ]);
          for (let i = 0; i < cases.length; i++) {
            const item = cases[i]!;
            if (item.company !== company) {
              continue;
            }
            const res = await searchPolicyPassagesInDb(client, orgId, qVecs[i]!, {
              limit: 3,
              threshold,
            });
            if (item.expected === "abstain") {
              results.push({
                id: item.id,
                company,
                type: "abstain",
                passed: res.abstained,
                topSimilarity: res.bestSimilarity,
                details: res.abstained
                  ? `abstained cleanly (top=${res.bestSimilarity?.toFixed(4) ?? "null"})`
                  : `FAILED to abstain: returned ${res.passages[0]?.documentId}:${res.passages[0]?.line} (sim=${res.passages[0]?.similarity.toFixed(4) ?? "null"})`,
              });
            } else {
              const expected = item.expected;
              const hitIdx = res.passages.findIndex(
                (p) =>
                  p.documentId === expected.document_id && p.line === expected.line,
              );
              const passed = !res.abstained && hitIdx !== -1;
              results.push({
                id: item.id,
                company,
                type: "answerable",
                passed,
                topSimilarity: res.bestSimilarity,
                details: passed
                  ? `hit #${hitIdx + 1} (${expected.document_id}:${expected.line}, sim=${res.passages[hitIdx]!.similarity.toFixed(4)})`
                  : `MISSED ${expected.document_id}:${expected.line} (abstained=${res.abstained}, top=${res.bestSimilarity?.toFixed(4) ?? "null"})`,
              });
            }
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        }
      },
      { forWorkersRuntime: false },
    );
  };

  await runForTarget("company-a", sharedUrl, orgA);
  await runForTarget("company-b", enterpriseUrl, orgB);

  const productCases = JSON.parse(
    readFileSync(resolve("evals/product-codes.json"), "utf8"),
  ) as ProductCodeEvalCase[];
  const pVecs = await embedTexts(productCases.map((p) => p.question));
  let productCodePassed = 0;

  await withDirectPgClient(
    normalizeDatabaseUrl(sharedUrl, { forWorkersRuntime: false }),
    async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          orgA,
        ]);
        for (let i = 0; i < productCases.length; i++) {
          const item = productCases[i]!;
          const found = await findProductsByMeaningInDb(client, orgA, pVecs[i]!, {
            limit: 3,
            searchText: item.question,
          });
          const top = found.products[0];
          const ok = top?.productId === item.expectedProductId;
          if (ok) {
            productCodePassed += 1;
          }
          console.log(
            `[product-code ${item.id}] "${item.question}" -> ${ok ? "PASS" : "FAIL"} (top=${top?.productId ?? "none"} / ${top?.sku ?? "none"}, keywordMatch=${top?.keywordMatch ?? false})`,
          );
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    },
    { forWorkersRuntime: false },
  );

  const orderMap = new Map(cases.map((c, idx) => [c.id, idx]));
  results.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));

  return {
    rows: results,
    productCodePassed,
    productCodeTotal: productCases.length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const useDb = args.includes("--db") || args.includes("--test");
  const useTestBranch = args.includes("--test");
  const thresholdArg = getArgValue("--threshold");
  const threshold = resolvePolicySimilarityThreshold(
    thresholdArg ??
      process.env.POLICY_SIMILARITY_THRESHOLD ??
      String(DEFAULT_POLICY_SIMILARITY_THRESHOLD),
  );

  const cases = JSON.parse(
    readFileSync(resolve("evals/retrieval.json"), "utf8"),
  ) as RetrievalEvalCase[];

  const embedder = createCliEmbedder();
  console.log(
    `Running retrieval eval (${cases.length} questions, mode=${embedder.mode}, source=${useDb ? (useTestBranch ? "neon-test" : "neon-dev") : "local-policies"}, threshold=${threshold.toFixed(2)})...`,
  );

  let rows: EvalRowResult[];
  let productCodeSummary = "";

  if (useDb) {
    const dbOutcome = await runDbEval(
      cases,
      threshold,
      embedder.embedTexts,
      useTestBranch,
    );
    rows = dbOutcome.rows;
    productCodeSummary = `, product-code-top1: ${dbOutcome.productCodePassed}/${dbOutcome.productCodeTotal}`;
    if (dbOutcome.productCodePassed < dbOutcome.productCodeTotal) {
      process.exitCode = 1;
    }
  } else {
    rows = await runOfflineEval(cases, threshold, embedder.embedTexts);
  }

  for (const row of rows) {
    console.log(
      `[${row.passed ? "PASS" : "FAIL"}] ${row.id} (${row.company}, ${row.type}): ${row.details}`,
    );
  }

  const answerable = rows.filter((r) => r.type === "answerable");
  const abstains = rows.filter((r) => r.type === "abstain");
  const foundInTopThree = answerable.filter((r) => r.passed).length;
  const correctAbstentions = abstains.filter((r) => r.passed).length;

  console.log(
    `Summary: found-in-the-top-three: ${foundInTopThree}/${answerable.length}, correct abstentions: ${correctAbstentions}/${abstains.length}${productCodeSummary}`,
  );

  if (foundInTopThree < answerable.length || correctAbstentions < abstains.length) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`eval:retrieval failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
});
