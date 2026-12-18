import {loadAndParseConfig} from "@cloudflare/config";
import {spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdtempSync,readFileSync,writeFileSync,unlinkSync,rmdirSync} from "node:fs";
import {resolve} from "node:path";
import {tmpdir} from "node:os";
import {withDirectPgClient} from "../src/db/client.ts";
import {mailConfig} from "../src/auth/staging-mail.ts";
import {hasTestBranchMarker} from "../test/neon-guard.ts";
import {resolveMigrationTarget,executeGuardedMigrations} from "./db-migrate.ts";
import {checkObjectBindings,accountReader,check,inspect,stagingTarget,type Target} from "./staging-guard.ts";

export async function privateConfig(t:Target=stagingTarget) {
  const {worker,d1,hd,runtimeKeys,origin:stagingOrigin}=t;
  const {config:{worker:w}} = await loadAndParseConfig(resolve("cloudflare.config.ts"),{
    isPreview:false,mode:t.mode+"-private",
  });
  check(w?.name===worker && w.workersDev===false && w.previewUrls===false &&
    !w.domains?.length && !w.triggers?.length);
  checkObjectBindings(w);
  const b=w.env;
  check(b && Object.keys(b).length===9 && Object.keys(w.exports??{}).length===2 &&
    b.QUEUE_NAME_PREFIX?.type==="text" && b.QUEUE_NAME_PREFIX.value===worker);
  check(b?.AUTH_DB?.type==="d1" && b.AUTH_DB.id===d1 &&
    b.HYPERDRIVE?.type==="hyperdrive" && b.HYPERDRIVE.id===hd &&
    b.BETTER_AUTH_URL?.type==="text" && b.BETTER_AUTH_URL.value===stagingOrigin &&
    runtimeKeys.every(key=>b[key]?.type==="secret"));
}

export function validateOutput(context:any,w:any,t:Target=stagingTarget) {
  const {worker,d1,hd,runtimeKeys,origin:stagingOrigin}=t;
  checkObjectBindings(w);
  check(context.buildContext.mode===t.mode+"-private" && context.buildContext.isPreview===false);
  check(w.name===worker && w.workersDev===false && w.previewUrls===false &&
    w.triggers.length===0 && !w.domains?.length && !w.routes?.length &&
    w.observability.logs.enabled===false && w.observability.traces.enabled===false &&
    Object.keys(w.exports).length===2 && w.env.AUTH_DB.type==="d1" && w.env.AUTH_DB.id===d1 &&
    w.env.HYPERDRIVE.type==="hyperdrive" && w.env.BETTER_AUTH_URL.type==="text" && w.env.QUEUE_NAME_PREFIX.type==="text" &&
    w.env.HYPERDRIVE.id===hd && w.env.BETTER_AUTH_URL.value===stagingOrigin &&
    w.env.QUEUE_NAME_PREFIX.value===worker && w.env.USER_STATE.worker===worker &&
    Object.keys(w.env).length===9 && runtimeKeys.every(k=>w.env[k].type==="secret"));
}

export function initialSecrets(raw?:string,t:Target=stagingTarget) {
  const mail=mailConfig(raw,t.origin);
  check(mail && new Set(mail.recipients).size===2 && mail.recipients.length===2);
  return {
    BETTER_AUTH_SECRET:randomBytes(48).toString("base64url"),
    REQUEST_STATE_HMAC_SECRET:randomBytes(48).toString("base64url"),
    [t.runtimeKeys[2]]:JSON.stringify(mail),
  };
}

function cf(...args:string[]) {
  const env:NodeJS.ProcessEnv={CI:"true",CF_TELEMETRY_DISABLED:"1"};
  for (const key of ["PATH","SystemRoot","HOME","USERPROFILE","TEMP","TMP","APPDATA","LOCALAPPDATA",
    "STOCKROOM_WORKERS_DEV_SUBDOMAIN","CLOUDFLARE_ACCOUNT_ID","CLOUDFLARE_API_TOKEN"]) {
    if (args[0]==="build" && key==="CLOUDFLARE_API_TOKEN") continue;
    env[key]=process.env[key];
  }
  if(args[0]==="build")
    check(spawnSync(process.execPath,["scripts/build-widgets.ts"],{env,stdio:"ignore"}).status===0);
  const result=spawnSync(process.execPath,["node_modules/cf/bin/cf",...args],{env,stdio:"ignore"});
  check(result.status===0);
}

