import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {parse as parseYaml} from "yaml";
import {deploymentReceipt} from "../scripts/production-release.ts";
import {continuity} from "../scripts/staging-guard.ts";
import {denied,upgrade} from "../scripts/upgrade-private.ts";
import {productionBase} from "../scripts/production-release.ts";
import {productionTarget as prod,stagingTarget,type Target} from "../scripts/staging-guard.ts";
import {onboard,withOperatorRelay} from "../scripts/staging-onboard.ts";
import relay from "../operator/relay.ts";
import {it,expect,vi,afterEach} from "vitest";
import {signJWT} from "better-auth/crypto";
import {resolve} from "node:path";
import {loadAndParseConfig} from "@cloudflare/config";
import {stagingOrigin,mailConfig,sendStagingVerification} from "../src/auth/staging-mail.ts";
import {releaseAccountId} from "../scripts/deployment-target.ts";
import {worker,hd,d1,endpoint,runtimeKeys,inspect,accountReader,installed} from "../scripts/staging-guard.ts";
import {privateConfig,initialSecrets,validateOutput} from "../scripts/staging-setup.ts";
import {loadWorkerConfigProjection} from "./worker-config.ts";

afterEach(()=>vi.unstubAllEnvs());
const env={CLOUDFLARE_ACCOUNT_ID:releaseAccountId,CLOUDFLARE_API_TOKEN:"fixture",STOCKROOM_WORKERS_DEV_SUBDOMAIN:"foodninja2069"};
const script="/workers/scripts/"+worker;
const email="reader@example.org";
const mail={sender:"mail@example.org",apiKey:"xkeysib-"+"a".repeat(24),recipients:[email,"manager@example.org"]};
const config=JSON.stringify(mail);
function inventory(present=false,target:Target=stagingTarget) {
  const {worker,d1,hd,runtimeKeys,endpoint}=target;
  const script="/workers/scripts/"+worker;
  const data:Record<string,any>={
    "/workers/durable_objects/namespaces":["UserState","PasswordKdf"].map((cls,i)=>({id:String(i+1).repeat(32),class:cls,script:worker,use_sqlite:true})),
    "/workers/subdomain":{subdomain:"foodninja2069"},
    ["/d1/database/"+d1]:{uuid:d1,name:worker+"-auth"},
    ["/hyperdrive/configs/"+hd]:{id:hd,origin:{host:endpoint,user:"stockroom_app",database:"neondb",port:5432,scheme:"postgres"},caching:{disabled:true}},
    "/workers/domains":[],["/zones?account.id="+releaseAccountId]:[],
    "/queues":["","-dlq"].map(s=>({queue_name:worker+"-csv-imports"+s,consumers_total_count:0})),
    "/workers/scripts":present?[{id:worker}]:[],
    [script+"/subdomain"]:present?{enabled:false,previews_enabled:false}:null,
    [script+"/deployments"]:{deployments:[{versions:[{percentage:100,version_id:crypto.randomUUID()}]}]},
    [script+"/schedules"]:{schedules:[]},
    [script+"/settings"]:{bindings:[{name:"AUTH_DB",type:"d1",database_id:d1},{name:"HYPERDRIVE",type:"hyperdrive",id:hd},
      {type:"plain_text",name:"QUEUE_NAME_PREFIX",text:worker},{type:"plain_text",name:"BETTER_AUTH_URL",text:target.origin},
      {name:"USER_STATE",type:"durable_object_namespace",class_name:"UserState"},
      {name:"PASSWORD_KDF",type:"durable_object_namespace",class_name:"PasswordKdf"},
      ...runtimeKeys.map(name=>({type:"secret_text",name}))]},
  };
  const id=data[script+"/deployments"].deployments[0].versions[0].version_id;
  data[script+"/versions/"+id]={id,resources:{bindings:data[script+"/settings"].bindings.map((b:any)=>
    b.type==="durable_object_namespace"?{...b,namespace_id:b.class_name==="UserState"?"1".repeat(32):"2".repeat(32)}:{...b})}};
  return {data,get:async(path:string)=>data[path]};
}

