import {randomBytes} from "node:crypto";
import {resolve} from "node:path";
import {createInterface} from "node:readline/promises";
import {verificationToken} from "../src/auth/staging-mail.ts";
import {accountReader,check,inspect,stagingTarget,type Target} from "./staging-guard.ts";
import {extractCookies,mintReadOnlySmokeToken,privateManagerSession,type SmokeFetch} from "./smoke-auth.ts";
import {readMcpResponse} from "./mcp-release-checks.ts";
import {mcpRequest} from "./smoke.ts";

const operations=["signup-manager","signup-reader","send-manager","send-reader","verify-manager",
  "verify-reader","identify","warehouse","invite","accept","staff","grant","check"];

export async function onboard(action:string,e:NodeJS.ProcessEnv,send:SmokeFetch,t:Target=stagingTarget) {
  const {origin,mode}=t;
  const prefix=mode.toUpperCase();
  const company=mode==="production"?"Step 21 Production Smoke":"Step 21 Synthetic Smoke";
  const warehouse=mode==="production"?"WH-PROD-SMOKE":"WH-SMOKE";
  if(mode==="production" && action==="check") check(e.STOCKROOM_SMOKE_WAREHOUSE===warehouse);
  const invitationId=e[prefix+"_INVITATION_ID"];
  check(operations.includes(action));
  const reader=action.endsWith("-reader") || action==="accept" || action==="check";
  const email=reader ? e.STOCKROOM_SMOKE_EMAIL : e[prefix+"_MANAGER_EMAIL"];
  const password=reader ? e.STOCKROOM_SMOKE_PASSWORD : e[prefix+"_MANAGER_PASSWORD"];
  const org=e.STOCKROOM_SMOKE_ORG;
  check(email && email===email.toLowerCase() && password && password.length>=20 &&
    e.STOCKROOM_SMOKE_EMAIL!==e[prefix+"_MANAGER_EMAIL"]);
  const json=async (path:string,body?:unknown,cookie="")=>{
    const response=await send(origin+path,{
      method:body?"POST":"GET",headers:{Origin:origin,Accept:"application/json",
        "Content-Type":"application/json",Cookie:cookie},
      body:body?JSON.stringify(body):undefined,
    });
    check(response.ok);
    return response;
  };
  const auth="/api/auth/";
  if(action.startsWith("signup-")){
    await json(auth+"sign-up/email",{email,password,name:reader?"Synthetic Reader":"Synthetic Manager",
      companyName:reader?"Reader Personal":company});
    return;
  }
  // Only non-OAuth actions need a standalone password session.
  if(action.startsWith("send-") || action.startsWith("verify-") || action==="accept"){
    const session=await json(auth+"sign-in/email",{email,password});
    const cookie=extractCookies(session);
    check(cookie);
    if(action.startsWith("send-")){
      await json(auth+"send-verification-email",{},cookie);
      return;
    }
    if(action.startsWith("verify-")){
      const link=e[prefix+"_VERIFY_LINK"]??"";
      const token=verificationToken(link,origin);
      const claims=JSON.parse(Buffer.from(token.split(".")[1],"base64url").toString());
      check(claims.email===email && claims.exp>Date.now()/1000);
      const result=await send(link,{headers:{Cookie:cookie}});
      check(result.status===302 && new URL(result.headers.get("location")??"",origin).href===origin+"/invitations");
    }
    const {user}=await (await json(auth+"get-session",undefined,cookie)).json() as any;
    check(user.email===email && user.emailVerified===true);
    if(action.startsWith("verify-")) return;
    check(org && /^[\w-]{1,100}$/.test(org));
    check(invitationId && /^[\w-]{1,128}$/.test(invitationId));
    const page=await (await json("/invitations?id="+invitationId,undefined,cookie)).text();
    check(page.includes("<strong>Company:</strong> "+company+"</div>") &&
      page.includes("Role: member") && page.includes('name="invitationId" value="'+invitationId+'"'));
    const result=await (await json("/invitations/accept",{invitationId:invitationId},cookie)).json() as any;
    check(result.ok===true && result.organizationId===org && result.role==="member");
    return;
  }
  if(action!=="identify" || org) check(org && /^[\w-]{1,100}$/.test(org));
  const login={origin,email,password,organizationId:org,fetchFn:send};
  const {accessToken:token,identity}=reader ? await mintReadOnlySmokeToken(login) : await privateManagerSession(login,mode);
  async function tool(name:string,args:Record<string,unknown>={}) {
    const response=await mcpRequest(origin+"/mcp","tools/call",{name,arguments:args},token,send);
    check(response.ok);
    const payload=await readMcpResponse(response,1) as any;
    check(payload.id===1 && !payload.error && !payload.result.isError && payload.result.structuredContent);
    return payload.result.structuredContent;
  }
  const id=await tool("who_am_i");
  check(identity.userId && id.userId===identity.userId && id.organizationId===identity.organizationId &&
    id.organizationName===company && id.email===email && id.role===(reader?"member":"admin") &&
    /^[\w-]{1,100}$/.test(id.organizationId));
  if(action==="identify"){
    check(!org || id.organizationId===org);
    return console.log("STOCKROOM_SMOKE_ORG",id.organizationId);
  }
  check(id.organizationId===org);
  if(reader){
    const list=await tool("list_my_warehouses");
    const w=list.warehouses[0];
    check(list.organizationId===org && list.effectiveRole==="staff" && list.warehouses.length===1 &&
      w.code===warehouse && w.canWrite===false && w.active===true && w.accessKind==="permanent");
    return;
  }
  const memberEmail=e.STOCKROOM_SMOKE_EMAIL;
  check(memberEmail && memberEmail===memberEmail.toLowerCase());
  const tasks:Record<string,[string,Record<string,unknown>]> = {
    warehouse:["create_warehouse",{code:warehouse,name:"Synthetic Smoke Warehouse"}],
    invite:["invite_member",{email:memberEmail,role:"member"}],
    staff:["set_member_inventory_role",{memberEmail,role:"staff"}],
    grant:["grant_warehouse_access",{memberEmail,warehouseCode:warehouse,accessKind:"permanent",canWrite:false}],
  };
  const [name,args]=tasks[action];
  let result=await tool(name,args);
  if(result.status==="confirmation_required"){
    check(result.organizationId===org && process.stdin.isTTY && typeof result.confirmationToken==="string" &&
      result.typedValue===(action==="staff"?memberEmail:warehouse));
    console.log("Review",name,"in",org,JSON.stringify(args));
    const prompt=createInterface({input:process.stdin,output:process.stdout});
    try {
      const confirmation=await prompt.question("Confirm "+action+" for the pinned company. Type the "+
        (result.typedValue===warehouse?"warehouse code":"reader address")+" > ");
      check(confirmation===result.typedValue);
      result=await tool(name,{...args,confirmation,confirmationToken:result.confirmationToken});
    } finally {prompt.close();}
  }
  check(result.status!=="confirmation_required" && result.organizationId===org);
  if(action==="warehouse") check(result.code===warehouse);
  if(action==="staff") check(result.role==="staff" && result.memberEmail===memberEmail);
  if(action==="grant") check(result.warehouseCode===warehouse && result.memberEmail===memberEmail && result.canWrite===false && result.accessKind==="permanent");
  if(action==="invite"){
    check(result.email===memberEmail && result.role==="member" && result.status==="pending");
    check(typeof result.invitationId==="string" && /^[\w-]{1,128}$/.test(result.invitationId));
    console.log(prefix+"_INVITATION_ID",result.invitationId);
  }
}

