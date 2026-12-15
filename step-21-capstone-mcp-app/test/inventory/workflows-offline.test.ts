import { describe, expect, it, vi } from "vitest";
import type { PgClientLike } from "../../src/db/client";
import { computeTransferExpectedArrival, localDateHourToUtcMs } from "../../src/inventory/calendar";
import {
  deriveWorkflowInstanceId, ensureWorkflowStarted,
  listWorkflowsFromDb,
  reconcileWorkflowAgainstDb,
} from "../../src/workflows/service";

import { StockroomLifecycleWorkflow } from "../../src/workflows/stockroom";

interface FakeWorkflowState {
  workflow_id: string;
  workflow_kind: "purchase_order_lifecycle" | "transfer_receipt_monitor" | "correction_escalation";
  entity_id: string;
  entity_number: string;
  warehouse_id: string;
  warehouse_code: string;
  cf_instance_id: string;
  status: string;
  next_deadline_at: string | null;
  reminder_flagged_at: string | null;
  reminder_reason: string | null;
  last_error: string | null;
}

function createFakeWorkflowTx(opts: {
  workflow: FakeWorkflowState;
  po?: { status: string; due_date: string };
  transfer?: { status: string; expected_arrival_at: string };
  correction?: { status: string };
}) {
  const wf = { ...opts.workflow };
  const po = opts.po ? { ...opts.po } : undefined;
  const transfer = opts.transfer ? { ...opts.transfer } : undefined;
  const correction = opts.correction ? { ...opts.correction } : undefined;

  const tx = {
    wf,
    setPoStatus(next: string) {
      if (po) po.status = next;
    },
    setTransferStatus(next: string) {
      if (transfer) transfer.status = next;
    },
    setCorrectionStatus(next: string) {
      if (correction) correction.status = next;
    },
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("FROM public.company_settings")) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes("FROM public.inventory_workflows") && s.includes("FOR UPDATE")) {
        return { rows: [wf], rowCount: 1 };
      }
      if (s.includes("FROM public.inventory_workflows") && s.includes("warehouse_id = ANY")) {
        if (s.includes("INNER JOIN public.warehouses")) {
          return {
            rows: [
              {
                ...wf,
                created_at: "2026-12-10T08:00:00.000Z",
                updated_at: "2026-12-10T08:00:00.000Z",
                completed_at: wf.status === "completed" ? "2026-12-12T10:00:00.000Z" : null,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [{ workflow_id: wf.workflow_id }], rowCount: 1 };
      }
      if (s.includes("FROM public.purchase_orders")) {
        return { rows: po ? [po] : [], rowCount: po ? 1 : 0 };
      }
      if (s.includes("FROM public.transfers")) {
        return { rows: transfer ? [transfer] : [], rowCount: transfer ? 1 : 0 };
      }
      if (s.includes("FROM public.stock_correction_requests")) {
        return { rows: correction ? [correction] : [], rowCount: correction ? 1 : 0 };
      }
      if (s.startsWith("UPDATE public.inventory_workflows")) {
        wf.status = String(params[2]);
        if (params[3]) wf.next_deadline_at = String(params[3]);
        if (params[4] === true && !wf.reminder_flagged_at) {
          wf.reminder_flagged_at = new Date().toISOString();
        } else if (params[5] === true) {
          wf.reminder_flagged_at = null;
        }
        wf.reminder_reason = (params[6] as string | null) ?? null;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return tx;
}

describe("Stockroom Inventory durable Workflow lifecycle & reminder reconciliation", () => {
  it("derives deterministic <=64 char instance IDs per company, kind, and entity", async () => {
    const id1 = await deriveWorkflowInstanceId("org_a", "purchase_order_lifecycle", "po_1");
    const id2 = await deriveWorkflowInstanceId("org_a", "purchase_order_lifecycle", "po_1");
    const idOtherOrg = await deriveWorkflowInstanceId("org_b", "purchase_order_lifecycle", "po_1");
    expect(id1).toBe(id2);
    expect(id1.length).toBeLessThanOrEqual(64);
    expect(id1).not.toBe(idOtherOrg);
  });

  it("handles PO approval arriving before wait, flags overdue deliveries, and ignores stale reminders after completion", async () => {
    const state = createFakeWorkflowTx({
      workflow: {
        workflow_id: "wfl_po_1",
        workflow_kind: "purchase_order_lifecycle",
        entity_id: "po_1",
        entity_number: "PO-1001",
        warehouse_id: "wh_1",
        warehouse_code: "WH-LHR-1",
        cf_instance_id: "wf-abc",
        status: "waiting_approval",
        next_deadline_at: "2026-12-21T00:00:00.000Z",
        reminder_flagged_at: null,
        reminder_reason: null,
        last_error: null,
      },
      // Approval arrived immediately before wait loop ran!
      po: { status: "approved", due_date: "2026-12-20" },
    });
    const tx = state as unknown as PgClientLike;

    // 1. Before wait -> immediately sees approved PO and transitions to waiting_delivery
    const beforeDue = localDateHourToUtcMs("2026-12-20", 15, "Asia/Karachi");
    const r1 = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_po_1",
      nowMs: beforeDue,
    });
    expect(r1.status).toBe("waiting_delivery");
    expect(r1.waitForEventType).toBe("po_receipt");

    // 2. Partial receipt still open past due date -> flags overdue partial reminder (no auto stock change)
    state.setPoStatus("partially_received");
    const afterDue = localDateHourToUtcMs("2026-12-21", 9, "Asia/Karachi");
    const r2 = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_po_1",
      nowMs: afterDue,
    });
    expect(r2.status).toBe("overdue");
    expect(r2.reminderReason).toContain("partially received");

    // 3. Final usable receipt arrives -> transitions to completed
    state.setPoStatus("received");
    const r3 = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_po_1",
      nowMs: afterDue + 3600_000,
    });
    expect(r3.status).toBe("completed");
    expect(r3.terminal).toBe(true);

    // 4. Stale/late wakeup after completion never reverts status
    const r4 = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_po_1",
      nowMs: afterDue + 86_400_000,
    });
    expect(r4.status).toBe("completed");
    expect(r4.terminal).toBe(true);
  });

  it("applies 6 PM Asia/Karachi next-working-day cutoff excluding Sundays & holidays and distinguishes missing, partial, and disputed transfer receipts", async () => {
    // Dispatch on Saturday 2026-12-19 11:00 Asia/Karachi; Monday 2026-12-21 is a holiday -> expects Tuesday 2026-12-22 18:00 Asia/Karachi
    const dispatchedMs = localDateHourToUtcMs("2026-12-19", 11, "Asia/Karachi");
    const cutoff = computeTransferExpectedArrival({
      dispatchedAtMs: dispatchedMs,
      timezone: "Asia/Karachi",
      workingDays: "mon-sat",
      cutoffHour: 18,
      holidayDates: ["2026-12-21"],
    });
    const expectedIso = new Date(cutoff.expectedArrivalAtUtcMs).toISOString();
    expect(expectedIso).toBe(
      new Date(localDateHourToUtcMs("2026-12-22", 18, "Asia/Karachi")).toISOString(),
    );

    const state = createFakeWorkflowTx({
      workflow: {
        workflow_id: "wfl_tr_1",
        workflow_kind: "transfer_receipt_monitor",
        entity_id: "tr_1",
        entity_number: "TR-1001",
        warehouse_id: "wh_1",
        warehouse_code: "WH-LHR-1",
        cf_instance_id: "wf-tr-1",
        status: "waiting_delivery",
        next_deadline_at: expectedIso,
        reminder_flagged_at: null,
        reminder_reason: null,
        last_error: null,
      },
      transfer: { status: "in_transit", expected_arrival_at: expectedIso },
    });
    const tx = state as unknown as PgClientLike;

    // Holiday evening 2026-12-21 19:00 is NOT overdue yet
    const holidayRes = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_tr_1",
      nowMs: localDateHourToUtcMs("2026-12-21", 19, "Asia/Karachi"),
    });
    expect(holidayRes.status).toBe("waiting_delivery");

    // Past Tuesday 18:00 cutoff -> missing receipt reminder
    const missingRes = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_tr_1",
      nowMs: localDateHourToUtcMs("2026-12-22", 19, "Asia/Karachi"),
    });
    expect(missingRes.status).toBe("overdue");
    expect(missingRes.reminderReason).toContain("Missing transfer receipt");

    // Partial receipt past cutoff -> partial receipt reminder
    state.setTransferStatus("partially_received");
    const partialRes = await reconcileWorkflowAgainstDb(tx, {
      orgId: "org_a",
      workflowId: "wfl_tr_1",
      nowMs: localDateHourToUtcMs("2026-12-22", 19, "Asia/Karachi"),
    });
    expect(partialRes.status).toBe("overdue");
    expect(partialRes.reminderReason).toContain("Partial transfer receipt");

    // Disputed / discrepancy receipt -> discrepancy status
    state.setTransferStatus("received_with_discrepancy");
    const before = await listWorkflowsFromDb(tx,{orgId:"org_a",accessibleWarehouseIds:["wh_1"]});
    expect(before[0]?.status).toBe("overdue");
    await reconcileWorkflowAgainstDb(tx,{orgId:"org_a",workflowId:"wfl_tr_1"});
    const dispList = await listWorkflowsFromDb(tx, {
      orgId: "org_a",
      accessibleWarehouseIds: ["wh_1"],
      nowMs: localDateHourToUtcMs("2026-12-22", 20, "Asia/Karachi"),
    });
    expect(dispList[0]?.status).toBe("discrepancy");
    expect(dispList[0]?.reminderReason).toContain("Disputed transfer receipt");
  });

  it("tracks stock correction approvals without inventing a separate approval path", async () => {
    const state = createFakeWorkflowTx({
      workflow: {
        workflow_id: "wfl_cor_1",
        workflow_kind: "correction_escalation",
        entity_id: "cor_1",
        entity_number: "cor_1",
        warehouse_id: "wh_1",
        warehouse_code: "WH-LHR-1",
        cf_instance_id: "wf-cor-1",
        status: "waiting_approval",
        next_deadline_at: "2026-12-27T00:00:00.000Z",
        reminder_flagged_at: null,
        reminder_reason: null,
        last_error: null,
      },
      correction: { status: "rejected" },
    });
    const res = await reconcileWorkflowAgainstDb(state as unknown as PgClientLike, {
      orgId: "org_a",
      workflowId: "wfl_cor_1",
    });
    expect(res.status).toBe("rejected");
    expect(res.terminal).toBe(true);
  });
});

