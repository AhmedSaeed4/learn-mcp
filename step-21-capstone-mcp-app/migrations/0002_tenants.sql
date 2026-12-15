-- Step 21: Shared-only tenant routing table in D1 (auth/routing metadata only; no business data).
-- No dedicated enterprise database tier is used in Stockroom Inventory.

CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" text NOT NULL DEFAULT 'shared' CHECK ("tier" = 'shared'),
  "db_binding" text NOT NULL DEFAULT 'HYPERDRIVE' CHECK ("db_binding" = 'HYPERDRIVE'),
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL
);

INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at")
SELECT
  o."id",
  'shared',
  'HYPERDRIVE',
  COALESCE(o."createdAt", strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM "organization" o
WHERE NOT EXISTS (
  SELECT 1 FROM "tenants" t WHERE t."org_id" = o."id"
);
