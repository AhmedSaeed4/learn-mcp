import {expect,it} from "vitest";
import type {PgClientLike} from "../../src/db/client";
import {createWarehouseTransferInDb,confirmReceiptInDb,getDashboardSummaryFromDb} from "../../src/db/inventory";

// Drive the production ledger helpers with a transaction double. PostgreSQL joins,
// version locks, isolation and actual committed balances are covered in inventory-neon.
it.each([0,2])("keeps unreported units open and clears only final losses (%i short)",async shortageQty=>{
  const balances:Record<string,{qty_on_hand:number;qty_in_transit_in:number}>={
    SOUTH:{qty_on_hand:35,qty_in_transit_in:0}, NORTH:{qty_on_hand:0,qty_in_transit_in:0},
  };
  const ledger:number[]=[];
  let dispatched=0, usable=0, damaged=0, short=0;
  const product={product_id:"g",sku:"GRAIN",name:"Grain",unit_code:"BAG",decimal_places:0,active:true};
  const tx={async query(raw:string,args:string[]=[]){
    const sql=raw.trim();
    if(sql.includes("FROM public.products p")) return {rows:[product]};
    if(sql.includes("FROM public.warehouse_stock")) return {rows:[balances[args[1]!]!]};
    if(sql.startsWith("UPDATE public.warehouse_stock")){
      const row=balances[args[1]!]!;
      if(sql.includes("SET qty_on_hand")){
        row.qty_on_hand=Number(args[3]);row.qty_in_transit_in=Number(args[4]);
      }else row.qty_in_transit_in+=Number(args[3]);
    }else if(sql.startsWith("INSERT INTO public.stock_movements")) ledger.push(Number(args[5]));
    else if(sql.startsWith("INSERT INTO public.transfer_lines")) dispatched=Number(args[4]);
    else if(sql.includes("FROM public.transfers")) return {rows:[{
      transfer_id:args[1],transfer_number:"TR-1",dest_warehouse_id:"NORTH",status:"in_transit"}]};
    else if(sql.includes("FROM public.inventory_receipts")) return {rows:[{n:0}]};
    else if(sql.includes("BOOL_OR")) return {rows:[{has_open:usable+short+damaged<dispatched,has_discrepancy:short+damaged>0}]};
    else if(sql.includes("FROM public.transfer_lines l")) return {rows:[{
      ...product,line_no:1,expected_qty:dispatched,qty_usable_received:usable,qty_damaged:damaged,qty_shortage:short}]};
    else if(sql.startsWith("UPDATE public.transfer_lines")) [usable,damaged,short]=[Number(args[3]),Number(args[4]),Number(args[5])];
    return {rows:[]};
  }} as unknown as PgClientLike;
  const actor={orgId:"fixture",actorUserId:"operator",actorMembershipId:"member"};
  const tr=await createWarehouseTransferInDb(tx,{...actor,sourceWarehouseId:"SOUTH",sourceWarehouseCode:"SOUTH",
    destWarehouseId:"NORTH",destWarehouseCode:"NORTH",lines:[{sku:"GRAIN",qty:10}],requestFingerprint:"dispatch"});
  expect(balances.NORTH?.qty_in_transit_in).toBe(10);
  const receipt=await confirmReceiptInDb(tx,{...actor,actorRole:"supervisor",warehouseId:"NORTH",
    targetType:"transfer",version:0,targetIdOrNumber:tr.transferId,requestFingerprint:"receipt",
    lines:[{sku:"GRAIN",usableQty:8,damagedQty:0,shortageQty,damageOrShortageNote:shortageQty?"Final shortage":null}]});
  expect(receipt.status).toBe(shortageQty?"received_with_discrepancy":"partially_received");
  expect(receipt.lines[0]?.remainingOpenQty).toBe(2-shortageQty);
  expect(balances.SOUTH?.qty_on_hand).toBe(25);
  expect(balances.NORTH).toEqual({qty_on_hand:8,qty_in_transit_in:2-shortageQty});
  expect(ledger).toEqual([-10,8]);
});

it("uses complete scoped stock and counts a two-line transfer only once",async()=>{
  const tx={async query(sql:string,args:unknown[]){
    if(sql.includes("FROM public.warehouse_stock ws")){
      expect(args[1]).toEqual(["NORTH"]);
      return {rows:Array.from({length:39},(_,i)=>({warehouse_code:"NORTH",sku:String(i),decimal_places:0,
        min_qty:1,qty_on_hand:i<7?1:2,qty_in_transit_in:0,version:1,agreed_unit_price_pkr:null}))};
    }
    if(sql.includes("FROM public.transfers t")){
      expect(args[2]).toEqual(["NORTH"]);
      return {rows:["RICE","GRAIN"].map(sku=>({transfer_id:"tr",transfer_number:"TR-1",sku,unit_code:"BAG",decimal_places:0,
        source_code:null,dest_code:"NORTH",status:"partially_received",expected_arrival_at:"2025-01-01T00:00:00Z",dispatched:10,outstanding:2}))};
    }
    return {rows:[]};
  }} as unknown as PgClientLike;
  const d=await getDashboardSummaryFromDb(tx,"fixture",["NORTH"]);
  expect(d).toMatchObject({stockLineCount:39,lowStockCount:7,inTransitTransfersCount:1,unpricedStockItemsCount:39});
  expect(d.inTransitTransfers).toHaveLength(2);
  expect(d.inTransitTransfers[0]).toMatchObject({sourceWarehouseCode:null,outstandingQty:2});
  expect(await getDashboardSummaryFromDb(tx,"fixture",[])).toMatchObject({stockLineCount:0,inTransitTransfers:[]});
});
