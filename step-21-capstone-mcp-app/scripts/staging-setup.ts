import {loadAndParseConfig} from "@cloudflare/config";
import {spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdtempSync,readFileSync,writeFileSync,unlinkSync,rmdirSync} from "node:fs";
import {resolve} from "node:path";
import {tmpdir} from "node:os";
import {withDirectPgClient} from "../src/db/client.ts";
import {mailConfig,stagingOrigin} from "../src/auth/staging-mail.ts";
import {hasTestBranchMarker} from "../test/neon-guard.ts";
import {resolveMigrationTarget,executeGuardedMigrations} from "./db-migrate.ts";
import {accountReader,check,d1,hd,endpoint,inspect,worker,runtimeKeys} from "./staging-guard.ts";

export async function privateConfig() {
  const {config:{worker:w}} = await loadAndParseConfig(resolve("cloudflare.config.ts"),{
    isPreview:false,mode:"staging-private",
  });
  check(w?.name===worker && w.workersDev===false && w.previewUrls===false &&
    !w.domains?.length && !w.triggers?.length);
  const b=w.env;
  check(b?.AUTH_DB?.type==="d1" && b.AUTH_DB.id===d1 &&
    b.HYPERDRIVE?.type==="hyperdrive" && b.HYPERDRIVE.id===hd &&
    b.BETTER_AUTH_URL?.type==="text" && b.BETTER_AUTH_URL.value===stagingOrigin &&
    runtimeKeys.every(key=>b[key]?.type==="secret"));
}

export function validateOutput(context:any,w:any) {
  check(context.buildContext.mode==="staging-private" && context.buildContext.isPreview===false);
  check(w.name===worker && w.workersDev===false && w.previewUrls===false &&
    w.triggers.length===0 && !w.domains?.length && !w.routes?.length &&
    w.observability.logs.enabled===false && w.observability.traces.enabled===false &&
    Object.keys(w.exports).join()==="UserState" && w.env.AUTH_DB.id===d1 &&
    w.env.HYPERDRIVE.id===hd && w.env.BETTER_AUTH_URL.value===stagingOrigin &&
    w.env.QUEUE_NAME_PREFIX.value===worker && w.env.USER_STATE.worker===worker &&
    Object.keys(w.env).length===8 && runtimeKeys.every(k=>w.env[k].type==="secret"));
}

export function initialSecrets(raw?:string) {
  const mail=mailConfig(raw);
  check(mail && new Set(mail.recipients).size===2 && mail.recipients.length===2);
  return {
    BETTER_AUTH_SECRET:randomBytes(48).toString("base64url"),
    REQUEST_STATE_HMAC_SECRET:randomBytes(48).toString("base64url"),
    STAGING_MAIL:JSON.stringify(mail),
  };
}

function cf(...args:string[]) {
  const env:NodeJS.ProcessEnv={CI:"true",CF_TELEMETRY_DISABLED:"1"};
  for (const key of ["PATH","SystemRoot","HOME","USERPROFILE","TEMP","TMP","APPDATA","LOCALAPPDATA",
    "STOCKROOM_WORKERS_DEV_SUBDOMAIN","CLOUDFLARE_ACCOUNT_ID","CLOUDFLARE_API_TOKEN"]) {
    if (args[0]==="build" && key==="CLOUDFLARE_API_TOKEN") continue;
    env[key]=process.env[key];
  }
  const result=spawnSync(process.execPath,["node_modules/cf/bin/cf",...args],{env,stdio:"ignore"});
  check(result.status===0);
}

async function run() {
  const e=process.env;
  const action=process.argv[2];
  check(!e.CI && !e.GITHUB_ACTIONS && process.argv.length===3 &&
    ["preflight","provision","inspect-private"].includes(action));
  const get=accountReader(e);
  const zones=e.STAGING_ZONE_IDS??"";
  await privateConfig();
  if (action==="inspect-private") return inspect(get,"private",zones);
  const target=resolveMigrationTarget(["--staging","--confirm-endpoint",endpoint],{
    processEnv:e,devVars:{},ownerVars:{},testVars:{},
  });
  const url=new URL(target.url);
  check(url.hostname===endpoint && (!url.port || url.port==="5432") &&
    url.password && [...url.searchParams.keys()].every(k=>["sslmode","channel_binding"].includes(k)) &&
    ["require","verify-full"].includes(url.searchParams.get("sslmode")??""));
  await inspect(get,"absent",zones);
  await withDirectPgClient(target.url,async client=>{
    const {rows}=await client.query("SELECT current_database() AS db, current_user AS role");
    check(rows[0]?.db==="neondb" && rows[0].role==="neondb_owner" && !await hasTestBranchMarker(client));
    if (action==="preflight") return;
    check(e.CONFIRM_PRIVATE_SETUP===worker);
    const secrets=initialSecrets(e.STAGING_MAIL);
    console.log("Building private staging Worker");
    cf("build","--mode","staging-private");
    await inspect(get,"absent",zones);
    console.log("Applying guarded staging migrations");
    await executeGuardedMigrations(client,target,resolve("db/migrations"));
    cf("d1","migrations","apply",d1,"--dir","migrations","--mode","staging-private");
    await inspect(get,"absent",zones);
    console.log("Creating private Worker and verifying isolation");
    const directory=mkdtempSync(resolve(tmpdir(),"step21-private-"));
    const file=resolve(directory,"initial.json");
    try {
      writeFileSync(file,JSON.stringify(secrets),{flag:"wx",mode:0o600});
      const root=resolve(".cloudflare/output/v1");
      validateOutput(JSON.parse(readFileSync(resolve(root,"config.json"),"utf8")),
        JSON.parse(readFileSync(resolve(root,"workers/default/worker.config.json"),"utf8")));
      cf("deploy","--mode","staging-private","--prebuilt","--no-provision","--secrets-file",file,
        "--message","Step 21 isolated staging setup");
    } finally {
      try { unlinkSync(file); } finally { rmdirSync(directory); }
    }
    console.log("Private version",await inspect(get,"private",zones));
  },{forWorkersRuntime:false});
}

if(import.meta.main) run().then(version=>console.log("Staging operation passed.",version??""),()=>{
  console.error("Staging stopped. Check the last phase and inspect isolation before retrying.");
  process.exitCode=1;
});
