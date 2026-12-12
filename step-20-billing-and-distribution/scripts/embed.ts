import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import {
  extractPolicyTitle,
  replacePolicyDocumentInDb,
  splitPolicyIntoPassages,
} from "../src/db/policies.ts";
import { DEMO_ORG_ID } from "../src/db/seed.ts";
import {
  EMBEDDING_MODEL,
  formatPgVectorLiteral,
} from "../src/embeddings/embedder.ts";
import { assertTestBranchMarker } from "../test/neon-guard.ts";
import { createCliEmbedder } from "./cli-embedder.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";

interface EmbedTarget {
  label: string;
  url: string;
  source: string;
  useTest: boolean;
  policyFolder: "company-a" | "company-b";
  orgId: string;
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

function validateOrgIdArg(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new Error(`${label} must be a non-empty identifier without whitespace.`);
  }
  return trimmed;
}

function resolveTargets(): EmbedTarget[] {
  const args = process.argv.slice(2);
  const useTest = args.includes("--test");
  const useEnterpriseOnly = args.includes("--enterprise");
  const useSharedOnly = args.includes("--shared");

  if (useEnterpriseOnly && useSharedOnly) {
    throw new Error("Pass either --shared or --enterprise, not both.");
  }

  const orgA = validateOrgIdArg(
    getArgValue("--org-a") ?? process.env.EMBED_ORG_A ?? DEMO_ORG_ID,
    "--org-a",
  );
  const orgB = validateOrgIdArg(
    getArgValue("--org-b") ?? process.env.EMBED_ORG_B ?? DEMO_ORG_ID,
    "--org-b",
  );

  const targets: EmbedTarget[] = [];

  if (useTest) {
    const testEnv = parseEnvFile(resolve(".dev.vars.test"));
    const devEnv = parseEnvFile(resolve(".dev.vars"));
    const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
    const devGuardUrls = [
      ownerEnv.OWNER_DATABASE_URL,
      ownerEnv.OWNER_ENTERPRISE_DATABASE_URL,
      devEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      devEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
    ];

    if (!useEnterpriseOnly) {
      const sharedUrl =
        process.env.TEST_OWNER_DATABASE_URL?.trim() ||
        testEnv.TEST_OWNER_DATABASE_URL?.trim() ||
        "";
      if (!sharedUrl) {
        throw new Error(
          "TEST_OWNER_DATABASE_URL is not set in environment or .dev.vars.test.",
        );
      }
      assertIsolatedTestBranchUrl(
        sharedUrl,
        devGuardUrls,
        "TEST_OWNER_DATABASE_URL",
      );
      targets.push({
        label: "shared (test neondb)",
        url: sharedUrl,
        source: ".dev.vars.test (test branch shared owner)",
        useTest: true,
        policyFolder: "company-a",
        orgId: orgA,
      });
    }

    if (!useSharedOnly) {
      const entUrl =
        process.env.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
        testEnv.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
        "";
      if (!entUrl) {
        throw new Error(
          "TEST_ENTERPRISE_OWNER_DATABASE_URL is not set in environment or .dev.vars.test.",
        );
      }
      assertIsolatedTestBranchUrl(
        entUrl,
        devGuardUrls,
        "TEST_ENTERPRISE_OWNER_DATABASE_URL",
      );
      targets.push({
        label: "enterprise (test stockroom_enterprise)",
        url: entUrl,
        source: ".dev.vars.test (test branch enterprise owner)",
        useTest: true,
        policyFolder: "company-b",
        orgId: orgB,
      });
    }

    return targets;
  }

  const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));

  if (!useEnterpriseOnly) {
    const sharedFromEnv = process.env.OWNER_DATABASE_URL?.trim();
    const sharedUrl =
      sharedFromEnv || ownerEnv.OWNER_DATABASE_URL?.trim() || "";
    if (!sharedUrl) {
      throw new Error(
        "OWNER_DATABASE_URL is not set in environment or .dev.vars.owner.",
      );
    }
    targets.push({
      label: "shared (neondb)",
      url: sharedUrl,
      source: sharedFromEnv
        ? "OWNER_DATABASE_URL env"
        : ".dev.vars.owner (dev branch shared owner)",
      useTest: false,
      policyFolder: "company-a",
      orgId: orgA,
    });
  }

  if (!useSharedOnly) {
    const entFromEnv = process.env.OWNER_ENTERPRISE_DATABASE_URL?.trim();
    const entUrl =
      entFromEnv || ownerEnv.OWNER_ENTERPRISE_DATABASE_URL?.trim() || "";
    if (!entUrl) {
      throw new Error(
        "OWNER_ENTERPRISE_DATABASE_URL is not set in environment or .dev.vars.owner.",
      );
    }
    targets.push({
      label: "enterprise (stockroom_enterprise)",
      url: entUrl,
      source: entFromEnv
        ? "OWNER_ENTERPRISE_DATABASE_URL env"
        : ".dev.vars.owner (dev branch enterprise owner)",
      useTest: false,
      policyFolder: "company-b",
      orgId: orgB,
    });
  }

  return targets;
}

