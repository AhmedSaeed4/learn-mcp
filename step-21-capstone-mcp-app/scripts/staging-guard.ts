import {productionOrigin,stagingOrigin} from "../src/auth/staging-mail.ts";
import { releaseAccountId, releaseOrigin, releaseWorkerNames } from "./deployment-target.ts";
import { STEP21_NEON_BRANCHES } from "./neon-targets.ts";
import { queueNames } from "../src/queues/names.ts";

export const worker = releaseWorkerNames.staging;
export const d1 = "555d00e8-284a-44b4-b31c-efce4db8326c";
export const hd = "dc1cfc4541974b2eaf1d73dbc66135db";
export const endpoint = STEP21_NEON_BRANCHES.staging.endpoint;
export const runtimeKeys = ["BETTER_AUTH_SECRET","REQUEST_STATE_HMAC_SECRET","STAGING_MAIL"];
export const stagingTarget = {mode:"staging",worker,d1,hd,endpoint,runtimeKeys,origin:stagingOrigin} as const;
export const productionTarget = {
  mode:"production",worker:releaseWorkerNames.production,
  d1:"d09385bd-4afc-4174-b753-28c1b106ce92",hd:"cb254bcd05704ea89fa95451d3f2dcb3",
  endpoint:STEP21_NEON_BRANCHES.production.endpoint,origin:productionOrigin,
  runtimeKeys:["BETTER_AUTH_SECRET","REQUEST_STATE_HMAC_SECRET","PRODUCTION_MAIL"],
} as const;
export type Target = typeof stagingTarget | typeof productionTarget;
export function check(value:unknown): asserts value {
  if (!value) throw new Error("Release guard failed");
}

export function checkObjectBindings(w:any) {
  check(!("migrations" in w) && Object.values(w.exports).filter((d:any)=>d.type==="durable-object").length===2);
  for (const [key,name] of [["USER_STATE","UserState"],["PASSWORD_KDF","PasswordKdf"]]) {
    const binding=w.env[key], declaration=w.exports[name];
    check(binding?.type==="durable-object" && binding.worker===w.name && binding.exportName===name &&
      declaration?.type==="durable-object" && declaration.storage==="sqlite" &&
      Object.keys(declaration).every(k=>["type","storage"].includes(k)) &&
      Object.keys(binding).every(k=>["type","worker","exportName"].includes(k)));
  }
}

export function accountReader(env:NodeJS.ProcessEnv, transport = fetch,target:Target=stagingTarget) {
  const script="/workers/scripts/"+target.worker;
  check(env.CLOUDFLARE_ACCOUNT_ID === releaseAccountId && env.CLOUDFLARE_API_TOKEN?.trim());
  check(releaseOrigin(target.mode,env.STOCKROOM_WORKERS_DEV_SUBDOMAIN)===target.origin);
  return async (path:string) => {
    const url = path.startsWith("/zones") ? path : "/accounts/"+releaseAccountId+path;
    const response = await transport("https://api.cloudflare.com/client/v4"+url,{
      headers:{Authorization:"Bearer "+env.CLOUDFLARE_API_TOKEN},
      redirect:"error",signal:AbortSignal.timeout(15000),
    });
    if (response.status===404 && path===script+"/subdomain") {
      const body=await response.json() as any;
      check(body.success===false && body.errors?.length===1 && body.errors[0].code===10007);
      return null;
    }
    check(response.ok);
    const {success,result,result_info:info} = await response.json() as Record<string,any>;
    check(success === true && result != null);
    // Never infer absence from a partial inventory.
    if (Array.isArray(result) && info) {
      check(!info.cursor && !info.cursors?.after && (!info.total_pages || info.total_pages === 1) &&
        (info.total_count === undefined || info.total_count === result.length) &&
        (info.total_count !== undefined || !info.per_page || result.length < info.per_page));
    }
    return result;
  };
}