const payload = {
  version: 1, orgId: "org_a", workflowId: "wfl_po_1", workflowKind: "purchase_order_lifecycle",
  entityId: "po_1", entityNumber: "PO-1001", warehouseId: "wh_1", starterUserId: "starter",
  starterMembershipId: "member", requestId: "req", deadlineIso: "2030-01-01T00:00:00Z",
} as const;

it("runs eight partial receipts through the entrypoint, flags the deadline and closes on receipt", async () => {
  const tx = createFakeWorkflowTx({
    workflow: {
      workflow_id: payload.workflowId, workflow_kind: payload.workflowKind,
      entity_id: payload.entityId, entity_number: payload.entityNumber, warehouse_id: payload.warehouseId,
      warehouse_code: "WH-LHR-1", cf_instance_id: "wf-abc", status: "waiting_delivery",
      next_deadline_at: payload.deadlineIso, reminder_flagged_at: null, reminder_reason: null, last_error: null,
    },
    po: { status: "approved", due_date: "2029-12-31" },
  });
  let waits = 0;
  const step = {
    do: (_name: string, _config: unknown, fn: () => Promise<unknown>) => fn(),
    waitForEvent: async (_name: string, options: {type: string; timeout: string}) => {
      if (++waits <= 8) {tx.setPoStatus("partially_received"); return {payload:{...payload,userId:payload.starterUserId}};}
      if (waits === 10) {
        expect(tx.wf.status).toBe("overdue");
        expect(tx.wf.reminder_reason).toContain("partially received");
        expect(options).toMatchObject({type: "po_receipt", timeout: "86400 seconds"});
        tx.setPoStatus("received"); return {payload:{...payload,userId:payload.starterUserId}};
      }
      clock.mockReturnValue(Date.parse("2030-01-02T12:00:00Z"));
      throw new Error("timed out");
    },
  };
  const run = () => StockroomLifecycleWorkflow.prototype.run.call(
    {
      env: { AUTH_DB: { prepare: () => ({ bind: () => ({
        first: async () => ({ orgId: "org_a", tier: "shared", dbBinding: "HYPERDRIVE" }),
      }) }) } },
      reconcile: () => reconcileWorkflowAgainstDb(tx as unknown as PgClientLike, {
        orgId: payload.orgId, workflowId: payload.workflowId,
      }),
    } as unknown as StockroomLifecycleWorkflow,
    { payload } as Parameters<StockroomLifecycleWorkflow["run"]>[0],
    step as unknown as Parameters<StockroomLifecycleWorkflow["run"]>[1],
  );
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2029-12-28T12:00:00Z"));
  try {
    // One invocation spans all receipts, the missed deadline and completion.
    expect((await run()).finalStatus).toBe("completed");
    tx.setPoStatus("approved");
    expect((await run()).finalStatus).toBe("completed");
    expect(waits).toBe(10);
  } finally { clock.mockRestore(); }
});