function loadPolicyFiles(folder: "company-a" | "company-b"): Array<{
  documentId: string;
  title: string;
  passages: Array<{ line: number; content: string }>;
}> {
  const dir = resolve("policies", folder);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new Error(`No policy .md files found in ${dir}`);
  }

  return files.map((filename) => {
    const raw = readFileSync(resolve(dir, filename), "utf8");
    return {
      documentId: filename,
      title: extractPolicyTitle(raw, filename),
      passages: splitPolicyIntoPassages(raw),
    };
  });
}

async function main() {
  const targets = resolveTargets();
  const embedder = createCliEmbedder();
  console.log(
    `Embedding Stockroom policies & product descriptions using ${EMBEDDING_MODEL} (${embedder.mode} mode)...`,
  );

  for (const target of targets) {
    const normalizedUrl = normalizeDatabaseUrl(target.url, {
      forWorkersRuntime: false,
    });
    const parsed = new URL(normalizedUrl);
    const dbName = parsed.pathname.replace(/^\//, "") || "unknown";
    const docs = loadPolicyFiles(target.policyFolder);

    const allTexts = docs.flatMap((d) => d.passages.map((p) => p.content));
    const policyVectors = await embedder.embedTexts(allTexts);

    let cursor = 0;
    const embeddedDocs = docs.map((doc) => {
      const passages = doc.passages.map((p) => ({
        ...p,
        embedding: policyVectors[cursor++]!,
      }));
      return {
        documentId: doc.documentId,
        title: doc.title,
        passages,
      };
    });

    console.log(
      `Loading ${target.label} (${parsed.hostname}/${dbName}, org=${target.orgId}, policySet=${target.policyFolder})...`,
    );

    const summary = await withDirectPgClient(
      normalizedUrl,
      async (client) => {
        if (target.useTest) {
          await assertTestBranchMarker(client, target.label);
        }

        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            target.orgId,
          ]);

          let totalPassages = 0;
          for (const doc of embeddedDocs) {
            const res = await replacePolicyDocumentInDb(client, target.orgId, doc);
            totalPassages += res.passageCount;
          }

          if (target.orgId !== DEMO_ORG_ID) {
            // Backfill empty sample product descriptions from org_stockroom_demo for pre-Step-08 seeded companies.
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [
              DEMO_ORG_ID,
            ]);
            const demoDescRes = await client.query<{
              product_id: string;
              description: string;
            }>(
              `SELECT product_id, description
               FROM public.products
               WHERE org_id = $1 AND BTRIM(description) <> ''`,
              [DEMO_ORG_ID],
            );
            if (demoDescRes.rows.length > 0) {
              await client.query("SELECT set_config('app.tenant_id', $1, true)", [
                target.orgId,
              ]);
              await client.query(
                `UPDATE public.products AS p
                 SET description = d.description
                 FROM jsonb_to_recordset($2::jsonb) AS d(product_id text, description text)
                 WHERE p.org_id = $1 AND p.product_id = d.product_id AND BTRIM(p.description) = ''`,
                [target.orgId, JSON.stringify(demoDescRes.rows)],
              );
            }
          }

          const prodOrgs =
            target.orgId === DEMO_ORG_ID
              ? [DEMO_ORG_ID]
              : [target.orgId, DEMO_ORG_ID];

          let productsEmbedded = 0;
          for (const productOrgId of prodOrgs) {
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [
              productOrgId,
            ]);
            const prodRes = await client.query<{
              product_id: string;
              description: string;
            }>(
              `SELECT product_id, description
               FROM public.products
               WHERE org_id = $1 AND BTRIM(description) <> ''
               ORDER BY product_id ASC`,
              [productOrgId],
            );

            if (prodRes.rows.length > 0) {
              const prodVectors = await embedder.embedTexts(
                prodRes.rows.map((r) => r.description),
              );
              const payload = prodRes.rows.map((r, idx) => ({
                product_id: r.product_id,
                embedding: formatPgVectorLiteral(prodVectors[idx]!),
              }));
              await client.query(
                `UPDATE public.products AS p
                 SET description_embedding = v.embedding::vector(1024)
                 FROM jsonb_to_recordset($2::jsonb) AS v(product_id text, embedding text)
                 WHERE p.org_id = $1 AND p.product_id = v.product_id`,
                [productOrgId, JSON.stringify(payload)],
              );
              productsEmbedded += prodRes.rows.length;
            }
          }

          await client.query("COMMIT");
          return {
            documents: embeddedDocs.length,
            passages: totalPassages,
            productsEmbedded,
          };
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        }
      },
      { forWorkersRuntime: false },
    );

    console.log(
      `[${target.label}] Embedded ${summary.documents} policy document(s), ${summary.passages} passage(s), and ${summary.productsEmbedded} product description(s).`,
    );
  }
}

main().catch((error) => {
  console.error(`embed failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
});
