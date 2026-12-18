import {appendFileSync} from "node:fs";
import {check,continuity,snapshot,productionTarget as target,stagingTarget,type Target,type Snapshot} from "./staging-guard.ts";
import {resolveMigrationTarget} from "./db-migrate.ts";
import {withDirectPgClient} from "../src/db/client.ts";
import {hasTestBranchMarker} from "../test/neon-guard.ts";

async function productionSnapshot(e:NodeJS.ProcessEnv,transport=fetch) {
  const state=e.PRODUCTION_BASE_STATE;
  check(state==="private" || state==="public");
  const result=await snapshot(e,target,state,undefined,transport);
  const {version}=result;
  check(version && (state==="private" ? version===e.PRODUCTION_PRIVATE_VERSION : !e.PRODUCTION_PRIVATE_VERSION));
  return result;
}
export async function productionBase(e:NodeJS.ProcessEnv,transport=fetch){
  return (await productionSnapshot(e,transport)).version;
}

function versionId(value:unknown): string {
  check(typeof value==="string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value));
  return value;
}

// cf deploy writes one JSON line per event to WRANGLER_OUTPUT_FILE_PATH.
export function deploymentReceipt(raw:string,previous:string|undefined,worker:Target) {
  const lines=raw.split(/\r?\n/).filter(line=>line.trim());
  check(lines.length===1);
  // CLI writes ordinary JSON keys. Reject duplicates before JSON.parse can collapse them.
  check(!/\\u[0-9a-fA-F]{4}/.test(lines[0]));
  for(const field of ["type","version","worker_name","worker_name_overridden","version_id"])
    check(lines[0].split('"'+field+'"').length===2);
  let record;
  try { record=JSON.parse(lines[0]); }
  catch { throw new Error("Malformed deployment receipt."); }
  check(record?.type==="deploy" && record.version===1 && record.worker_name===worker.worker &&
    record.worker_name_overridden===false);
  const version=versionId(record.version_id);
  check(version!==versionId(previous));
  return version;
}

export function productionReceipt(raw:string,previous?:string){
  return deploymentReceipt(raw,previous,target);
}

function legacyPin(e:NodeJS.ProcessEnv){
  if(!e.STAGING_LEGACY_VERSION && !e.STAGING_LEGACY_USER_ID) return;
  check(e.STAGING_LEGACY_USER_ID);
  return {version:versionId(e.STAGING_LEGACY_VERSION),user:e.STAGING_LEGACY_USER_ID};
}
export async function before(e:NodeJS.ProcessEnv,t:Target){
  return t.mode==="production" ? productionSnapshot(e) : snapshot(e,t,"public",legacyPin(e));
}
export function pinned(e:NodeJS.ProcessEnv):Snapshot{
  const old=JSON.parse(e.RELEASE_BASE??"");
  versionId(old.version);
  return old;
}
function record(e:NodeJS.ProcessEnv,s:Snapshot){
  check(e.GITHUB_OUTPUT);
  appendFileSync(e.GITHUB_OUTPUT,"version="+s.version+"\nsnapshot="+JSON.stringify(s)+"\n");
}

export function verifyProductionVersion(e:NodeJS.ProcessEnv,active:string) {
  const expected=versionId(e.PRODUCTION_DEPLOYED_VERSION);
  check(expected!==versionId(e.PRODUCTION_CHECKED_VERSION) && active===expected);
}

async function preflight(e:NodeJS.ProcessEnv) {
  check(e.GITHUB_ACTIONS==="true" && e.GITHUB_OUTPUT);
  const action=process.argv[2];
  if(action==="staging"){
    record(e,await before(e,stagingTarget));
    return;
  }
  if(action==="postflight" || action==="staging-postflight"){
    const prod=action==="postflight";
    const current=await snapshot(e,prod?target:stagingTarget,"public");
    const old=pinned(e);
    const expected=versionId(e.RELEASE_VERSION);
    continuity(old,current,expected,true);
    if(prod){
      check(e.PRODUCTION_BASE_STATE==="public" && old.version===e.PRODUCTION_CHECKED_VERSION);
      verifyProductionVersion(e,current.version);
    }
    if(e.RELEASE_PHASE==="after-smoke") {
      const prior=JSON.parse(e.RELEASE_PUBLIC??"");
      continuity(prior,current,expected,false);
    } else check(e.RELEASE_PHASE==="before-smoke");
    record(e,current);
    console.log("Verified public version",current.version);
    return;
  }
  check(process.argv.length===2);
  const initial=await productionSnapshot(e);
  versionId(initial.version);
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
  record(e,initial);
}
if(import.meta.main) await preflight(process.env).catch(()=>{
  console.error("Release target, version, namespace or database check failed.");
  process.exitCode=1;
});