it("recovers an interrupted launch and recognizes a lost create reply by instance ID", async () => {
  const instance = { sendEvent: vi.fn(), status: async () => ({ status: "waiting" }) };
  const binding = {
    create: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(instance)
      .mockRejectedValueOnce(new Error("duplicate")),
    get: vi.fn().mockRejectedValueOnce(new Error("missing")).mockResolvedValueOnce(instance),
  };
  const retry = () => ensureWorkflowStarted(binding, "wf-abc", payload);
  await expect(retry()).rejects.toThrow("missing");
  await retry();
  await retry();
  expect(binding.get).toHaveBeenLastCalledWith("wf-abc");
});

it("flags an expired correction once instead of waiting on a past deadline", async () => {
  const state = createFakeWorkflowTx({
    workflow: {
      workflow_id: "cor", workflow_kind: "correction_escalation", entity_id: "cor",
      entity_number: "cor", warehouse_id: "wh", warehouse_code: "WH", cf_instance_id: "wf",
      status: "waiting_approval", next_deadline_at: "2026-01-01T00:00:00Z",
      reminder_flagged_at: null, reminder_reason: null, last_error: null,
    },
    correction: {status: "pending"},
  });
  const reconcile = () => reconcileWorkflowAgainstDb(state as unknown as PgClientLike, {
    orgId: "org", workflowId: "cor", nowMs: Date.parse("2026-01-02T00:00:00Z"),
  });
  expect(await reconcile()).toMatchObject({status:"overdue", waitForEventType:"correction_decision"});
  const time = state.wf.reminder_flagged_at;
  await reconcile();
  expect(state.wf.reminder_flagged_at).toBe(time);
});
