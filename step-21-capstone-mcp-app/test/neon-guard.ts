import type { PgClientLike } from "../src/db/client.ts";

export const TEST_GUARD_SCHEMA = "test_guard";
export const TEST_GUARD_TABLE = "branch_marker";
export const TEST_GUARD_ROLE = "vitest_test_branch";

/**
 * Creates the isolated `test_guard.branch_marker` sentinel strictly on Neon's `test` branch
 * and grants read-only access to `stockroom_app` when that role exists.
 */
export async function ensureTestBranchMarker(
  client: PgClientLike,
): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS test_guard`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS test_guard.branch_marker (
      branch_role TEXT PRIMARY KEY CHECK (branch_role = '${TEST_GUARD_ROLE}'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await client.query(
    `INSERT INTO test_guard.branch_marker (branch_role)
     VALUES ($1)
     ON CONFLICT (branch_role) DO NOTHING`,
    [TEST_GUARD_ROLE],
  );
  await client.query(`
    DO $$
    BEGIN
      REVOKE ALL ON SCHEMA test_guard FROM PUBLIC;
      REVOKE ALL ON TABLE test_guard.branch_marker FROM PUBLIC;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
        REVOKE ALL ON SCHEMA test_guard FROM stockroom_app;
        REVOKE ALL ON TABLE test_guard.branch_marker FROM stockroom_app;
        GRANT USAGE ON SCHEMA test_guard TO stockroom_app;
        GRANT SELECT ON TABLE test_guard.branch_marker TO stockroom_app;
      END IF;
    END $$;
  `);
}

/** Checks whether the connected database carries the `test_guard.branch_marker` row. */
export async function hasTestBranchMarker(
  client: PgClientLike,
): Promise<boolean> {
  const tableRes = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2
     ) AS exists`,
    [TEST_GUARD_SCHEMA, TEST_GUARD_TABLE],
  );
  if (!tableRes.rows[0]?.exists) {
    return false;
  }
  const markerRes = await client.query<{ branch_role: string }>(
    `SELECT branch_role FROM test_guard.branch_marker WHERE branch_role = $1 LIMIT 1`,
    [TEST_GUARD_ROLE],
  );
  return markerRes.rows[0]?.branch_role === TEST_GUARD_ROLE;
}

/** Fails closed if Vitest setup, migrations, or tenant cleanup target an unmarked branch (`dev` or hosted branches). */
export async function assertTestBranchMarker(
  client: PgClientLike,
  databaseLabel = "Neon database",
): Promise<void> {
  const ok = await hasTestBranchMarker(client);
  if (!ok) {
    throw new Error(
      `Safety abort: target ${databaseLabel} is missing test_guard.branch_marker. Refusing to write or migrate against an unmarked branch. Verify the Neon 'test' branch (br-floral-pond-avbnqimo) and run the explicit marker setup (npm run db:init-test-marker) if provisioning a brand-new test branch.`,
    );
  }
}
