import {execFileSync} from "node:child_process";
import {existsSync,mkdtempSync,readFileSync,rmSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {resolve} from "node:path";
import {check,continuity,productionTarget as target,snapshot,validId,type Snapshot} from "./staging-guard.ts";
import {privateConfig,validateOutput} from "./staging-setup.ts";
import {productionReceipt} from "./production-release.ts";

const mode="production-private";
export async function denied(transport=fetch) {
  const r=await transport(target.origin+"/health",{
    redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000),
  });
  check([403,404].includes(r.status) && r.headers.has("cf-ray") &&
    r.headers.get("server")?.toLowerCase()==="cloudflare" && !r.headers.has("location"));
  await r.body?.cancel();
}

type Operator = {
  source:()=>void;
  inspect:(legacy:boolean)=>Promise<Snapshot>;
  denial:()=>Promise<void>;
  build:()=>Promise<void>;
  manifest:()=>void;
  upload:()=>string;
};

// Only a private UserState-only predecessor qualifies. Never retry an uncertain upload.
export async function upgrade(e:NodeJS.ProcessEnv,op:Operator){
  const sha=e.REVIEWED_SHA,version=e.PRODUCTION_PRIVATE_VERSION,user=e.PRODUCTION_USER_STATE_ID;
  check(!e.CI && !e.GITHUB_ACTIONS && !e.OWNER_DATABASE_URL && !e.PRODUCTION_MAIL && !e.STAGING_MAIL &&
    !e.BETTER_AUTH_SECRET && !e.REQUEST_STATE_HMAC_SECRET && !e.STOCKROOM_BOOTSTRAP_RELEASE &&
    sha && /^[a-f0-9]{40}$/.test(sha) && version && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(version) &&
    validId(user) && e.APPROVE_PRIVATE_UPGRADE===target.worker+"@"+sha+"@"+version);
  const old={version,user,kdf:"legacy"};
  op.source();
  continuity(old,await op.inspect(true),version,false);
  await op.denial();
  await op.build();
  op.manifest();
  op.source();
  await op.denial();
  continuity(old,await op.inspect(true),version,false);
  const expected=productionReceipt(op.upload(),version);
  const current=await op.inspect(false);
  continuity(old,current,expected,true);
  await op.denial();
  continuity(current,await op.inspect(false),expected,false);
  return current;
}

function operator(e:NodeJS.ProcessEnv):Operator{
  const clean:NodeJS.ProcessEnv={CI:"true",CF_TELEMETRY_DISABLED:"1"};
  for(const k of ["PATH","SystemRoot","HOME","USERPROFILE","TEMP","TMP","APPDATA","LOCALAPPDATA",
    "STOCKROOM_WORKERS_DEV_SUBDOMAIN","CLOUDFLARE_ACCOUNT_ID"]) clean[k]=e[k];
  const cli="node_modules/cf/bin/cf";
  return {
    source(){
      check(e.CLOUDFLARE_API_TOKEN?.trim() && !e.NODE_OPTIONS && !e.CLOUDFLARE_API_BASE_URL);
      const git=(...args:string[])=>execFileSync("git",args,{encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();
      check(git("rev-parse","HEAD")===e.REVIEWED_SHA && git("branch","--show-current")==="main" &&
        !git("status","--porcelain","--untracked-files=all") &&
        !readdirSync(".").some(f=>/^\.(env|dev\.vars)(\.|$)/.test(f) && !f.endsWith(".example")));
    },
    inspect:legacy=>snapshot(e,target,"private",legacy?{
      version:e.PRODUCTION_PRIVATE_VERSION!,user:e.PRODUCTION_USER_STATE_ID!,
    }:undefined),
    denial:()=>denied(),
    async build(){
      await privateConfig(target);
      for(const args of [["scripts/build-widgets.ts"],[cli,"build","--mode",mode]])
        execFileSync(process.execPath,args,{env:clean,stdio:"ignore"});
    },
    manifest(){
      const read=(file:string)=>JSON.parse(readFileSync(resolve(".cloudflare/output/v1",file),"utf8"));
      validateOutput(read("config.json"),read("workers/default/worker.config.json"),target);
    },
    upload(){
      const dir=mkdtempSync(resolve(tmpdir(),"stockroom-upgrade-"));
      try{
        const path=resolve(dir,"receipt.jsonl");
        check(!existsSync(path));
        execFileSync(process.execPath,[cli,"deploy","--prebuilt","--no-provision","--mode",mode,
          "--message","Step 21 private "+e.REVIEWED_SHA],{stdio:"ignore",
          env:{...clean,CLOUDFLARE_API_TOKEN:e.CLOUDFLARE_API_TOKEN,WRANGLER_OUTPUT_FILE_PATH:path}});
        return readFileSync(path,"utf8");
      }finally{rmSync(dir,{recursive:true,force:true});}
    },
  };
}

if(import.meta.main){
  try{
    check(process.argv.length===2);
    console.log("Verified private version and namespace IDs",await upgrade(process.env,operator(process.env)));
  }catch{
    console.error("Upgrade stopped. Treat upload as uncertain. Inspect isolation, version and namespaces before any further action.");
    process.exitCode=1;
  }
}
