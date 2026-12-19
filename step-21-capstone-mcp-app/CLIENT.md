# Stockroom Inventory | International pilot and implementation proposal

**Lahore case study.** Hassan Malik is a fictional operations manager in a simulated interview. The figures below are estimates from that exercise and proposed service terms. The staging demonstration used synthetic stock. No business or classmate has approved the price or completed the five acceptance tasks.

## 1. The problem and the proposed trial

Two Lahore warehouses update separate spreadsheets, often at the end of the day. Staff coordinate transfers on WhatsApp. In one example, a sheet showed about 40 bags of flour after most had left for the other depot. Two customer orders waited while staff checked the shelves.

The simulated team described 60–90 daily movements, 30–40 purchase orders a month and 1–2 hours a day spent updating sheets or tracing errors. About eight people need access, with two to four working at once. The first priority is knowing what each warehouse can dispatch today.

**Start with one warehouse.** The proposed 30-day trial covers up to **3 named users** and 50 products. Together we review duplicates and old product names, match opening quantities to a physical count and train the team using a short guide. Each morning the supervisor checks shortages, late orders and disputed receipts. At the end of the trial, the manager compares the records with a fresh count and decides whether to expand.

**Rollout.** The proposed full scope covers two warehouses, up to **10 named users** across both warehouses, approximately 350 products and 24 suppliers. The discovery exercise requested a working version within six to eight weeks of agreeing scope. Confirm that schedule after reviewing the spreadsheets. Selling prices stay in the sales system. Supplier orders are sent manually. Automatic sales sync, WhatsApp alerts, recurring price imports and custom integrations are outside this offer.

## 2. International service pricing (USD)

The first three companies can choose the founding-client offer. Both prices cover the same work.

| Stage | Founding client | Standard | What your team receives |
| --- | ---: | ---: | --- |
| Demonstration | Free | Free | Walk through a stock shortage, a transfer and a purchase order using sample data. |
| 30-day pilot | **$500** | $750 | One warehouse, up to 3 named users and 50 products. We clean up the sample spreadsheet, check opening counts, train the team and review results on day 30. |
| Full implementation | **$2,000 total** | $3,000 total | Two warehouses, up to 10 named users in total, approximately 350 products and 24 suppliers. We import opening balances, set permissions, train the team and hand over the operating guide. |
| Managed service per company | **$199/month** | $299/month | Hosting oversight, maintenance and basic support for both warehouses after rollout. |

**What you pay.** If you stop after the pilot, you pay only the pilot fee. If you continue, we credit the full pilot fee toward implementation. That leaves **$1,500** due at rollout for founding clients or **$2,250** at standard rates. Monthly billing begins after rollout. We invoice separately from the app.

**Implementation plus 12 months of service** costs **$4,388** for founding clients or **$6,588** at standard rates. Founding clients save **$2,200** over that period. We agree on renewal terms in writing before the pilot starts.

**Who counts as a user?** Each employee or owner with an individual login counts once. The 10 rollout places include the pilot team, even if they sign in at different times.

**Scope and support.** We agree on spreadsheet cleanup, support hours and the time zone in writing before work begins. The proposed support window is Monday through Saturday, with a reply within one working day.

**Currency and fit.** We quote service fees in US dollars. The current inventory screens, supplier prices and approval limits use Pakistani rupees (PKR). If your team needs another operating currency or different approval rules, we review that scope before the pilot and quote any changes separately.

**How to decide on rollout.** Compare the value of staff time saved, avoided rush deliveries and fewer delayed orders with the monthly fee. The simulated Lahore buyer budgeted PKR 10,000–15,000 a month, below this offer. The international rates still need validation with paying customers.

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
