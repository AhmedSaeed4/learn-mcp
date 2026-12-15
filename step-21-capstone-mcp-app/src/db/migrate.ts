import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PgClientLike } from "./client.ts";

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/** Ensures `public.schema_migrations` exists and applies numbered SQL files in order inside transactions. */
export async function runMigrations(
  client: PgClientLike,
  migrationsDir: string,
): Promise<MigrationResult> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && /^\d+.*\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const existing = await client.query<{ filename: string; checksum: string }>(
    "SELECT filename, checksum FROM public.schema_migrations",
  );
  const appliedMap = new Map(
    existing.rows.map((row) => [row.filename, row.checksum]),
  );

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const filename of sqlFiles) {
    const rawSql = await readFile(join(migrationsDir, filename), "utf8");
    const sql = rawSql.replace(/\r\n/g, "\n");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    const recordedChecksum = appliedMap.get(filename);

    if (recordedChecksum !== undefined) {
      if (recordedChecksum !== checksum) {
        throw new Error(
          `Migration "${filename}" checksum mismatch (already applied with ${recordedChecksum.slice(0, 12)}..., current file is ${checksum.slice(0, 12)}...). Create a new numbered migration instead of editing an applied one.`,
        );
      }
      skipped.push(filename);
      continue;
    }

    let executableSql = sql;
    if (/^\d+_connector_role_and_grants\.sql$/i.test(filename)) {
      const roleRes = await client.query<{ rolsuper: boolean }>(
        "SELECT rolsuper FROM pg_roles WHERE rolname = 'stockroom_app'",
      );
      if (roleRes.rows[0]) {
        if (roleRes.rows[0].rolsuper) {
          throw new Error(
            "Existing role stockroom_app unexpectedly has SUPERUSER privilege.",
          );
        }
        // Non-superuser DB owners cannot pass NOSUPERUSER to ALTER ROLE on an existing cluster role.
        executableSql = sql.replace(
          /(ALTER ROLE stockroom_app WITH[\s\S]*?)\n\s*NOSUPERUSER\b/,
          "$1",
        );
      }
    }

    await client.query("BEGIN");
    try {
      await client.query(executableSql);
      await client.query(
        "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
        [filename, checksum],
      );
      await client.query("COMMIT");
      applied.push(filename);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }

  return { applied, skipped };
}
