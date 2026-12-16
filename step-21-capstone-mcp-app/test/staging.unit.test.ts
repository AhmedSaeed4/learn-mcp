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
      ...runtimeKeys.map(name=>({type:"secret_text",name}))]},
  };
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
  expect(Object.keys(w.workerExports)).toEqual(["UserState"]);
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
    if(name==="who_am_i") return result({organizationName:target.mode==="production"?"Step 21 Production Smoke":"Step 21 Synthetic Smoke",email:account,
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
  data["/queues/"+data["/queues"][0].queue_id+"/consumers"][0].script_name=worker;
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

it.each(["","unverified","org","scope","admin","role","write"])("gates private promotion on read-only production OAuth (%s)",async fault=>{
  const {inputs,send,tools}=onboardingFixture(fault,prod);
  const result=onboard("check",inputs,send,prod);
  if(fault) await expect(result).rejects.toThrow();
  else {
    await result;
    expect(tools).toEqual(["who_am_i","list_my_warehouses"]);
  }
  await expect(onboard("check",{...inputs,STOCKROOM_SMOKE_WAREHOUSE:"WH-SMOKE"},send,prod)).rejects.toThrow();
});