it("requires the account, credentials and a complete inventory",async()=>{
  expect(()=>accountReader({...env,CLOUDFLARE_ACCOUNT_ID:"wrong"})).toThrow();
  expect(()=>accountReader({...env,CLOUDFLARE_API_TOKEN:""})).toThrow();
  const get=accountReader(env,async(url,init)=>{
    expect(String(url)).toBe("https://api.cloudflare.com/client/v4/accounts/"+releaseAccountId+"/workers/scripts");
    expect(init?.redirect).toBe("error");
    return Response.json({success:true,result:[],result_info:{total_pages:2}});
  });
  await expect(get("/workers/scripts")).rejects.toThrow();
});
it("separates first creation from inspecting an interrupted upload",async()=>{
  await inspect(inventory().get,"absent","none");
  const {data,get}=inventory(true);
  await expect(inspect(get,"absent","none")).rejects.toThrow();
  await inspect(get,"private","none");
  data[script+"/deployments"].deployments[0].versions[0].percentage=50;
  await expect(inspect(get,"private","none")).rejects.toThrow();
  data[script+"/deployments"].deployments[0].versions[0].percentage=100;
  data[script+"/settings"].bindings.pop();
  await expect(inspect(get,"private","none")).rejects.toThrow();
  await expect(installed(get)).rejects.toThrow();
});
it.each(["host","d1","route","domain","preview","public","trigger","queue","zones"])("rejects %s drift",async key=>{
  const {get,data}=inventory(true);
  const zone="f".repeat(32);
  if(key==="host") data["/hyperdrive/configs/"+hd].origin.host="wrong";
  if(key==="d1") data["/d1/database/"+d1].uuid="wrong";
  if(key==="route"){
    data["/zones?account.id="+releaseAccountId]=[{id:zone,account:{id:releaseAccountId}}];
    data["/zones/"+zone+"/workers/routes"]=[{pattern:"example.org/*",script:worker}];
  }
  if(key==="domain") data["/workers/domains"]=[{service:worker}];
  if(key==="preview") data[script+"/subdomain"].previews_enabled=true;
  if(key==="public") data[script+"/subdomain"].enabled=true;
  if(key==="trigger") data[script+"/schedules"].schedules.push({});
  if(key==="queue") data["/queues"][1].consumers_total_count=1;
  await expect(inspect(get,"private",["route","zones"].includes(key)?zone:"none")).rejects.toThrow();
});

it("loads private and operator configuration without enabling public traffic",async()=>{
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN","foodninja2069");
  await privateConfig();
  const w=await loadWorkerConfigProjection("staging-private");
  expect(w.queueConsumers).toEqual([]);
  expect(Object.keys(w.workerExports)).toEqual(["UserState","PasswordKdf"]);
  const {config}=await loadAndParseConfig(resolve("operator/cloudflare.config.ts"),{mode:"development",isPreview:false});
  expect(config.worker?.env?.TARGET).toMatchObject({worker,dev:{remote:true}});
  const parsed=await loadAndParseConfig(resolve("cloudflare.config.ts"),{mode:"staging-private",isPreview:false});
  const ctx={buildContext:{mode:"staging-private",isPreview:false}};
  validateOutput(ctx,parsed.config.worker);
  expect(()=>validateOutput(ctx,{...parsed.config.worker,workersDev:true})).toThrow();
});
it("generates only separate runtime secrets and fails closed without opt-in",()=>{
  expect(mailConfig()).toBeNull();
  for (const recipients of [[email], [email,email], [...mail.recipients,"extra@example.org"]])
    expect(mailConfig(JSON.stringify({...mail,recipients}))).toBeNull();
  expect(mailConfig(JSON.stringify({...mail,apiKey:"re_"+"a".repeat(24)}))).toBeNull();
  expect(mailConfig(JSON.stringify({...mail,url:"https://wrong.invalid"}))).toBeNull();
  expect(()=>initialSecrets()).toThrow();
  const values=initialSecrets(config);
  expect(Object.keys(values)).toEqual(runtimeKeys);
  expect(values.BETTER_AUTH_SECRET).toHaveLength(64);
  expect(values.BETTER_AUTH_SECRET).not.toBe(values.REQUEST_STATE_HMAC_SECRET);
});

