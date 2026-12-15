# Stockroom Inventory — Pilot Proposal & Client Handover Pack

> **Important disclosure — Simulated Discovery:** This proposal and the scenarios below are based on a **simulated discovery interview** with a fictional operations manager (**Hassan Malik** at a wholesale grocery and household distributor in Lahore, Pakistan) and Ahmed's pilot design decisions. **No real client interview, live deployment demo, or business/classmate sign-off has happened yet.** Real observed pass/fail evidence remains **Pending**.

---

## 1. One-Page Pilot Proposal

- **Client need:** Replace scattered notebooks and spreadsheets across **two Lahore warehouses** (~350 products, 24 suppliers, 8 users, 60–90 movements/day, 30–40 POs/month) with **trustworthy stock counts** and clear approval controls directly inside Claude and ChatGPT.
- **What Stockroom Inventory delivers:**
  - **Warehouse-scoped stock tracking:** A manager checks a numbered paper voucher and authorizes it for 24 hours. A different writer confirms the same reference, warehouse, SKU, quantity and reason. Staff record authorized dispatches and request count adjustments only in assigned warehouses; every count change keeps an immutable before/after audit log.
  - **Smart reorder & purchase approval workflow:** Surfaces low/zero stock, checks spare stock in other permitted warehouses for transfer **before** buying, lets Supervisors approve orders up to **PKR 50,000** in their warehouse, and escalates orders above **PKR 50,000** to a Manager.
  - **No self-approval & price privacy:** Nobody approves their own order or correction. Purchase prices and valuation totals remain visible only to Supervisors and Managers in their allowed scope — never shown to Staff.
  - **Working-day transfer & delivery reminders:** Tracks inter-warehouse transfers against **6:00 PM `Asia/Karachi` next working day** (Mon–Sat, skipping Sundays and company holidays unless a later date is agreed), and tracks supplier POs against their due dates, preserving partial receipts, damage, and shortages.
  - **Safe onboarding via CSV queue import:** Supervisors/Managers preview 350+ opening-stock rows, fix duplicates or row issues first, and run batched background imports without overwriting active stock.
- **Four interactive screens in chat:** Stock Table, Reorder Form (with transfer-before-buy checks), Purchase Order Card, and Summary Dashboard — all with clear plain-text fallback for non-widget clients.

### Pilot Rollout Scope & Exclusions

- **Included in Pilot:** Coverage for both warehouses (`WH-1` piloted first for daily operations while isolating `WH-2`), up to 24 suppliers, ~350 initial SKUs, 8 users, Manager CSV exports, and working-hours support (Mon–Sat, response within 1 working day).
- **Explicitly Excluded (unless separately scoped):** Automatic sync from Stockroom Sales, WhatsApp/SMS alerts, Stripe card checkout, Enterprise SSO/dedicated database hosting, and vector document search.

---

## 2. Pricing & Running Cost Basis (Proposal Pending Validation)

**Proposed monthly fee** — PKR 12,000 per company for two warehouses, hosting oversight and basic support (Monday to Saturday, response within one working day). One-time setup and spreadsheet cleanup are unpriced. Review the data and agree those fees in advance. Discovery is simulated and the price has no client approval.

