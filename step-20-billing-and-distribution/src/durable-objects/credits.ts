import { DurableObject } from "cloudflare:workers";
import { creditObjectName } from "../tenant/helpers";
import {
  effective,
  freeGrant,
  plans,
  nextMonth,
  paidUntil,
  phase,
  type Grant,
} from "../billing/pricing";

export function credits(
  env: Env,
  org: string,
): DurableObjectStub<CompanyCredits> {
  return env.COMPANY_CREDITS.getByName(creditObjectName(org));
}
type Entry = {
  receipt: string | null;
  id: string;
  fingerprint: string;
  amount: number;
  cycle: number;
  epoch: number;
  created: number;
  job: string | null;
  settled: number | null;
};
type Account = {
  grant: Grant;
  cycle: number;
  used: number;
  reserved: number;
  period: string;
  minute: number;
  calls: number;
  recoveryCalls?: number;
  sweepAt?: number;
  epoch?: number;
  revoked?: boolean;
  month?: number;
  units?: number;
};
export class CompanyCredits extends DurableObject<Env> {
  private get sql() {
    return this.ctx.storage.sql;
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS import_guard(digest text primary key,job text unique,expires integer)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS dispatch(job text primary key,org text,binding text,payload text,attempts integer default 0,acknowledged integer default 0,checked integer default 0)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS account (id integer primary key, body text)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS ledger (id text primary key, fingerprint text, amount integer, cycle integer, epoch integer, created integer, job text unique, settled integer)",
    );
    if (
      !this.sql
        .exec("PRAGMA table_info(ledger)")
        .toArray()
        .some((c) => c.name === "receipt")
    )
      this.sql.exec("ALTER TABLE ledger ADD COLUMN receipt TEXT");
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS unsettled ON ledger(settled,created)",
    );
  }
  private advanceEpoch(a: Account, now: number) {
    const state = phase(a.grant, now);
    const revoked = state === "cancelled" || state === "revoked";
    a.epoch ??= a.grant.generation;
    if (revoked && !a.revoked) a.epoch++;
    a.revoked = revoked;
  }
  private account(now: number): Account {
    const row = this.sql
      .exec<{ body: string }>("SELECT body FROM account")
      .toArray()[0];
    const a: Account = row
      ? JSON.parse(row.body)
      : {
          grant: freeGrant(),
          cycle: 0,
          used: 0,
          reserved: 0,
          period: "",
          minute: 0,
          calls: 0,
        };
    this.advanceEpoch(a, now);
    const e = effective(a.grant, now);
    if (e.period !== a.period) {
      // Carry spend across a mid-month fallback. A new Free calendar month expires it.
      if (
        !a.period ||
        a.grant.plan === "Free" ||
        a.period !== String(a.grant.renewal) ||
        now >= nextMonth(paidUntil(a.grant))
      ) {
        a.cycle++;
        a.used = a.reserved = 0;
      }
      a.period = e.period;
    }
    return a;
  }
  private save(a: Account) {
    this.sql.exec(
      "INSERT OR REPLACE INTO account VALUES(1,?)",
      JSON.stringify(a),
    );
  }
  private view(a: Account, now: number) {
    const { plan, reset } = effective(a.grant, now);
    const allowance = plans[plan].credits;
    return {
      plan,
      reset,
      epoch: a.epoch!,
      phase: phase(a.grant, now),
      scheduled: a.grant.scheduled,
      paidPlan: a.grant.plan,
      allowance,
      used: a.used,
      reserved: a.reserved,
      remaining: Math.max(0, allowance - a.used - a.reserved),
      revision: a.grant.revision,
      cycle: a.cycle,
      ending: plan !== "Free" && a.grant.cancel,
      grace: plan !== "Free" && now >= a.grant.end,
    };
  }
  async sync(grant: Grant) {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now(),
        a = this.account(now);
      if (grant.revision <= a.grant.revision) return;
      // A cycle boundary isolates old holds without revoking their jobs.
      // A legacy paid projection without the marker must keep its spend.
      const firstPurchase =
        a.grant.plan === "Free" &&
        !a.grant.firstPaidInvoice &&
        !!grant.firstPaidInvoice;
      const renewal = grant.renewal > a.grant.renewal;
      if (grant.plan !== "Free" && (firstPurchase || renewal)) {
        a.cycle++;
        a.used = a.reserved = 0;
      }
      if (grant.generation > a.grant.generation && !a.revoked)
        a.epoch = a.epoch! + 1;
      a.grant = grant;
      this.advanceEpoch(a, now);
      a.period = effective(grant, now).period;
      this.save(a);
    });
  }
  // Stage dispatch before committing the business job. If execution stops,
  // the alarm checks the committed receipt before resending the same identity.
  async guardedImport(digest: string) {
    return this.sql
      .exec<{ job: string }>(
        "SELECT job FROM import_guard WHERE digest=? AND expires>?",
        digest,
        Date.now(),
      )
      .toArray()[0]?.job;
  }
  async stage(
    job: string,
    org: string,
    binding: string,
    payload: string,
    digest?: string,
  ) {
    if (
      !(await this.authorized(job)) ||
      this.ctx.id.toString() !== credits(this.env, org).id.toString()
    )
      throw Error("Invalid dispatch");
    if (digest) {
      this.sql.exec("DELETE FROM import_guard WHERE expires<=?", Date.now());
      this.sql.exec(
        "INSERT INTO import_guard VALUES(?,?,?)",
        digest,
        job,
        Date.now() + 90 * 86400000,
      );
    }
    this.sql.exec(
      "INSERT INTO dispatch(job,org,binding,payload,checked) VALUES(?,?,?,?,?)",
      job,
      org,
      binding,
      payload,
      Date.now(),
    );
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 150000);
  }
  async dispatched(job: string) {
    // A normal, acknowledged submission may be repeated intentionally.
    // Interrupted submissions retain their content guard across recovery.
    this.sql.exec(
      "DELETE FROM import_guard WHERE job=? AND EXISTS(SELECT 1 FROM dispatch WHERE job=? AND attempts=0)",
      job,
      job,
    );
    this.sql.exec("UPDATE dispatch SET acknowledged=1 WHERE job=?", job);
  }
  async dispatchRecord(job: string) {
    return this.sql
      .exec<{
        org: string;
        binding: string;
        payload: string;
        attempts: number;
        acknowledged: number;
      }>("SELECT * FROM dispatch WHERE job=?", job)
      .toArray()[0];
  }
  async countRecovery(job: string) {
    this.sql.exec("UPDATE dispatch SET attempts=attempts+1 WHERE job=?", job);
  }
  async alarm() {
    const jobs = this.sql
      .exec<{ job: string; org: string; binding: string; checked: number }>(
        "SELECT job,org,binding,checked FROM dispatch ORDER BY checked LIMIT 10",
      )
      .toArray();
    if (!jobs.length) return;
    await this.ctx.storage.setAlarm(Date.now() + 300000);
    const { resolveTenantRoutingForOrg } = await import("../tenant/context");
    const { reconcile } = await import("../billing/recovery");
    for (const row of jobs) {
      if (Date.now() - row.checked < 120000) continue;
      this.sql.exec(
        "UPDATE dispatch SET checked=? WHERE job=?",
        Date.now(),
        row.job,
      );
      const target = await resolveTenantRoutingForOrg(
        this.env.AUTH_DB,
        row.org,
      );
      if (target?.dbBinding === row.binding)
        await reconcile(this.env, target, row.job, undefined, true);
    }
  }
  async claimSweep() {
    const now = Date.now(),
      a = this.account(now);
    if (
      now < (a.sweepAt ?? 0) ||
      !this.sql
        .exec(
          "SELECT 1 FROM ledger WHERE settled IS NULL AND created<? LIMIT 1",
          now - 120000,
        )
        .toArray().length
    )
      return false;
    a.sweepAt = now + 120000;
    this.save(a);
    return true;
  }
  async snapshot() {
    const now = Date.now(),
      a = this.account(now);
    this.save(a);
    return this.view(a, now);
  }
  async throttle(recovery: boolean, weight = 1) {
    const minute = Math.floor(Date.now() / 60000),
      a = this.account(Date.now());
    if (a.minute !== minute) {
      a.minute = minute;
      a.calls = 0;
      a.recoveryCalls = 0;
    }
    if (a.month !== nextMonth(Date.now())) {
      a.month = nextMonth(Date.now());
      a.units = 0;
    }
    if (!recovery) a.units = (a.units ?? 0) + weight;
    if (!recovery && a.units! % 1000 < weight)
      console.info("billing.operational_usage", {
        company: this.ctx.id.toString(),
        units: a.units,
        used: a.used,
        reserved: a.reserved,
      });
    if (!recovery && a.calls === 0) {
      this.sql.exec("DELETE FROM import_guard WHERE expires<=?", Date.now());
      this.sql.exec(
        "DELETE FROM ledger WHERE settled IS NOT NULL AND ((id LIKE 'rpc-%' AND created<?) OR created<?)",
        Date.now() - 60000,
        Date.now() - 90 * 86400000,
      );
    }
    const ok = recovery
      ? (a.recoveryCalls = (a.recoveryCalls ?? 0) + 1) <= 60
      : ++a.calls <= 300 &&
        a.units! <=
          Math.max(
            60000,
            plans[effective(a.grant, Date.now()).plan].credits * 100,
          );
    this.save(a);
    return ok;
  }
  async reserve(
    id: string,
    fingerprint: string,
    amount: number,
    revision: number,
    cycle: number,
    job: string | null,
    receipt = id,
    quotedRemaining?: number,
  ) {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now(),
        a = this.account(now),
        v = this.view(a, now);
      if (
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        revision !== v.revision ||
        cycle !== v.cycle
      )
        return "stale";
      const old = this.sql
        .exec<Entry>("SELECT * FROM ledger WHERE id=?", id)
        .toArray()[0];
      if (
        old &&
        id.startsWith("rpc-") &&
        old.settled !== null &&
        now - old.created > 60000
      ) {
        // JSON-RPC IDs may be reused in a later conversation. Explicit retry keys persist.
        this.sql.exec("DELETE FROM ledger WHERE id=?", id);
      } else if (old)
        return old.fingerprint !== fingerprint
          ? "conflict"
          : old.settled === null
            ? "pending"
            : "duplicate";
      if (amount > v.remaining) return "limit";
      if (quotedRemaining !== undefined && quotedRemaining !== v.remaining)
        return "stale";
      this.sql.exec(
        "INSERT INTO ledger VALUES(?,?,?,?,?,?,?,NULL,?)",
        id,
        fingerprint,
        amount,
        a.cycle,
        v.epoch,
        now,
        job,
        receipt,
      );
      a.reserved += amount;
      this.save(a);
      return "ok";
    });
  }
  async settle(id: string, actual: number, receipt = id) {
    this.ctx.storage.transactionSync(() => {
      const row = this.sql
        .exec<Entry>("SELECT * FROM ledger WHERE id=?", id)
        .toArray()[0];
      if (!row || row.settled !== null || (row.receipt ?? row.id) !== receipt)
        return;
      if (!Number.isSafeInteger(actual) || actual < 0 || actual > row.amount)
        throw Error("Invalid settlement");
      const a = this.account(Date.now());
      if (a.cycle === row.cycle) {
        a.used += actual;
        a.reserved -= row.amount;
      }
      if (row.job && !actual)
        this.sql.exec("DELETE FROM import_guard WHERE job=?", row.job);
      if (row.job) this.sql.exec("DELETE FROM dispatch WHERE job=?", row.job);
      if (actual === 0) this.sql.exec("DELETE FROM ledger WHERE id=?", id);
      else this.sql.exec("UPDATE ledger SET settled=? WHERE id=?", actual, id);
      this.save(a);
    });
  }
  async authorized(job: string) {
    const row = this.sql
      .exec<Entry>("SELECT * FROM ledger WHERE job=?", job)
      .toArray()[0];
    const now = Date.now(),
      a = this.account(now);
    this.save(a);
    return !!row && row.settled === null && row.epoch === a.epoch;
  }
  async outstanding(job?: string, id?: string) {
    if (id)
      return this.sql
        .exec<Entry>("SELECT * FROM ledger WHERE settled IS NULL AND id=?", id)
        .toArray();
    if (!job) {
      // Rotate the sweep so a long-running batch cannot starve later holds.
      const rows = this.sql
        .exec<Entry>(
          "SELECT * FROM ledger WHERE settled IS NULL AND created<? ORDER BY created LIMIT 50",
          Date.now() - 120000,
        )
        .toArray();
      for (const row of rows)
        this.sql.exec(
          "UPDATE ledger SET created=? WHERE id=?",
          Date.now(),
          row.id,
        );
      return rows;
    }
    return this.sql
      .exec<Entry>("SELECT * FROM ledger WHERE settled IS NULL AND job=?", job)
      .toArray();
  }
}
