import { correctionAuditView } from "../../src/inventory/redaction";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { PgClientLike } from "../../src/db/client";
import { createPurchaseOrderInDb, decidePurchaseOrderInDb, getReorderCandidatesFromDb } from "../../src/db/inventory";
import { chooseSupplier, purchasePrefill, reorderItem } from "../../src/inventory/reorder";

// Exercise the real inbound aggregation in memory. Only the Postgres clock,
// schema prefix and greatest() need adapting for SQLite.
async function plan(stock=6, transfer=0, due="2026-12-18", spare=20, hidden=false, purchases=false) {
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE transfers(org_id, transfer_id, dest_warehouse_id, status, expected_arrival_at);
      CREATE TABLE transfer_lines(org_id, transfer_id, product_id, qty_dispatched, qty_usable_received, qty_damaged, qty_shortage);
      CREATE TABLE purchase_orders(org_id, po_id, warehouse_id, status, due_date);
      CREATE TABLE purchase_order_lines(org_id, po_id, product_id, qty_ordered, qty_usable_received, qty_damaged, qty_shortage);
      CREATE TABLE company_settings(org_id, timezone);
      INSERT INTO transfers VALUES ('other','t','wh','in_transit','2026-12-18'),('a','else','wh2','in_transit','2026-12-18');
      INSERT INTO transfer_lines VALUES ('other','t','p',100,0,0,0),('a','else','p',90,0,0,0);
      INSERT INTO purchase_orders VALUES ('a','pending','wh','pending_approval','2026-12-18'),
        ('a','other-wh','wh2','approved','2026-12-19'),('other','po','wh','approved','2026-12-19');
      INSERT INTO purchase_order_lines VALUES ('a','pending','p',80,0,0,0),
        ('a','other-wh','p',100,0,0,0),('other','po','p',40,0,0,0);
    `);
    db.prepare("INSERT INTO transfers VALUES ('a','t','wh','partially_received',?)").run(due);
    db.prepare("INSERT INTO transfer_lines VALUES ('a','t','p',?,2,1,1)").run(transfer+4);
    if (purchases) db.exec(`
      INSERT INTO purchase_orders VALUES ('a','po','wh','approved','2026-12-16'),
        ('a','partial','wh','partially_received','2026-12-20'),('a','late','wh','approved','2026-12-15');
      INSERT INTO purchase_order_lines VALUES ('a','po','p',2,0,0,0),('a','po','other-product',99,0,0,0),
        ('a','partial','p',8,3,1,1),('a','late','p',10,0,0,0);
    `);
    const tx={async query(sql:string,args:string[]){
      if(!sql.includes("WITH inbound")) return {rows:spare?[{warehouse_id:"src",code:"SECRET",name:"Source",spare_qty:String(spare)}]:[]};
      expect(args.slice(0,2)).toEqual(["a","wh"]);
      const statement=sql.slice(0,sql.indexOf("SELECT supply.transfers_due"))
        .replaceAll("public.","").replaceAll("greatest(","max(")
        .replace("(now() AT TIME ZONE coalesce(cs.timezone, $4))::date","'2026-12-16'")
        .replace("now()","'2026-12-16'")+"SELECT * FROM supply WHERE product_id='p'";
      const supply=db.prepare(statement).get({$1:args[0],$2:args[1]});
      return {rows:[{...supply,sku:"FLOUR",product_id:"p",unit_code:"BAG",decimal_places:0,
        qty_on_hand:String(stock),min_qty:"15",qty_in_transit_in:String(transfer),agreed_unit_price_pkr:"100"}]};
    }} as unknown as PgClientLike;
    const [candidate]=await getReorderCandidatesFromDb(tx,"a","wh");
    return reorderItem(candidate,"staff",new Set(hidden?[]:["src"]));
  } finally { db.close(); }
}

it("counts an incoming transfer once and retains the physical warning",async()=>{
  expect(await plan(6,10)).toMatchObject({shortfallQty:9,projectedShortfallQty:0,
    incomingTransferQty:10,internalTransferRecommended:false,suggestedTransferQty:null,suggestedBuyQty:0});
});
it("nets partial incoming before allocating spare stock and purchases",async()=>{
  expect(await plan(6,3,undefined,2)).toMatchObject({projectedShortfallQty:6,suggestedTransferQty:2,suggestedBuyQty:4});
});
it("excludes overdue transfers and warns before buying",async()=>{
  const item=await plan(6,10,"2026-12-15");
  expect(item).toMatchObject({overdueTransferQty:10,projectedShortfallQty:9,suggestedTransferQty:9});
  expect(item.guidance).toContain("Overdue");
});
it("nets approved and partial PO balances without pending, overdue or cross-tenant rows",async()=>{
  expect(await plan(6,1,undefined,0,false,true)).toMatchObject({outstandingPurchaseQty:5,overduePurchaseQty:10,
    projectedShortfallQty:3,suggestedBuyQty:3});
});
it("retains at-minimum warning without inventing a unit",async()=>{
  const item=await plan(15);
  expect(item.guidance).toContain("At minimum");
  expect(item.suggestedTransferQty).toBeNull();
  expect(purchasePrefill([item],[{sku:item.sku,minOrderQty:1}])).toEqual([]);
});
it("keeps hidden sources, inferred spare stock and prices private",async()=>{
  const item=await plan(6,2,undefined,3,true);
  expect(item).toMatchObject({sourceDetailsVisible:false,suggestedTransferQty:null,suggestedBuyQty:null,preferredUnitPricePkr:null});
  expect(JSON.stringify(item)).not.toContain("SECRET");
});
it("filters the selected catalog before limiting automatic lines and preserves explicit quantities",()=>{
  const items=["A","B","C","D","E","F"].map(sku=>({sku,suggestedBuyQty:3}));
  expect(purchasePrefill(items,[{sku:"A",minOrderQty:5},{sku:"F",minOrderQty:1}]))
    .toEqual([{sku:"F",qty:3,automatic:true}]);
  expect(purchasePrefill(items,[],"A",7)).toEqual([{sku:"A",qty:7,automatic:false}]);
});

it("chooses a usable catalog for the target without substituting explicit suppliers",()=>{
  const suppliers=[{code:"EMPTY",products:[]},
    {code:"MOQ",products:[{sku:"A",isPreferred:true,minOrderQty:10}]},
    {code:"READY",products:[{sku:"A",isPreferred:false,minOrderQty:1}]}];
  const items=[{sku:"A",suggestedBuyQty:3}];
  expect(chooseSupplier(suppliers,items)).toBe("READY");
  expect(chooseSupplier(suppliers,items,"EMPTY")).toBe("EMPTY");
  expect(chooseSupplier(suppliers,items,undefined,"A",10)).toBe("MOQ");
  expect(chooseSupplier(suppliers,items,undefined,"B")).toBeNull();
  expect(chooseSupplier(suppliers.slice(0,2),items)).toBeNull();
});
it("retains manager audit details but removes Staff identifiers and notes",()=>{
  const row={reason:"PKR 99",requestedBy:"actor",decidedBy:"reviewer",status:"approved"};
  expect(correctionAuditView(row,"staff")).toEqual({reason:"Restricted",requestedBy:"Restricted",decidedBy:null,status:"approved"});
  expect(correctionAuditView(row,"manager")).toEqual(row);
});

it("rejects an open match before insert even with a new key and refuses invalid catalog lines",async()=>{
  const request={orgId:"org",actorUserId:"user",actorMembershipId:"member",warehouseId:"wh",
    supplierCode:"MILL",lines:[{sku:"FLOUR",qty:2}],dueDate:"2026-12-20",idempotencyKey:"fresh",
    requestFingerprint:"order",expectedLinePricesFingerprint:"flour:2000:10000"};
  let minimum=1, active=true;
  const tx={async query(sql:string){
    if(sql.includes("pg_advisory_xact_lock") || sql.includes("idempotency_key") ||
       sql.includes("FROM public.company_settings")) return {rows:[]};
    if(sql.includes("FROM public.suppliers")) return {rows:[{supplier_id:"mill",code:"MILL",active:true}]};
    if(sql.includes("FROM public.products")) return {rows:[{product_id:"flour",sku:"FLOUR",decimal_places:0,active:true}]};
    if(sql.includes("FROM public.supplier_products")) return {rows:[{min_order_qty:String(minimum),active,agreed_unit_price_pkr:"100"}]};
    if(sql.includes("EXCEPT ALL")) return {rows:[{po_number:"PO-REVIEW"}]};
    throw Error("Unexpected write");
  }} as unknown as PgClientLike;
  await expect(createPurchaseOrderInDb(tx,request)).rejects.toThrow("PO-REVIEW");
  minimum=3;
  await expect(createPurchaseOrderInDb(tx,request)).rejects.toThrow("minimum order quantity");
  active=false;
  await expect(createPurchaseOrderInDb(tx,request)).rejects.toThrow("No active agreed");
  await expect(createPurchaseOrderInDb(tx,{...request,lines:[{sku:"FLOUR",qty:1.5}]})).rejects.toThrow(/decimal/);
});

it.each([[true,60000],[false,49000]] as const)("rechecks the locked PO and fresh policy (%s, %i)",async(sticky,limit)=>{
  const tx={async query(sql:string){
    if(sql.includes("FOR UPDATE")) return {rows:[{status:"pending_approval",total_pkr:"50000",requires_manager:sticky,created_by:"other"}]};
    if(sql.includes("FOR SHARE")) return {rows:[{org_id:"org"}]};
    if(sql.includes("FROM public.company_settings")) return {rows:[{po_manager_threshold_pkr:limit}]};
    throw Error("Unexpected write");
  }} as unknown as PgClientLike;
  await expect(decidePurchaseOrderInDb(tx,{orgId:"org",actorUserId:"user",actorMembershipId:"member",
    actorRole:"supervisor",decision:"approve",poIdOrNumber:"PO-1"})).rejects.toThrow("manager");
});
