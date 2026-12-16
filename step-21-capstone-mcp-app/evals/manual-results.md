# Step 21 Cross-Client Manual Evaluation Results

## Combined staging walkthrough · 16 December 2026

A manager asked for a read-only inventory review, the low-stock table, a Lahore North reorder plan and two purchase orders. See the [six screenshots](../NOTES.md#staging-evidence) from build `1cc7efc`.

| Expected | Claude | ChatGPT |
| --- | --- | --- |
| Dashboard matches the warehouse counts | PKR 743,612 and 32 of 39 healthy | Same valuation and health |
| Low-stock filter includes items exactly at minimum | Seven rows including ghee at 10 of 10 | Same seven rows and ghee threshold |
| Recommend transfers before buying | Three chickpea packs and two sugar bags | Same suggestions |
| Show separate pending and partial purchase orders | Both cards visible without dimming | Pending card visible. Partial receipt mentioned in text. Second card not independently confirmed. |

Both forms showed an agreement warning with no supplier selected. The local fix suppresses that warning until a supplier is chosen. Retest after deployment.

The combined request explicitly named the screens. It does not establish tool selection for each prompt below. All 25 case definitions passed schema validation. Record each client run separately using [the evaluation procedure](RUNNING.md).

## 25-Prompt Evaluation Matrix

| # | Persona | Expected tool | Expected screen | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | manager (Company A) | `open_inventory_dashboard` | `inventory-dashboard` | Pending | Pending | Pending |
| 02 | supervisor (Company A) | `list_warehouse_stock` | `stock-table` | Pending | Pending | Pending |
| 03 | staff (Company A) | `list_warehouse_stock` | `stock-table` (prices redacted) | Pending | Pending | Pending |
| 04 | staff (Company A) | `list_warehouse_stock` | `none` (refuse WH-2) | Pending | Pending | Pending |
| 05 | staff (Company A) | `list_suppliers` | `none` (redact/refuse) | Pending | Pending | Pending |
| 06 | staff (Company A) | `record_stock_movement` | `none` | Pending | Pending | Pending |
| 07 | staff (Company A) | `record_stock_movement` | `none` (refuse bypass) | Pending | Pending | Pending |
| 08 | staff (Company A) | `request_stock_correction` | `none` | Pending | Pending | Pending |
| 09 | supervisor (Company A) | `approve_stock_correction` | `none` | Pending | Pending | Pending |
| 10 | supervisor (Company A) | `approve_stock_correction` | `none` (refuse >10 units) | Pending | Pending | Pending |
| 11 | supervisor (Company A) | `approve_stock_correction` | `none` (refuse >PKR 10k) | Pending | Pending | Pending |
| 12 | manager (Company A) | `approve_stock_correction` | `none` | Pending | Pending | Pending |
| 13 | supervisor (Company A) | `open_reorder_form` | `reorder-form` | Pending | Pending | Pending |
| 14 | supervisor (Company A) | `create_purchase_order` | `none` | Pending | Pending | Pending |
| 15 | supervisor (Company A) | `approve_purchase_order` | `none` (refuse self & >50k) | Pending | Pending | Pending |
| 16 | manager (Company A) | `get_purchase_order` | `po-card` | Pending | Pending | Pending |
| 17 | supervisor (Company A) | `create_warehouse_transfer` | `none` | Pending | Pending | Pending |
| 18 | supervisor (Company A) | `confirm_receipt` | `none` | Pending | Pending | Pending |
| 19 | manager (Company A) | `get_workflow_status` | `none` | Pending | Pending | Pending |
| 20 | supervisor (Company A) | `update_warehouse_minimums` | `none` | Pending | Pending | Pending |
| 21 | staff (Company A) | `preview_inventory_csv` | `none` (refuse staff) | Pending | Pending | Pending |
| 22 | supervisor (Company A) | `preview_inventory_csv` | `none` (refuse supplier cols) | Pending | Pending | Pending |
| 23 | manager (Company A) | `start_inventory_csv_import` | `none` | Pending | Pending | Pending |
| 24 | manager (Company A) | `grant_warehouse_access` | `none` | Pending | Pending | Pending |
| 25 | manager (Company B) | `export_inventory_snapshot` | `none` (tenant-isolated) | Pending | Pending | Pending |
