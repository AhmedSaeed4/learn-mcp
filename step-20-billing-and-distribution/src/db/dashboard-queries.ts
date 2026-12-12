import type { PgClientLike } from "./client";

export async function listCategoryMarginTargets(tx: PgClientLike, orgId: string) {
  const { rows } = await tx.query<{ category: string; percent: number }>(
    `SELECT LEFT(name, 256) AS category, target_margin_pct::DOUBLE PRECISION AS percent
       FROM public.categories
      WHERE org_id = $1
      ORDER BY category_id LIMIT 10`,
    [orgId],
  );
  return rows;
}