// A single short-lived local dev server. No public listener or deployable application route.
export async function main(t:Target=stagingTarget,ciCheck=false){
  const {worker,origin,mode}=t;
  const prefix=mode.toUpperCase();
  const e={...process.env},action=process.argv[2];
  if(ciCheck) check(mode==="production" && action==="check" && e.GITHUB_ACTIONS==="true" &&
    !e.PRODUCTION_MANAGER_EMAIL && !e.PRODUCTION_MANAGER_PASSWORD);
  else check(!e.CI && !e.GITHUB_ACTIONS);
  check(!e.OWNER_DATABASE_URL && !e.STAGING_MAIL && !e.PRODUCTION_MAIL &&
    e.CONFIRM_PRIVATE_SETUP===worker && process.argv.length===3 && operations.includes(action));
  if(mode==="production" && !ciCheck) {
    check(!e.STOCKROOM_SMOKE_EMAIL && !e.STOCKROOM_SMOKE_PASSWORD && !e.STAGING_MANAGER_EMAIL &&
      !e.STAGING_PRIVATE_VERSION && e.PRODUCTION_READER_EMAIL && e.PRODUCTION_MANAGER_EMAIL);
    e.STOCKROOM_SMOKE_EMAIL=e.PRODUCTION_READER_EMAIL;
    if(e.PRODUCTION_READER_PASSWORD) e.STOCKROOM_SMOKE_PASSWORD=e.PRODUCTION_READER_PASSWORD;
  }
  // Vite needs the Cloudflare identity and target, never the onboarding credentials.
  for(const key of ["PRODUCTION_MANAGER_PASSWORD","PRODUCTION_READER_PASSWORD","STAGING_MANAGER_PASSWORD",
    "STOCKROOM_SMOKE_PASSWORD","PRODUCTION_VERIFY_LINK","STAGING_VERIFY_LINK"])
    delete process.env[key];
  const version=e[prefix+"_PRIVATE_VERSION"];
  check(version && version===await inspect(accountReader(e,fetch,t),"private",e[prefix+"_ZONE_IDS"]??"",t));
  const {createServer}=await import("vite");
  const {cloudflare}=await import("@cloudflare/vite-plugin");
  const capability=randomBytes(32).toString("hex");
  const server=await createServer({
    configFile:false,root:resolve("operator"),mode:"development",envDir:false,logLevel:"silent",
    server:{host:"127.0.0.1",port:8791,strictPort:true,cors:false,hmr:false},
    plugins:[{name:"local-operator-only",enforce:"pre",configureServer(server){
      server.middlewares.use((req,res,next)=>{
        if(req.url==="/relay" && req.method==="POST" && !req.headers.origin &&
          req.headers["x-operator"]===capability) {
          delete req.headers["x-operator"];
          next();
        } else {res.statusCode=403;res.end();}
      });
    }},cloudflare({remoteBindings:true,tunnel:false,inspectorPort:false})],
  });
  await withOperatorRelay(server, async()=>{
    const send:SmokeFetch=async(input,init={})=>{
      check(typeof input==="string" && new URL(input).origin===origin);
      const res=await fetch("http://127.0.0.1:8791/relay",{
        method:"POST",headers:{"X-Operator":capability,"Content-Type":"application/json"},
        redirect:"error",signal:AbortSignal.timeout(60000),
        body:JSON.stringify({url:input,headers:Object.fromEntries(new Headers(init.headers)),
          method:init.method??"GET",body:init.body}),
      });
      check(res.ok);
      const data=await res.json() as {body:string;status:number;headers:[string,string][]};
      return new Response(data.body||null,data);
    };
    const health=await (await send(origin+"/health")).json() as any;
    check(health.ok===true && health.worker===worker);
    await onboard(action,e,send,t);
  });
}

export async function withOperatorRelay(
  server: {listen(): Promise<unknown>; close(): Promise<void>},
  run: () => Promise<void>,
) {
  try {
    await server.listen();
    await run();
  } finally {
    await server.close();
  }
}
// The remote bindings plugin can keep Node alive even after server.close().
// Only the CLI owns process termination. Always wait for the action and cleanup.
export async function runOperatorCli(action:Promise<void>, mode:"staging"|"production"):Promise<never>{
  const production=mode==="production";
  try {
    await action;
    if(process.exitCode) throw Error("Operator failed");
    await new Promise<void>((resolve,reject)=>process.stdout.write(
      production?"Private check complete.\n":"Private step passed.\n",
      error=>error?reject(error):resolve(),
    ));
  } catch {
    const message=production?"Private production step stopped. Inspect state before retrying.":
      "Private step stopped. Inspect state before retrying.";
    process.exitCode=1;
    await new Promise<void>(resolve=>process.stderr.write(message+"\n",()=>resolve()));
    process.exit(1);
  }
  process.exit(0);
}

if(import.meta.main) await runOperatorCli(main(),"staging");
