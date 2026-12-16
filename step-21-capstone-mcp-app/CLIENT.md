# Stockroom Inventory | Pilot proposal for a Lahore distributor

**Discovery basis.** Hassan Malik is a fictional operations manager in a simulated interview. The figures below are estimates from that exercise and proposed service terms. The staging demonstration used synthetic stock. No business or classmate has approved the price or completed the five acceptance tasks.

## 1. The problem and the proposed trial

Two Lahore warehouses update separate spreadsheets, often at the end of the day. Staff coordinate transfers on WhatsApp. In one example, a sheet showed about 40 bags of flour after most had left for the other depot. Two customer orders waited while staff checked the shelves.

The simulated team described 60–90 daily movements, 30–40 purchase orders a month and 1–2 hours a day spent updating sheets or tracing errors. About eight people need access, with two to four working at once. The first priority is knowing what each warehouse can dispatch today.

**Start with one warehouse.** The proposed 30-day trial covers up to **3 named users** and 50 products. Together we review duplicates and old product names, match opening quantities to a physical count and train the team using a short guide. Each morning the supervisor checks shortages, late orders and disputed receipts. At the end of the trial, the manager compares the records with a fresh count and decides whether to expand.

**Rollout.** The proposed full scope covers two warehouses, up to **10 named users** across both warehouses, approximately 350 products and 24 suppliers. The discovery exercise requested a working version within six to eight weeks of agreeing scope. Confirm that schedule after reviewing the spreadsheets. Selling prices stay in the sales system. Supplier orders are sent manually. Automatic sales sync, WhatsApp alerts, recurring price imports and custom integrations are outside this offer.

## 2. Founding client pricing

| Stage | Amount in PKR | What the company receives |
| --- | ---: | --- |
| Demonstration | Free | A walkthrough with sample stock and purchase orders |
| 30-day pilot | 40,000 | Up to 3 users at one warehouse, guided onboarding, sample data cleanup, training and support |
| One-time implementation | 130,000 total | Up to 10 users across two warehouses, opening data import, permissions, training and handover |
| Monthly service after rollout | 35,000 per company | Hosting oversight, maintenance and basic support for both warehouses |

**Who counts as a user?** Each person with an individual login counts once, including owners, managers and staff. The 10 rollout places include anyone continuing from the pilot. These limits apply to the company regardless of how many people sign in at the same time.

**The full pilot fee counts toward implementation.** A company that continues pays PKR 90,000 more at rollout. A company that stops after the pilot pays only PKR 40,000. Implementation plus 12 months of service totals **PKR 550,000**. There is no additional monthly charge during the pilot. Billing is handled outside the app.

These introductory terms are proposed for the first two or three clients. Review the implementation fee after those deployments. Confirm cleanup scope and support hours in writing before starting. The proposed support window is Monday through Saturday with a reply within one working day.

The simulated buyer suggested PKR 10,000–15,000 a month. The proposed managed service exceeds that budget. Before expanding, compare hours saved, urgent delivery costs and delayed orders against the monthly fee. The trial should establish whether the service is worth that price.