it("validates the signed recipient, destination, expiry and provider result",async()=>{
  const key="fixture".repeat(8);
  const make=async(seconds:number)=>stagingOrigin+"/api/auth/verify-email?token="+
    await signJWT({email,userId:"reader"},key,seconds)+"&callbackURL=%2Finvitations";
  const link=await make(900);
  const post=vi.fn(async(_url:unknown,_init?:RequestInit)=>Response.json({messageId:"<test@relay.example.org>"},{status:201}));
  const send=(url:string,to=email,id="reader",secret=key)=>sendStagingVerification(mail,to,id,url,secret,post);
  for(const bad of [await make(-1),await make(3600),link+"&token=x",link.replace(stagingOrigin,"https://bad.invalid"),link.replace("invitations","login")])
    expect(await send(bad)).toBe(false);
  expect(await send(link,mail.recipients[1])).toBe(false);
  expect(await send(link,email,"other")).toBe(false);
  expect(await send(link,email,"reader","wrong")).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(await send(link)).toBe(true);
  const [url,init]=post.mock.calls[0];
  expect(url).toBe("https://api.brevo.com/v3/smtp/email");
  expect(init?.redirect).toBe("manual");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("api-key")).toBe(mail.apiKey);
  expect(new Headers(init?.headers).has("authorization")).toBe(false);
  expect(JSON.parse(String(init?.body))).toEqual({
    sender:{email:mail.sender,name:"Stockroom"},to:[{email}],
    subject:"Verify your Stockroom staging email",textContent:expect.stringContaining(link),
  });
  for (const response of [
    Response.json({messageId:"fake"},{status:200}),
    Response.json({messageId:" "},{status:201}),
    Response.json({id:crypto.randomUUID()},{status:201}),
    new Response("invalid",{status:201}),
    new Response(null,{status:307,headers:{Location:"https://wrong.invalid"}}),
    new Response(null,{status:429}),
  ]) {
    post.mockResolvedValueOnce(response);
    expect(await send(link)).toBe(false);
  }
  post.mockResolvedValueOnce(new Response(null,{status:500}));
  expect(await send(link)).toBe(false);
  post.mockRejectedValueOnce(new Error("private provider error"));
  expect(await send(link)).toBe(false);
});