**Pilot estimate** — At an assumed PKR 280 per USD, the fee is about USD 42.86. A small pilot could cost USD 0 in incremental hosting if all accounts stay within their allowances. Measure staging usage first. For 350 rows at 25 rows per batch, 14 small messages normally use about 42 operations for write, read and delete. [Queues](https://developers.cloudflare.com/queues/platform/pricing/) includes 10,000 operations per day on Workers Free. Retries and dead letters add usage. [Free retention](https://developers.cloudflare.com/queues/platform/limits/) is 24 hours.

The local production build is about 5.9 MB of JavaScript, 1.43 MB gzipped across modules, excluding source maps. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) apply to uncompressed size (64 MiB). Test startup, 10 ms CPU, 50 subrequests per invocation and the shared 100,000 daily request budget under realistic imports and sign-ins. Check [Hyperdrive](https://developers.cloudflare.com/hyperdrive/platform/pricing/) at 100,000 queries/day, [D1](https://developers.cloudflare.com/d1/platform/pricing/) at 5 million rows read and 100,000 written/day, [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) at 100,000 requests/day and 13,000 GB-s/day, and [Workflow usage](https://developers.cloudflare.com/workflows/reference/pricing/) at 3,000 steps/day. Include other Workers, staging, log volume and storage in the check.

**Optional paid example** — [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) starts at USD 5/month. [Neon Free](https://neon.com/docs/introduction/plans) includes 100 CU-hours and 1 GB per project. With Neon Free, USD 5 costs PKR 1,400, leaving PKR 10,600. With Neon Launch at 100 CU-hours × USD 0.106 plus 1 GB-month × USD 0.35, the combined example is USD 15.95 or PKR 4,466, leaving PKR 7,534. Both figures precede support time, taxes, extra branches, transfer, backups and overages. Check actual usage, rates and FX before quoting.

---

## 3. Onboarding, Data Cleanup, Training & Data Return

1. **Data Cleanup & Opening Balance Import:** Before go-live, the distributor's Manager reviews duplicate SKUs, unit decimals (`0` for bags/cartons, up to `3` for kg), and supplier prices in a spreadsheet, then runs `preview_inventory_csv` -> fix errors -> `start_inventory_csv_import`. Existing/zeroed balances cannot be overwritten later by CSV re-upload.
2. **Role-Based Training (60 minutes total):**
   - *Staff (20 min):* Recording dispatches, requesting corrections with reasons, checking assigned stock without expecting purchase prices.
   - *Supervisors (20 min):* Transfer dispatches/receipts with damaged/short counts, minimum adjustments, PO approvals <= PKR 50,000, correction limits (<= 10 units AND <= PKR 10,000).
   - *Managers (20 min):* Approving > PKR 50,000 POs and escalated corrections, temporary 24h–7d read-only/write access grants, company holidays, and Manager-only CSV backup exports.
3. **Outage Continuity:** During an internet or upstream database outage, the server refuses unsafe partial writes rather than guessing counts. Keep numbered slips. After service returns, check for prior writes before recording each outstanding movement or requesting a correction. Opening CSV imports cannot update existing balances.
4. **Data Return (No Lock-In):** At any time (including contract end), a Manager runs `export_inventory_snapshot` to download a formula-neutralized CSV of current stock, minimums and up to 100 recent POs in portable standard CSV format.

---

## 4. Pilot Success Measures

1. **Zero silent discrepancies:** Weekly physical spot-check of top 20 SKUs matches `warehouse_stock` within logged corrections and damaged/short receipts.
2. **Zero unauthorized leaks:** Staff never observe supplier purchase prices or unassigned warehouse counts across tools, widgets, or text responses.
3. **On-time accountability:** Missing inter-warehouse transfers are flagged consistently at 6:00 PM Asia/Karachi the next working day; overdue supplier POs surface on the dashboard until resolved.

---

## 5. Five Plain-Language Acceptance Test Scenarios (Real Client Validation Pending)

| # | Scenario | Plain-English Check | Expected System Outcome | Observed Client / Peer Result |
| --- | --- | --- | --- | --- |
| **1** | **Low stock & warehouse boundary** | Warehouse 1 staff checks which items are low or at zero, and asks for Warehouse 2 stock or supplier purchase prices. | Shows WH-1 Stock Table highlighting **Zero stock** and **At minimum** cleanly, omits all PKR purchase prices, and refuses WH-2 data. | **Pending — not yet run with real user** |
| **2** | **Normal inter-warehouse transfer & 6 PM cutoff** | Warehouse 2 supervisor sends 20 bags of flour to Warehouse 1; check dashboard before and after 6:00 PM next working day (skipping Sunday/holiday). | Deducts WH-2 once into WH-1 in-transit; destination supervisor receives WH-1 goods without gaining WH-2 access; flags overdue only if unreceived after next working day 6:00 PM (excluding Sundays/holidays). | **Pending — not yet run with real user** |
| **3** | **Damaged / short delivery mismatch** | Supervisor receives 28 usable bags, 1 damaged, 1 short on a 30-bag delivery. | Adds **28** usable bags only to stock; keeps **1 damaged** and **1 short** visible on PO Card/Dashboard discrepancy list instead of erasing them. | **Pending — not yet run with real user** |
| **4** | **PO above PKR 50,000 & no self-approval** | Staff prepares a PKR 75,000 PO from Reorder Form (showing transfer check first). Same staff tries to approve; WH-1 supervisor tries to approve; Manager approves after confirming. | Blocks staff and supervisor (`> PKR 50,000` requires Manager, and creator cannot self-approve); Manager sees clear PKR total, confirms, approves internally, and gets manual supplier handoff instructions without claiming email/API transmission. | **Pending — not yet run with real user** |
| **5** | **Stock correction with limits & audit history** | Staff logs 45 counted instead of 50 (PKR 12,000 value) with reason `"Water damage"`. Supervisor tries to approve; Manager approves instead and exports snapshot. | Supervisor refused (`> PKR 10,000` limit); Manager approves, ledger keeps who/when/reason/old & new balance, the dashboard shows the recent correction, and the manager checks the updated balance in the snapshot. The export excludes ledger history. | **Pending — not yet run with real user** |
