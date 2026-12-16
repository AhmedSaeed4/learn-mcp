import {appendFileSync} from "node:fs";
import {accountReader,check,inspect,productionTarget as target} from "./staging-guard.ts";
import {resolveMigrationTarget} from "./db-migrate.ts";
import {withDirectPgClient} from "../src/db/client.ts";
import {hasTestBranchMarker} from "../test/neon-guard.ts";

export async function productionBase(e:NodeJS.ProcessEnv,transport=fetch) {
  const state=e.PRODUCTION_BASE_STATE;
  check(state==="private" || state==="public");
  const version=await inspect(accountReader(e,transport,target),state,e.PRODUCTION_ZONE_IDS??"",target);
  check(version && (state==="private" ? version===e.PRODUCTION_PRIVATE_VERSION : !e.PRODUCTION_PRIVATE_VERSION));
  return version;
}

function versionId(value:unknown): string {
  check(typeof value==="string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value));
  return value;
}

// cf deploy writes one JSON line per event to WRANGLER_OUTPUT_FILE_PATH.
export function productionReceipt(raw:string,previous?:string) {
  const lines=raw.split(/\r?\n/).filter(line=>line.trim());
  check(lines.length===1);
  let record;
  try { record=JSON.parse(lines[0]); }
  catch { throw new Error("Malformed production deployment receipt."); }
  check(record?.type==="deploy" && record.version===1 && record.worker_name===target.worker &&
    record.worker_name_overridden===false);
  const version=versionId(record.version_id);
  check(version!==versionId(previous));
  return version;
}

export function verifyProductionVersion(e:NodeJS.ProcessEnv,active:string) {
  const expected=versionId(e.PRODUCTION_DEPLOYED_VERSION);
  check(expected!==versionId(e.PRODUCTION_CHECKED_VERSION) && active===expected);
}

async function preflight(e:NodeJS.ProcessEnv) {
  check(e.GITHUB_ACTIONS==="true" && e.GITHUB_OUTPUT);
  if(process.argv[2]==="postflight"){
    check(e.PRODUCTION_BASE_STATE==="public");
    const version=await productionBase(e);
    verifyProductionVersion(e,version);
    console.log("Public production version",version);
    return;
  }
  check(process.argv.length===2);
  const version=await productionBase(e);
  versionId(version);
  const {url}=resolveMigrationTarget(["--production","--confirm-endpoint",target.endpoint],{
    processEnv:e,devVars:{},ownerVars:{},testVars:{},
  });
  const u=new URL(url);
  check(u.hostname===target.endpoint && (!u.port || u.port==="5432") && u.password &&
    [...u.searchParams.keys()].every(k=>["sslmode","channel_binding"].includes(k)) &&
    u.searchParams.get("sslmode")==="verify-full");
  await withDirectPgClient(url,async client=>{
    const {rows}=await client.query(`SELECT current_database() AS db,current_user AS owner,
      rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS restricted
      FROM pg_roles r WHERE rolname='stockroom_app'`);
    check(rows[0]?.db==="neondb" && rows[0].owner==="neondb_owner" && rows[0].restricted &&
      !await hasTestBranchMarker(client));
  },{forWorkersRuntime:false});
  appendFileSync(e.GITHUB_OUTPUT,"version="+version+"\n");
}
if(import.meta.main) await preflight(process.env).catch(()=>{
  console.error("Production target, installed version or database preflight failed.");
  process.exitCode=1;
});