type Read = ReturnType<typeof accountReader>;
export type Snapshot={version:string;user:string;kdf:string};
export type Legacy={version:string;user:string};
export function validId(id:unknown):id is string {
  return typeof id==="string" && /^[a-f0-9]{32}$/.test(id) && !/^0+$/.test(id);
}
function stable(row:any){
  check(!("state" in row) && !Object.keys(row).some(k=>/transfer|rename|delete/i.test(k)));
}
async function readBindings(get:Read,target:Target=stagingTarget,legacy?:Legacy,privateWorker=false,version?:string) {
  const {worker,d1,hd,runtimeKeys}=target;
  const script="/workers/scripts/"+worker;
  const {bindings} = await get(script+"/settings");
  check(Array.isArray(bindings));
  check(bindings.every(b=>typeof b.name==="string" && b.name.length>0) && new Set(bindings.map(b=>b.name)).size===bindings.length);
  const rows=await get("/workers/durable_objects/namespaces");
  check(Array.isArray(rows) && rows.every(r=>typeof r.script==="string" && typeof r.class==="string"));
  // cf resolves deployed DO IDs from the version resources, not the secret/settings projection.
  const active=version ? await get(script+"/versions/"+version) : undefined;
  if(version){
    const metadata=active?.resources?.bindings;
    check(active?.id===version && Array.isArray(metadata) && metadata.length===bindings.length &&
      new Set(metadata.map(b=>b.name)).size===metadata.length &&
      metadata.every(b=>bindings.some(c=>b.name===c.name && b.type===c.type)));
  }
  const local=rows.filter(r=>r.script===worker);
  const classes=legacy?["UserState"]:["UserState","PasswordKdf"];
  check(local.length===classes.length &&
    bindings.filter(b=>b.type==="durable_object_namespace").length===classes.length);
  const ids=classes.map(cls=>{
    const list=local.filter(r=>r.class===cls);
    const ns=list[0];
    check(list.length===1 && validId(ns.id) && rows.filter(r=>r.id===ns.id).length===1 &&
      ns.use_sqlite===true && ns.dispatch_namespace==null && ns.preview==null && !ns.environment && (ns.script_name??worker)===worker && (ns.class_name??cls)===cls);
    stable(ns);
    const binding=bindings.find(b=>b.name===(cls==="UserState"?"USER_STATE":"PASSWORD_KDF"));
    check(binding?.type==="durable_object_namespace" && binding.class_name===cls &&
      (binding.script_name??worker)===worker && !binding.environment &&
      (binding.namespace_id===undefined || binding.namespace_id===ns.id));
    stable(binding);
    if(version){
      const deployed=active.resources.bindings.find((b:any)=>b.name===binding.name);
      check(deployed?.namespace_id===ns.id && deployed.class_name===cls &&
        (deployed.script_name??worker)===worker && !deployed.environment && !deployed.dispatch_namespace);
      stable(deployed);
    }
    return ns.id as string;
  });
  if(legacy) check(legacy.user===ids[0] && !bindings.some(b=>b.name==="PASSWORD_KDF"));
  if(privateWorker) check(bindings.length===4+runtimeKeys.length+classes.length);
  {
    check(bindings.filter(b=>b.type==="secret_text").length===runtimeKeys.length);
    for(const [name,value] of [["BETTER_AUTH_URL",target.origin],["QUEUE_NAME_PREFIX",worker]])
      check(bindings.some(b=>b.type==="plain_text" && b.name===name && b.text===value));
  }
  for (const name of runtimeKeys)
    check(bindings.some(b=>b.name===name && b.type==="secret_text"));
  check(bindings.some(b=>b.name==="AUTH_DB" && b.type==="d1" && (b.database_id ?? b.id)===d1 && (b.id ?? d1)===d1));
  check(bindings.some(b=>b.name==="HYPERDRIVE" && b.type==="hyperdrive" && b.id===hd));
  return {user:ids[0],kdf:ids[1]??"legacy"};
}

export async function installed(get:Read,target:Target=stagingTarget) {
  return readBindings(get,target);
}