export async function run(t:Target=stagingTarget) {
  const {worker,d1,endpoint}=t;
  const prefix=t.mode.toUpperCase();
  const e=process.env;
  const action=process.argv[2];
  check(!e.CI && !e.GITHUB_ACTIONS && process.argv.length===3 &&
    ["preflight","provision","inspect-private"].includes(action));
  const get=accountReader(e,fetch,t);
  const zones=e[prefix+"_ZONE_IDS"]??"";
  check(!e[t.mode==="production"?"STAGING_MAIL":"PRODUCTION_MAIL"]);
  await privateConfig(t);
  if (action==="inspect-private") return inspect(get,"private",zones,t);
  const target=resolveMigrationTarget(["--"+t.mode,"--confirm-endpoint",endpoint],{
    processEnv:e,devVars:{},ownerVars:{},testVars:{},
  });
  const url=new URL(target.url);
  check(url.hostname===endpoint && (!url.port || url.port==="5432") &&
    url.password && [...url.searchParams.keys()].every(k=>["sslmode","channel_binding"].includes(k)) &&
    ["require","verify-full"].includes(url.searchParams.get("sslmode")??""));
  await inspect(get,"absent",zones,t);
  await withDirectPgClient(target.url,async client=>{
    const {rows}=await client.query("SELECT current_database() AS db, current_user AS role");
    check(rows[0]?.db==="neondb" && rows[0].role==="neondb_owner" && !await hasTestBranchMarker(client));
    if (action==="preflight") return;
    check(e.CONFIRM_PRIVATE_SETUP===worker);
    // Serialize cooperating operators across the absence checks and first upload.
    const lock=await client.query("SELECT pg_try_advisory_lock(210021,1) AS acquired");
    check(lock.rows[0]?.acquired===true);
    const secrets=initialSecrets(e[prefix+"_MAIL"],t);
    console.log("Building private Worker");
    cf("build","--mode",t.mode+"-private");
    const output=resolve(".cloudflare/output/v1");
    validateOutput(JSON.parse(readFileSync(resolve(output,"config.json"),"utf8")),
      JSON.parse(readFileSync(resolve(output,"workers/default/worker.config.json"),"utf8")),t);
    await inspect(get,"absent",zones,t);
    console.log("Applying guarded migrations");
    await executeGuardedMigrations(client,target,resolve("db/migrations"));
    cf("d1","migrations","apply",d1,"--dir","migrations","--mode",t.mode+"-private");
    await inspect(get,"absent",zones,t);
    console.log("Creating private Worker and verifying isolation");
    const directory=mkdtempSync(resolve(tmpdir(),"step21-private-"));
    const file=resolve(directory,"initial.json");
    try {
      writeFileSync(file,JSON.stringify(secrets),{flag:"wx",mode:0o600});
      const root=resolve(".cloudflare/output/v1");
      validateOutput(JSON.parse(readFileSync(resolve(root,"config.json"),"utf8")),
        JSON.parse(readFileSync(resolve(root,"workers/default/worker.config.json"),"utf8")),t);
      cf("deploy","--mode",t.mode+"-private","--prebuilt","--no-provision","--secrets-file",file,
        "--message","Step 21 isolated "+t.mode+" setup");
    } finally {
      try { unlinkSync(file); } finally { rmdirSync(directory); }
    }
    console.log("Private version",await inspect(get,"private",zones,t));
  },{forWorkersRuntime:false});
}

if(import.meta.main) run().then(version=>console.log("Staging operation passed.",version??""),()=>{
  console.error("Staging stopped. Check the last phase and inspect isolation before retrying.");
  process.exitCode=1;
});