it("fails before private access without a password and blocks arbitrary relay destinations",async()=>{
  const send=vi.fn();
  await expect(onboard("signup-reader",{STOCKROOM_SMOKE_EMAIL:email},send)).rejects.toThrow();
  const target={TARGET:{fetch:send} as unknown as Fetcher};
  const request=(url:string)=>new Request("http://127.0.0.1:8791/relay",{
    method:"POST",body:JSON.stringify({url,method:"GET",headers:{}}),
  });
  expect((await relay.fetch(request("https://wrong.invalid/health"),target)).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(Response.json({worker}));
  const response=await relay.fetch(request(stagingOrigin+"/health"),target);
  expect(response.status).toBe(200);
  expect(send.mock.calls[0][0].headers.get("host")).toBe(new URL(stagingOrigin).host);
});
it("stops onboarding on delivery failure and rejects another mailbox's link before forwarding", async()=>{
  const values={STOCKROOM_SMOKE_EMAIL:email,STOCKROOM_SMOKE_PASSWORD:crypto.randomUUID()};
  const send=vi.fn().mockImplementation(async (url:string)=>url.endsWith("sign-in/email") ?
    Response.json({},{headers:{"set-cookie":"session=synthetic"}}) : new Response(null,{status:502}));
  await expect(onboard("send-reader",values,send)).rejects.toThrow();
  const link=stagingOrigin+"/api/auth/verify-email?token="+await signJWT({email:"other@example.org"},"synthetic",900)+"&callbackURL=%2Finvitations";
  await expect(onboard("verify-reader",{...values,STAGING_VERIFY_LINK:link},send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
});

function onboardingFixture(fault="",target:Target=stagingTarget) {
  const org="synthetic-company", warehouse=target.mode==="production"?"WH-PROD-SMOKE":"WH-SMOKE";
  const inputs={STOCKROOM_SMOKE_WAREHOUSE:warehouse,STOCKROOM_SMOKE_ORG:org,STAGING_MANAGER_EMAIL:"manager@example.org",
    STAGING_MANAGER_PASSWORD:crypto.randomUUID(),STOCKROOM_SMOKE_EMAIL:email,
    STOCKROOM_SMOKE_PASSWORD:crypto.randomUUID()};
  const paths:string[]=[],tools:string[]=[];
  let scope="",state="",challenge="",account="",sid="";
  const send=async(input:string|URL|Request,init?:RequestInit)=>{
    const url=new URL(String(input));
    expect(url.origin).toBe(target.origin);
    const path=url.pathname;
    paths.push(path);
    const reply=Response.json.bind(Response);
    const body=()=>JSON.parse(String(init?.body));
    if(path.endsWith("/register")) return reply({client_id:"fixture-client"});
    if(path.endsWith("/authorize")){
      scope=url.searchParams.get("scope")!;
      state=url.searchParams.get("state")!;
      challenge=url.searchParams.get("code_challenge")!;
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("resource")).toBe(target.origin+"/mcp");
      return new Response(null,{status:302,headers:{location:"/login?sig=fixture"}});
    }
    if(path.endsWith("/sign-in/email")){
      expect(body().oauth_query).toBe("sig=fixture");
      account=body().email;
      sid=crypto.randomUUID();
      return Response.json({url:"/consent?sig=fixture"},{headers:{"set-cookie":"session="+sid+"; HttpOnly"}});
    }
    if(path.endsWith("/set-active") || path.endsWith("/get-session") || path.endsWith("/consent"))
      expect(new Headers(init?.headers).get("cookie")).toBe("session="+sid);
    if(path.endsWith("/set-active")){
      expect(body()).toEqual({organizationId:org});
      return reply({});
    }
    if(path.endsWith("/get-session")) return reply({
      user:{id:account,email:fault==="user"?"other@example.org":account,emailVerified:fault!=="unverified"},
      session:{id:sid,userId:account,activeOrganizationId:fault==="org"?"other":org},
    });
    if(path.endsWith("/consent")){
      expect(body()).toEqual({accept:true,oauth_query:"sig=fixture"});
      if(fault==="deny") return new Response(null,{status:403});
      return reply({url:"https://chatgpt.com/connector_platform_oauth_redirect?code=fixture&state="+
        (fault==="state"?"different":state)});
    }
    const manager=account===inputs.STAGING_MANAGER_EMAIL;
    if(path.endsWith("/token")){
      const params=new URLSearchParams(String(init?.body));
      expect(params.get("resource")).toBe(target.origin+"/mcp");
      const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(params.get("code_verifier")!));
      expect(Buffer.from(digest).toString("base64url")).toBe(challenge);
      expect(scope).toBe(manager?"openid profile email stockroom:read stockroom:write stockroom:admin":"stockroom:read");
      const aud=manager?[target.origin+"/mcp",target.origin+"/api/auth/oauth2/userinfo"]:target.origin+"/mcp";
      return reply({access_token:await signJWT({sub:account,org_id:org,sid:fault==="session"?"other":sid,
        aud,scope:fault==="scope"?scope+" offline_access":scope},"synthetic",300)});
    }
    expect(path).toBe("/mcp");
    const {name}=body().params;
    tools.push(name);
    const result=(data:object)=>reply({id:1,result:{structuredContent:{organizationId:org,...data}}});
    if(name==="who_am_i") return result({userId:fault==="missing-id"?undefined:fault==="wrong-id"?"other":fault==="swap"?org:account,
      organizationId:fault==="swap"?account:fault==="missing-org"?undefined:fault==="wrong-org"?"other":org,organizationName:target.mode==="production"?"Step 21 Production Smoke":"Step 21 Synthetic Smoke",email:account,
      role:manager || fault==="admin"?"admin":"member"});
    if(name==="list_my_warehouses") return result({effectiveRole:fault==="role"?"supervisor":"staff",
      warehouses:[{code:warehouse,active:true,accessKind:"permanent",canWrite:fault==="write"}]});
    // Simulate a lost response. Never retry a potentially committed action.
    throw Error("uncertain mutation");
  };
  return {inputs,paths,tools,send};
}

it("uses one fresh login per manager or reader action and never replays failed writes",async()=>{
  const {inputs,paths,tools,send}=onboardingFixture();
  for(const action of ["staff","grant"]){
    await expect(onboard(action,inputs,send)).rejects.toThrow("uncertain mutation");
  }
  await onboard("check",inputs,send);
  expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(3);
  expect(paths.filter(p=>p.endsWith("/consent"))).toHaveLength(3);
  expect(tools).toEqual(["who_am_i","set_member_inventory_role","who_am_i","grant_warehouse_access",
    "who_am_i","list_my_warehouses"]);
});

it.each(["user","unverified","org","deny","state","session","scope","admin","role","write"])(
  "stops the pinned reader flow on %s",async fault=>{
    const {inputs,paths,tools,send}=onboardingFixture(fault);
    await expect(onboard("check",inputs,send)).rejects.toThrow();
    expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(1);
    if(["user","unverified","org"].includes(fault)) expect(paths).not.toContain("/api/auth/oauth2/consent");
    if(["deny","state"].includes(fault)) expect(paths).not.toContain("/api/auth/oauth2/token");
    if(!["admin","role","write"].includes(fault)) expect(tools).toEqual([]);
    else expect(tools).toEqual(fault==="admin"?["who_am_i"]:["who_am_i","list_my_warehouses"]);
  });

it.each(["success","listen failure","action failure"])("closes the operator relay once on %s",async phase=>{
  const server={
    listen:vi.fn(async()=>{if(phase==="listen failure") throw Error(phase);}),
    close:vi.fn(async()=>{}),
  };
  const action=vi.fn(async()=>{if(phase==="action failure") throw Error(phase);});
  const result=withOperatorRelay(server,action);
  if(phase==="success") await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toThrow(phase);
  expect(action).toHaveBeenCalledTimes(phase==="listen failure"?0:1);
  expect(server.close).toHaveBeenCalledTimes(1);
});

it("pins the private production build, relay and separate mail configuration",async()=>{
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN","foodninja2069");
  vi.stubEnv("CONFIRM_PRIVATE_SETUP",prod.worker);
  await privateConfig(prod);
  const parsed=await loadAndParseConfig(resolve("cloudflare.config.ts"),{mode:"production-private",isPreview:false});
  const ctx={buildContext:{mode:"production-private",isPreview:false}};
  validateOutput(ctx,parsed.config.worker,prod);
  expect(()=>validateOutput(ctx,parsed.config.worker)).toThrow();
  const local=await loadAndParseConfig(resolve("operator/cloudflare.config.ts"),{mode:"development",isPreview:false});
  expect(local.config.worker?.env?.TARGET).toMatchObject({worker:prod.worker,dev:{remote:true}});
  expect(Object.keys(initialSecrets(config,prod))).toEqual(prod.runtimeKeys);
  const extra=JSON.stringify({...mail,recipients:[...mail.recipients,"buyer@example.org"]});
  expect(mailConfig(extra,prod.origin)?.recipients).toHaveLength(3);
  expect(mailConfig(extra)).toBeNull();
  expect(()=>initialSecrets(extra,prod)).toThrow();
});
it("blocks accidental production creation, interrupted secret upload and staging resources",async()=>{
  await inspect(inventory(false,prod).get,"absent","none",prod);
  const {data,get}=inventory(true,prod);
  const root="/workers/scripts/"+prod.worker;
  await expect(inspect(get,"absent","none",prod)).rejects.toThrow();
  await expect(inspect(inventory(true).get,"private","none",prod)).rejects.toThrow();
  await inspect(get,"private","none",prod);
  data[root+"/settings"].bindings.at(-1).name="STAGING_MAIL";
  await expect(inspect(get,"private","none",prod)).rejects.toThrow();
  data[root+"/settings"].bindings.pop();
  await expect(inspect(get,"private","none",prod)).rejects.toThrow();
});
it("requires exact production version or a public Worker with exclusive consumers",async()=>{
  const {data}=inventory(true,prod);
  const root="/workers/scripts/"+prod.worker;
  const version=data[root+"/deployments"].deployments[0].versions[0].version_id;
  const vars={...env,PRODUCTION_ZONE_IDS:"none",PRODUCTION_BASE_STATE:"private",PRODUCTION_PRIVATE_VERSION:version};
  const read:typeof fetch=async input=>Response.json({success:true,result:data[String(input).replace("https://api.cloudflare.com/client/v4","").replace("/accounts/"+releaseAccountId,"")]});
  expect(await productionBase(vars,read)).toBe(version);
  await expect(productionBase({...vars,PRODUCTION_PRIVATE_VERSION:crypto.randomUUID()},read)).rejects.toThrow();
  data[root+"/subdomain"].enabled=true;
  await expect(productionBase(vars,read)).rejects.toThrow();
  const live={...vars,PRODUCTION_BASE_STATE:"public",PRODUCTION_PRIVATE_VERSION:""};
  await expect(productionBase(live,read)).rejects.toThrow();
  for(const q of data["/queues"]){
    q.queue_id=crypto.randomUUID().replaceAll("-","");
    q.consumers_total_count=1;
    data["/queues/"+q.queue_id+"/consumers"]=[{type:"worker",script_name:prod.worker}];
  }
  expect(await productionBase(live,read)).toBe(version);
  const list=data["/queues/"+data["/queues"][0].queue_id+"/consumers"];
  for(const key of ["service","script"]){
    list[0]={type:"worker",[key]:prod.worker};
    expect(await productionBase(live,read)).toBe(version);
  }
  list[0].script_name=worker;
  await expect(productionBase(live,read)).rejects.toThrow();
});
it("never sends staging links or a wrong recipient through production",async()=>{
  const key="synthetic".repeat(6);
  const path="/api/auth/verify-email?token="+await signJWT({email,userId:"reader"},key,900)+"&callbackURL=%2Finvitations";
  const post=vi.fn(async()=>new Response(null,{status:503}));
  const send=(origin:string,to=email)=>sendStagingVerification(mail,to,"reader",origin+path,key,post,prod.origin);
  expect(await send(stagingOrigin)).toBe(false);
  expect(await send(prod.origin,mail.recipients[1])).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(await send(prod.origin)).toBe(false);
  expect(post).toHaveBeenCalledOnce();
});

it.each(["","missing-id","wrong-id","swap","missing-org","wrong-org","unverified","org","scope","admin","role","write"])("gates private promotion on read-only production OAuth (%s)",async fault=>{
  const {inputs,send,tools}=onboardingFixture(fault,prod);
  const result=onboard("check",inputs,send,prod);
  if(fault) await expect(result).rejects.toThrow();
  else {
    await result;
    expect(tools).toEqual(["who_am_i","list_my_warehouses"]);
  }
  await expect(onboard("check",{...inputs,STOCKROOM_SMOKE_WAREHOUSE:"WH-SMOKE"},send,prod)).rejects.toThrow();
});

it("allows inspection of the previous private version but blocks promotion until both classes are local",async()=>{
  const {data,get}=inventory(true,prod);
  const settings=data["/workers/scripts/"+prod.worker+"/settings"];
  const [binding]=settings.bindings.splice(settings.bindings.findIndex((b:{name:string})=>b.name==="PASSWORD_KDF"),1);
  const rows=data["/workers/durable_objects/namespaces"];
  const removed=rows.pop();
  const legacy={version:data["/workers/scripts/"+prod.worker+"/deployments"].deployments[0].versions[0].version_id,user:rows[0].id};
  const metadata=data["/workers/scripts/"+prod.worker+"/versions/"+legacy.version].resources.bindings;
  const [entry]=metadata.splice(metadata.findIndex((b:any)=>b.name==="PASSWORD_KDF"),1);
  await inspect(get,"private","none",prod,legacy);
  metadata.push(entry);
  rows.push(removed);
  await expect(inspect(get,"private","none",prod)).rejects.toThrow();
  settings.bindings.push({...binding,script_name:worker});
  await expect(installed(get,prod)).rejects.toThrow();
  settings.bindings.pop();
  settings.bindings.push(binding);
  await installed(get,prod);
});
it("rejects private builds that lose UserState or substitute another KDF namespace",async()=>{
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN","foodninja2069");
  const ctx={buildContext:{mode:"production-private",isPreview:false}};
  const {config:{worker:w}}=await loadAndParseConfig(resolve("cloudflare.config.ts"),ctx.buildContext);
  for(const key of ["USER_STATE","PASSWORD_KDF"]){
    const changed={...w,env:{...w?.env,[key]:{...w?.env?.[key],worker}}};
    expect(()=>validateOutput(ctx,changed,prod)).toThrow();
  }
});

it.each(["staging","production"])("captures %s before migration and brackets authenticated smoke without API credentials",mode=>{
  const steps=parseYaml(readFileSync("../.github/workflows/step-21-ci.yml","utf8")).jobs[mode].steps;
  const index=(id:string)=>steps.findIndex((s:any)=>s.id===id);
  const deploy=index(mode+"_deploy"),base=index("base"),post=index("public_state");
  const migration=steps.findIndex((s:any)=>s.run?.includes("d1 migrations apply"));
  expect(base).toBeGreaterThan(0);
  expect(migration).toBeGreaterThan(base);
  expect(deploy).toBeGreaterThan(migration);
  expect(steps[deploy].env.RELEASE_BASE).toContain("steps.base.outputs.snapshot");
  expect(post).toBe(deploy+1);
  expect(steps[post+1].run).toBe("npm run smoke -- "+mode);
  expect(steps[post+1].env).not.toHaveProperty("CLOUDFLARE_API_TOKEN");
  for(const i of [post,post+2]){
    expect(steps[i].env.RELEASE_VERSION).toContain("steps."+mode+"_deploy.outputs.version");
    expect(steps[i].env.RELEASE_PHASE).toBe(i===post?"before-smoke":"after-smoke");
    expect(steps[i].run).toContain("postflight");
  }
  expect(steps[post+2].env.RELEASE_PUBLIC).toContain("steps.public_state.outputs.snapshot");
});
it("requires one fresh staging receipt and stable identities through smoke",()=>{
  const version=crypto.randomUUID(),next=crypto.randomUUID();
  const record={type:"deploy",version:1,worker_name:worker,worker_name_overridden:false,version_id:next};
  const line=JSON.stringify(record);
  expect(deploymentReceipt(line,version,stagingTarget)).toBe(next);
  for(const bad of ["",line.replace("{",'{"version_id":"bad",'),line+"\n"+line,"{}",line.replace(next,version),line.replace(next,"invalid"),line.replace(worker,prod.worker)])
    expect(()=>deploymentReceipt(bad,version,stagingTarget)).toThrow();
  const old={version,user:"a".repeat(32),kdf:"b".repeat(32)};
  const current={...old,version:next};
  continuity(old,current,next,true);
  for(const change of [{version:crypto.randomUUID()},{kdf:""},{kdf:"a".repeat(32)},{user:"c".repeat(32)}]){
    expect(()=>continuity(old,{...current,...change},next,true)).toThrow();
    expect(()=>continuity(current,{...current,...change},next,false)).toThrow();
  }
});
it.each(["missing","same","empty","foreign","storage","duplicate","unexpected","transfer","state","lost","rename","deletion","split","disagree"])("rejects %s in provider evidence",async fault=>{
  const {data,get}=inventory(true);
  const rows=data["/workers/durable_objects/namespaces"],bindings=data[script+"/settings"].bindings;
  const versions=data[script+"/deployments"].deployments[0].versions;
  switch(fault){
    case "missing": rows.shift();break;
    case "same": rows[1].id=rows[0].id;break;
    case "empty": rows[1].id="";break;
    case "foreign": rows[0].script=prod.worker;break;
    case "storage": rows[0].use_sqlite=false;break;
    case "duplicate": bindings.push(bindings[0]);break;
    case "unexpected": bindings.push({name:"QUEUE",type:"queue"});break;
    case "transfer": rows[0].transferFrom="other";break;
    case "state": rows[0].state="expecting-transfer";break;
    case "lost": delete rows[0].id;break;
    case "rename": rows[1].class="Other";break;
    case "deletion": rows[1].deleted=true;break;
    case "split": versions.push(versions[0]);break;
    case "disagree": bindings.find((b:any)=>b.name==="USER_STATE").namespace_id=rows[1].id;
  }
  await expect(inspect(get,"private","none")).rejects.toThrow();
});
it.each([{state:"expecting-transfer"},{transferFrom:"another"},{state:"unknown"},{storage:"kv"},
  {deleted:true},{renamedFrom:"other"}])("refuses unsafe class declarations %j",async change=>{
  vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN","foodninja2069");
  const ctx={buildContext:{mode:"production-private",isPreview:false}};
  const {config:{worker:w}}=await loadAndParseConfig(resolve("cloudflare.config.ts"),ctx.buildContext);
  for(const cls of ["PasswordKdf","UserState"]){
    const changed={...w,exports:{...w?.exports,[cls]:{...w?.exports?.[cls],...change}}};
    expect(()=>validateOutput(ctx,changed,prod)).toThrow();
  }
});
it.each(["ok","approval","dirty","manifest","drift","receipt","public","replaced","namespace","late"])("private upgrade stops safely on %s",async fault=>{
  const version=crypto.randomUUID(),user="1".repeat(32),sha="a".repeat(40);
  const old={version,user,kdf:"legacy"},next={version:crypto.randomUUID(),user,kdf:"2".repeat(32)};
  const e={REVIEWED_SHA:sha,PRODUCTION_PRIVATE_VERSION:version,PRODUCTION_USER_STATE_ID:user,
    APPROVE_PRIVATE_UPGRADE:fault==="approval"?"":prod.worker+"@"+sha+"@"+version};
  let reads=0,probes=0;
  const upload=vi.fn(()=>fault==="receipt"?"":JSON.stringify({type:"deploy",version:1,worker_name:prod.worker,
    worker_name_overridden:false,version_id:next.version}));
  const op={
    upload,source(){if(fault==="dirty")throw Error()},manifest(){if(fault==="manifest")throw Error()},
    build:async()=>{},
    denial:async()=>{probes++;if(fault==="public" || fault==="late" && probes===3)throw Error()},
    inspect:async(legacy:boolean)=>{
      reads++;
      if(fault==="drift" && reads===2)return next;
      if(!legacy && fault==="namespace")return {...next,user:"3".repeat(32)};
      if(fault==="replaced" && reads===4)return {...next,version:crypto.randomUUID()};
      return legacy?old:next;
    },
  };
  if(fault==="ok")expect(await upgrade(e,op)).toEqual(next);
  else await expect(upgrade(e,op)).rejects.toThrow();
  expect(upload).toHaveBeenCalledTimes(["ok","receipt","late","replaced","namespace"].includes(fault)?1:0);
});
it("requires explicit external Cloudflare denial, never a network failure",async()=>{
  const headers={"cf-ray":"test",server:"cloudflare"};
  await denied(async()=>new Response(null,{status:404,headers}));
  for(const status of [200,301,500])await expect(denied(async()=>new Response(null,{status,headers}))).rejects.toThrow();
  await expect(denied(async()=>new Response(null,{status:404}))).rejects.toThrow();
  await expect(denied(async()=>{throw Error()})).rejects.toThrow();
});

it.each([{namespace_id:undefined},{namespace_id:""},{namespace_id:"5".repeat(32)},{script_name:prod.worker},
  {class_name:"PasswordKdf"},{state:"unknown"},{transferFrom:"Other"}])("requires authoritative active version evidence %j",async change=>{
  const {data,get}=inventory(true);
  const version=data[script+"/deployments"].deployments[0].versions[0].version_id;
  const metadata=data[script+"/versions/"+version].resources.bindings;
  Object.assign(metadata.find((b:any)=>b.name==="USER_STATE"),change);
  await expect(inspect(get,"private","none")).rejects.toThrow();
});

it.each(["success","authentication failure","close failure"])(
  "finishes the private CLI with a lingering handle after %s", phase=>{
    const result=spawnSync(process.execPath,["--input-type=module","-e",`
      import {runOperatorCli,withOperatorRelay} from "./scripts/staging-onboard.ts";
      const phase=${JSON.stringify(phase)};
      // Model a remote binding that keeps the event loop alive after Vite closes.
      setInterval(()=>{},60000);
      const server={
        async listen(){},
        async close(){
          await new Promise(resolve=>setTimeout(resolve,20));
          console.log("relay closed");
          if(phase==="close failure") throw Error("sensitive detail");
        }
      };
      await runOperatorCli(withOperatorRelay(server,async()=>{
        if(phase==="authentication failure") throw Error("sensitive detail");
      }),"production");
    `],{encoding:"utf8",timeout:5000});
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(phase==="success"?0:1);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(phase==="success"
      ?["relay closed","Private check complete."]:["relay closed"]);
    expect(result.stderr).not.toContain("sensitive detail");
    if(phase!=="success") expect(result.stderr).toContain("Private production step stopped");
  },10000,
);
