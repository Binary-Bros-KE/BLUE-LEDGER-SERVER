import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
const bundle = await build({
  entryPoints: ["src/services/mobile-employees-service.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["@prisma/client"],
  logLevel: "silent",
  plugins: [
    {
      name: "in-memory-tenant-context",
      setup(b) {
        b.onResolve({ filter: /tenant-context\.js$/ }, () => ({
          path: "context",
          namespace: "test",
        }));
        b.onResolve({ filter: /mobile-checkout-service\.js$/ }, () => ({path:"checkout",namespace:"test"}));
        b.onLoad({ filter: /.*/, namespace: "test" }, (args) => ({
          contents: args.path === "checkout" ? 'export const OWNER_APP_DEVICE_ID="owner-app"' :
            "export const withTenantContext=(tenantId,fn)=>fn(globalThis.employeeAccessTx(tenantId));",
          loader: "js",
        }));
      },
    },
  ],
});
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const service = mod.exports;

let target, updates;
beforeEach(() => {
 target={id:"staff",tenantId:"t1",branchId:null,roleId:"staff-role",afterSalesCrud:false}; updates=[];
 globalThis.employeeAccessTx=()=>({
 employee:{findUniqueOrThrow:async()=>({id:"admin",tenantId:"t1",branchId:null}),findUnique:async()=>target,update:async({data})=>{updates.push(data);Object.assign(target,data);return target}},
 role:{findUnique:async()=>({isSuperAdmin:false})}
 });
});
const session={tenantId:"t1",employeeId:"admin",isSuperAdmin:true};
test("Super Admin enables and revokes After Sales CRUD on one employee",async()=>{
 await service.updateEmployeeAccess(session,"staff",{afterSalesCrud:true});
 assert.equal(target.afterSalesCrud,true);
 assert.ok(updates[0].syncedAt instanceof Date);
 await service.updateEmployeeAccess(session,"staff",{afterSalesCrud:false});
 assert.equal(target.afterSalesCrud,false);
});
test("ordinary employee managers cannot grant themselves or another employee this permission",async()=>{
 await assert.rejects(()=>service.updateEmployeeAccess({...session,isSuperAdmin:false},"staff",{afterSalesCrud:true}),e=>e.status===403);
 assert.equal(updates.length,0);
});
test("unrelated and older-client access updates preserve an existing employee grant",async()=>{
 target.afterSalesCrud=true;
 await service.updateEmployeeAccess(session,"staff",{status:"suspended"});
 assert.equal(target.afterSalesCrud,true);
 assert.equal(Object.hasOwn(updates[0],"afterSalesCrud"),false);
});