**Illustrative monthly hosting budget.** Allow USD 5 for the [Cloudflare Workers paid account minimum](https://developers.cloudflare.com/workers/platform/pricing/) and USD 10.95 for [Neon Launch](https://neon.com/pricing) at 100 compute-unit hours × USD 0.106 plus 1 GB-month × USD 0.35. That totals **USD 15.95**, or **PKR 4,466** at an assumed PKR 280 per dollar. This example allocates the full account minimum to one company. It leaves PKR 30,534 of the monthly fee for support, maintenance, email, backups, taxes, usage above included allowances and margin. Actual costs depend on usage and exchange rates. Check both before quoting.

## 3. Onboarding, Data Cleanup, Training & Data Return

1. **Data Cleanup & Opening Balance Import:** Before go-live, the distributor's Manager reviews duplicate SKUs, unit decimals (`0` for bags/cartons, up to `3` for kg), and supplier prices in a spreadsheet, then runs `preview_inventory_csv` -> fix errors -> `start_inventory_csv_import`. Existing/zeroed balances cannot be overwritten later by CSV re-upload.
2. **Role-Based Training (60 minutes total):**
   - *Staff (20 min):* Recording dispatches, requesting corrections with reasons, checking assigned stock without expecting purchase prices.
   - *Supervisors (20 min):* Transfer dispatches/receipts with damaged/short counts, minimum adjustments, PO approvals <= PKR 50,000, correction limits (<= 10 units AND <= PKR 10,000).
   - *Managers (20 min):* Approving > PKR 50,000 POs and escalated corrections, temporary 24h–7d read-only/write access grants, company holidays, and Manager-only CSV backup exports.
3. **Outage Continuity:** During an internet or upstream database outage, the server refuses unsafe partial writes rather than guessing counts. Keep numbered slips. After service returns, check for prior writes before recording each outstanding movement or requesting a correction. Opening CSV imports cannot update existing balances.
4. **Data Return:** At any time (including contract end), a Manager runs `export_inventory_snapshot` to download a formula-neutralized CSV of current stock, minimums and up to 100 recent POs in portable CSV format. The snapshot excludes the full movement ledger.

---

## 4. How to judge the pilot

Record a baseline before the import. Each week, count the same 20 high-volume products and compare the physical quantities with the recorded balances. Investigate every mismatch. A transfer should leave the source once, stay in transit and enter usable stock only on receipt. Flag unresolved transfers at 6 pm Karachi time on the next working day unless a later arrival was agreed. Exclude Sundays and configured holidays.

At day 30, review count accuracy, time spent on corrections, stockouts and delayed orders. If rollout proceeds, the three-month targets are at least 95% count agreement, 45–60 minutes of daily record work and roughly 20% fewer popular-item shortages and delays caused by stock uncertainty. These are targets, with no measured business outcomes yet.

### Staging demonstration and feedback

The operator found that an earlier dashboard showed records that the assistant could only summarize as counts. The revised response includes transfer quantities and correction details. The manager also confirmed that a shipment of ten sugar bags with two missing left eight available at Lahore North. Both shortages and damage remain visible for review. See the [staging evidence](NOTES.md#staging-evidence).

These checks used synthetic accounts. During a client or peer demonstration, record what the participant tried unaided, where they needed help and what changed afterward. Keep those observations separate from the operator checks.

## 5. Five Plain-Language Acceptance Test Scenarios (Real Client Validation Pending)

| # | Scenario | Plain-English Check | Expected System Outcome | Observed Client / Peer Result |
| --- | --- | --- | --- | --- |
| **1** | **Low stock & warehouse boundary** | Warehouse 1 staff checks which items are low or at zero, and asks for Warehouse 2 stock or supplier purchase prices. | Shows WH-1 Stock Table highlighting **Zero stock** and **At minimum** cleanly, omits all PKR purchase prices, and refuses WH-2 data. | **Pending — not yet run with real user** |
| **2** | **Normal inter-warehouse transfer & 6 PM cutoff** | Warehouse 2 supervisor sends 20 bags of flour to Warehouse 1; check dashboard before and after 6:00 PM next working day (skipping Sunday/holiday). | Deducts WH-2 once into WH-1 in-transit; destination supervisor receives WH-1 goods without gaining WH-2 access; flags overdue only if unreceived after next working day 6:00 PM (excluding Sundays/holidays). | **Pending — not yet run with real user** |
| **3** | **Damaged / short delivery mismatch** | Supervisor receives 28 usable bags, 1 damaged, 1 short on a 30-bag delivery. | Adds **28** usable bags only to stock; keeps **1 damaged** and **1 short** visible on PO Card/Dashboard discrepancy list instead of erasing them. | **Pending — not yet run with real user** |
| **4** | **PO above PKR 50,000 & no self-approval** | Staff prepares a PKR 75,000 PO from Reorder Form (showing transfer check first). Same staff tries to approve; WH-1 supervisor tries to approve; Manager approves after confirming. | Blocks staff and supervisor (`> PKR 50,000` requires Manager, and creator cannot self-approve); Manager sees clear PKR total, confirms, approves internally, and gets manual supplier handoff instructions without claiming email/API transmission. | **Pending — not yet run with real user** |
| **5** | **Stock correction with limits & audit history** | Staff logs 45 counted instead of 50 (five units at PKR 2,400 each) with reason `"Water damage"`. Supervisor tries to approve; Manager approves instead and exports snapshot. | Supervisor refused (`> PKR 10,000` limit); Manager approves, ledger keeps who/when/reason/old & new balance, the dashboard shows the recent correction, and the manager checks the updated balance in the snapshot. The export excludes ledger history. | **Pending — not yet run with real user** |