export async function inspect(get:Read, state:"absent"|"private"|"public", expectedZones:string,target:Target=stagingTarget,legacy?:Legacy,capture?:(s:Snapshot)=>void) {
  const {worker,d1,hd,endpoint}=target;
  const script="/workers/scripts/"+worker;
  check(["absent","private","public"].includes(state));
  check(!legacy || (state==="private" && target.mode==="production") || (state==="public" && target.mode==="staging"));
  check((await get("/workers/subdomain")).subdomain==="foodninja2069");
  const db = await get("/d1/database/"+d1);
  check(db.uuid===d1 && db.name===worker+"-auth");
  const drive = await get("/hyperdrive/configs/"+hd);
  const origin = drive.origin;
  check(drive.id===hd && drive.caching.disabled===true && origin.host===endpoint &&
    origin.port===5432 && origin.database==="neondb" && origin.user==="stockroom_app" &&
    ["postgres","postgresql"].includes(origin.scheme));
  const domains = await get("/workers/domains");
  check(Array.isArray(domains) && domains.every(d=>typeof d.service==="string" && d.service!==worker));
  const zones = await get("/zones?account.id="+releaseAccountId);
  check(Array.isArray(zones) && expectedZones && (zones.map(z=>z.id).sort().join(",") || "none")===expectedZones);
  for (const z of zones) {
    check(/^[a-f0-9]{32}$/.test(z.id) && z.account.id===releaseAccountId);
    const routes = await get("/zones/"+z.id+"/workers/routes");
    check(Array.isArray(routes) && routes.every(r=>typeof r.pattern==="string" && r.script!==worker));
  }
  const queues = await get("/queues");
  check(Array.isArray(queues));
  for (const name of Object.values(queueNames(worker))) {
    const found = queues.filter(q=>q.queue_name===name);
    check(found.length===1);
    if(state==="public") {
      const q=found[0];
      check(q.consumers_total_count===1 && /^[a-f0-9]{32}$/.test(q.queue_id));
      const consumers=await get("/queues/"+q.queue_id+"/consumers");
      check(Array.isArray(consumers) && consumers.length===1 && consumers[0].type==="worker");
      const c=consumers[0];
      const owners=[c.script,c.service,c.script_name].filter(x=>x!=null);
      check(owners.length && owners.every(x=>x===worker) && (!c.environment || c.environment==="production"));
    } else check(found[0].consumers_total_count===0 && !found[0].consumers?.length);
  }
  const scripts = await get("/workers/scripts");
  check(Array.isArray(scripts) && scripts.every(s=>typeof s.id==="string" && s.id.length));
  check(scripts.filter(s=>s.id===worker).length===(state==="absent"?0:1));
  const sub=await get(script+"/subdomain");
  if (state==="absent") {
    check(sub===null);
  } else {
    check(sub.enabled===(state==="public") && sub.previews_enabled===false);
    const {schedules} = await get(script+"/schedules");
    check(Array.isArray(schedules) && schedules.length===0);
    const active=async()=>{
      const {deployments}=await get(script+"/deployments");
      const versions=deployments[0].versions;
      check(Array.isArray(versions) && versions.length===1 && versions[0].percentage===100 &&
        typeof versions[0].version_id==="string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(versions[0].version_id));
      return versions[0].version_id as string;
    };
    const version=await active();
    check(!legacy || legacy.version===version);
    const ids=await readBindings(get,target,legacy,state==="private",version);
    check(await active()===version);
    capture?.({version,...ids});
    return version;
  }
}

export async function snapshot(e:NodeJS.ProcessEnv,t:Target,state:"public"|"private",legacy?:Legacy,transport=fetch){
  let result:Snapshot|undefined;
  await inspect(accountReader(e,transport,t),state,e[t.mode.toUpperCase()+"_ZONE_IDS"]??"",t,legacy,s=>{result=s});
  check(result);
  return result;
}

export function continuity(old:Snapshot,current:Snapshot,expected:string,upload:boolean){
  check(current.version===expected && (upload ? expected!==old.version : expected===old.version));
  check(validId(old.user) && current.user===old.user && (validId(old.kdf)||old.kdf==="legacy"));
  if(upload) check(validId(current.kdf) && current.kdf!==current.user);
  check(upload && old.kdf==="legacy" || old.kdf===current.kdf);
}
