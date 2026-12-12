import { AsyncLocalStorage } from "node:async_hooks";
import type { PgClientLike } from "../db/client";

interface Operation {
  receiptOnly?: boolean;
  id: string;
  amount: number;
  job: string | null;
  cycle: number;
  revision: number;
  quote: string;
  writing: boolean;
}
export const operation = new AsyncLocalStorage<Operation>();
export function jobId() {
  const job = operation.getStore()?.job;
  if (!job) throw Error("Missing job reservation");
  return job;
}
// Always insert the receipt in the business transaction. Rollback removes both.
export async function recordOperation(tx: PgClientLike, org: string) {
  const op = operation.getStore();
  if (!op) return;
  if (op.receiptOnly) throw Error("Receipt recovery is read only");
  op.writing = true;
  await tx.query(
    "INSERT INTO public.billing_operations(org_id,operation,job,cost) VALUES($1,$2,$3,$4)",
    [org, op.id, op.job, op.amount],
  );
}
