import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
const text=readFileSync('src/services/order-request-service.ts','utf8');
const source=ts.createSourceFile('service.ts',text,ts.ScriptTarget.Latest,true);
const fn=source.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='toListItems');
const js=ts.transpileModule('export '+fn.getText(source),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const bindings={mainStoreId:async()=>null,ownRecordsInTx:async()=>null,recordsViewer:a=>a,can:()=>true,visibleTo:()=>true,customersOweCents:async()=>new Map(),fullName:e=>e.firstName,paymentOf:r=>r.payload.paymentTerms,balancesOf:()=>({balanceBeforeCents:null,balanceAfterCents:null}),actionsFor:()=>({}),paidBeforeDelivery:()=>0};
const exports={};new Function('exports',...Object.keys(bindings),js)(exports,...Object.values(bindings));
test('COR list includes the saved deadline and live invoice payment status; pending requests use their stored deadline',async()=>{
 let invoice={id:'s1',dueDate:'2026-12-31',paymentStatus:'paid',invoiceNumber:'INV-001',delivery:null};
 const tx={customer:{findMany:async()=>[{id:'c1',name:'Customer'}]},employee:{findMany:async()=>[{id:'emp',firstName:'Test'}]},location:{findMany:async()=>[{id:'l1',locationName:'Store'}]},sale:{findMany:async query=>{assert.equal(query.select.dueDate,true);assert.equal(query.select.paymentStatus,true);return invoice?[invoice]:[];}}};
 const row={id:'r1',saleId:'s1',stockSource:'storefront',locationId:'l1',customerId:'c1',requestedById:'emp',requestedAt:new Date(),status:'approved',editedAt:null,refundedAt:null,payload:{dueDate:'2026-12-20',paymentTerms:{kind:'pay_later',days:30}}};
 let [item]=await exports.toListItems(tx,'tenant',{id:'emp'},[row]);assert.equal(item.dueDate,'2026-12-31');assert.equal(item.invoicePaymentStatus,'paid');
 invoice=null;[item]=await exports.toListItems(tx,'tenant',{id:'emp'},[{...row,saleId:null,status:'pending'}]);assert.equal(item.dueDate,'2026-12-20');assert.equal(item.invoicePaymentStatus,null);
});
