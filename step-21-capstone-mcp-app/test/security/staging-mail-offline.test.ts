import {createAuth} from "../../src/auth/better-auth";
import {passwordHooks} from "../../src/auth/password-rpc";
import {hashPassword,verifyPassword} from "better-auth/crypto";
import {BASE_URL,signUpAndIssueToken} from "./helpers";
import {mintReadOnlySmokeToken,privateManagerLogin} from "../../scripts/smoke-auth";
import {readMcpResponse} from "../../scripts/mcp-release-checks";
import {mcpRequest} from "../../scripts/smoke";
import {env} from "cloudflare:workers";
import {createExecutionContext,runInDurableObject} from "cloudflare:test";
import {it,expect,vi,afterEach} from "vitest";
import {worker} from "../../src/index";
import {productionOrigin,stagingOrigin as origin} from "../../src/auth/staging-mail";

afterEach(()=>vi.unstubAllGlobals());

it.each([origin,productionOrigin])("on %s uses the actual signed link for the logged-in mailbox, limits resend and verifies through Better Auth",async(origin)=>{
  let email=origin===productionOrigin?"production@example.org":"manager@example.org";
  let link="";
  const provider=vi.fn(async (url:string,init:RequestInit)=>{
    if(url!=="https://api.brevo.com/v3/smtp/email") throw Error("Unexpected endpoint");
    new Request(url,init);
    const data=JSON.parse(String(init.body));
    if(data.to.length!==1 || data.to[0].email!==email) throw Error("Unexpected recipient");
    link=data.textContent.split("\n").at(-1);
    return Response.json({messageId:"<test@relay.example.org>"},{status:201});
  });
  vi.stubGlobal("fetch",provider);
  let hashes=0,checks=0;
  const PASSWORD_KDF={getByName(name:string){
    const stub=env.PASSWORD_KDF.getByName(name);
    return {
      available:()=>stub.available(),
      derive(value:string,end:number){ hashes++; return stub.derive(value,end); },
      matches(hash:string,value:string,end:number){ checks++; return stub.matches(hash,value,end); },
    };
  }} as unknown as Env["PASSWORD_KDF"];
  const mode=origin===productionOrigin?"production":"staging";
  const bindings={...env,PASSWORD_KDF,BETTER_AUTH_URL:origin,QUEUE_NAME_PREFIX:new URL(origin).hostname.split(".")[0],
    [origin===productionOrigin?"PRODUCTION_MAIL":"STAGING_MAIL"]:JSON.stringify({sender:"mail@example.org",recipients:[email,(origin===productionOrigin?"prod-reader@example.org":"reader@example.org")],apiKey:"xkeysib-"+"z".repeat(25)})};
  let cookie="";
  const call=(path:string,body?:unknown)=>worker.fetch!(
    new Request(origin+"/api/auth/"+path,{method:body?"POST":"GET",
      headers:{Cookie:cookie,Origin:origin,"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined
    }) as Request<unknown,IncomingRequestCfProperties>,bindings,createExecutionContext());
  const credentials={email,password:crypto.randomUUID()};
  expect((await call("sign-up/email",{...credentials,name:"Synthetic Reader",companyName:"Step 21 Synthetic Smoke"})).status).toBe(200);
  expect([hashes,checks]).toEqual([1,0]);
  const unknown=await call("sign-in/email",{...credentials,email:crypto.randomUUID()+"@example.org"});
  expect(unknown.status).toBe(401);
  expect([hashes,checks]).toEqual([2,0]);
  const badLogin=await call("sign-in/email",{...credentials,password:crypto.randomUUID()});
  expect(badLogin.status).toBe(401);
  expect(badLogin.headers.has("set-cookie")).toBe(false);
  expect([hashes,checks]).toEqual([2,1]);
  expect(await unknown.json()).toEqual(await badLogin.json());
  const login=await call("sign-in/email",credentials);
  expect([hashes,checks]).toEqual([2,2]);
  expect(login.status).toBe(200);
  cookie=login.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
  expect((await call("send-verification-email",{email:"wrong@example.org",callbackURL:"https://bad.invalid"})).status).toBe(200);
  expect((await call("send-verification-email",{})).status).toBe(429);
  expect(provider).toHaveBeenCalledTimes(1);
  const managerCookie=cookie;
  cookie="";
  expect((await call(link.slice((origin+"/api/auth/").length))).status).toBe(403);
  cookie=managerCookie;
  const verification=await call(link.slice((origin+"/api/auth/").length));
  expect(verification.status).toBe(302);
  expect(new URL(verification.headers.get("location")!,origin).href).toBe(origin+"/invitations");
  expect(await (await call("get-session")).json()).toMatchObject({user:{email,emailVerified:true}});
  expect(link.startsWith(origin+"/api/auth/verify-email?")).toBe(true);
  const paths:string[]=[];
  const transport=async(url:string | URL | Request,init?:RequestInit)=>{
    paths.push(new URL(String(url)).pathname);
    const headers=new Headers(init?.headers);
    headers.set("Host",new URL(origin).host);
    const before=checks;
    const out=await worker.fetch!(new Request(url,{...init,headers,redirect:"manual"}) as Request<unknown,IncomingRequestCfProperties>,
      bindings,createExecutionContext());
    expect(checks-before).toBe(new URL(String(url)).pathname.endsWith("/sign-in/email")?1:0);
    return out;
  };
  const loginInput={...credentials,origin,fetchFn:transport};
  await expect(privateManagerLogin({...loginInput,password:crypto.randomUUID()},mode)).rejects.toThrow("401");
  expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(1);
  expect(paths).not.toContain("/api/auth/oauth2/consent");
  paths.length=0;
  const token=await privateManagerLogin(loginInput,mode);
  expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(1);
  expect(paths.indexOf("/api/auth/get-session")).toBeGreaterThan(0);
  expect(paths.indexOf("/api/auth/oauth2/consent")).toBeGreaterThan(paths.indexOf("/api/auth/get-session"));
  const response=await mcpRequest(origin+"/mcp","tools/call",
    {name:"who_am_i",arguments:{}},token,transport);
  const who=await readMcpResponse(response,1) as any;
  expect([response.status,who.error?.code,!!who.result?.isError]).toEqual([200,undefined,false]);
  const manager=who.result?.structuredContent;
  expect(manager).toMatchObject({organizationName:"Step 21 Synthetic Smoke",role:"admin",email});
  email=(origin===productionOrigin?"prod-reader@example.org":"reader@example.org");
  const invite=await readMcpResponse(await mcpRequest(origin+"/mcp","tools/call",
    {name:"invite_member",arguments:{email,role:"member"}},token,transport),1) as any;
  const invitationId=invite.result?.structuredContent?.invitationId;
  expect(typeof invitationId).toBe("string");
  cookie="";
  const readerCredentials={email,password:crypto.randomUUID()};
  const signup=await call("sign-up/email",{...readerCredentials,name:"Synthetic Reader",companyName:"Personal"});
  expect(signup.status).toBe(200);
  cookie=signup.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
  const accept=()=>transport(origin+"/invitations/accept",{method:"POST",
    headers:{Origin:origin,Cookie:cookie,"Content-Type":"application/json"},body:JSON.stringify({invitationId})});
  expect((await accept()).status).toBe(403);
  expect((await call("send-verification-email",{})).status).toBe(200);
  const readerCookie=cookie;
  cookie=managerCookie;
  expect((await call(link.slice((origin+"/api/auth/").length))).status).toBe(403);
  cookie=readerCookie;
  expect((await call(link.slice((origin+"/api/auth/").length))).status).toBe(302);
  expect(await (await accept()).json()).toMatchObject({ok:true,organizationId:manager.organizationId,role:"member"});
  paths.length=0;
  await expect(mintReadOnlySmokeToken({...readerCredentials,origin,fetchFn:transport,
    organizationId:crypto.randomUUID()})).rejects.toThrow("Company selection failed");
  expect(paths).not.toContain("/api/auth/oauth2/consent");
  paths.length=0;
  // Node fetch sends Sec-Fetch-Mode: cors, so Better Auth returns a JSON redirect.
  const reader=await mintReadOnlySmokeToken({...readerCredentials,origin,organizationId:manager.organizationId,
    fetchFn: async (url, init) => {
      if (new URL(String(url)).pathname !== "/api/auth/oauth2/authorize") return transport(url, init);
      const headers = new Headers(init?.headers);
      headers.set("Sec-Fetch-Mode", "cors");
      const response = await transport(url, { ...init, headers });
      expect(response.status).toBe(200);
      return response;
    },
  });
  const member=await readMcpResponse(await mcpRequest(origin+"/mcp","tools/call",
    {name:"who_am_i",arguments:{}},reader.accessToken,transport),1) as any;
  expect(member.result?.structuredContent).toMatchObject({role:"member",email,organizationId:manager.organizationId});
  expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(1);
  expect(paths.filter(p=>p.endsWith("/consent"))).toHaveLength(1);
  expect(reader.identity.organizationId).toBe(manager.organizationId);
});

it("accepts an existing synthetic Better Auth scrypt hash and rejects a different password",async()=>{
  // Generated once with the installed @better-auth/utils Node implementation.
  const hash="90860b3c074cd65127563e97a65af8b5:a779ed7e0ead30b8f1d452ec9213a58345e14cc3a1d9499294b185405eac661996d65403cde0d614ffa7ad374c3f04854315b7382be45bf762d9930dd522087d";
  const rpc=passwordHooks(env);
  expect(await rpc.verify({hash,password:"synthetic-fixture-legacy-2026"})).toBe(true);
  expect(await rpc.verify({hash,password:"wrong-fixture-password"})).toBe(false);
  const unicode="synthetic-\u212b-\uff21-password";
  const normalized="synthetic-A\u030a-A-password";
  const fresh=await rpc.hash(unicode);
  expect(await verifyPassword({hash:fresh,password:normalized})).toBe(true);
  expect(await rpc.verify({hash:await hashPassword(normalized),password:unicode})).toBe(true);
  for(const malformed of ["",":","bad:key",hash+":suffix",hash.slice(1)])
    expect(await rpc.verify({hash:malformed,password:unicode})).toBe(false);
  expect(await verifyPassword({hash,password:"synthetic-fixture-legacy-2026"})).toBe(true);
  expect(await verifyPassword({hash,password:"wrong-fixture-password"})).toBe(false);
});

it("denies unverified inventory access even with a valid local OAuth session on hosted bindings",async()=>{
  const session=await signUpAndIssueToken({name:"Unverified",email:crypto.randomUUID()+"@example.org",companyName:"Unverified"});
  for(const QUEUE_NAME_PREFIX of ["learn-mcp-step-21-staging","learn-mcp-step-21"]){
    const result=await mcpRequest(BASE_URL+"/mcp","tools/list",{},session.accessToken,
      async(url,init)=>worker.fetch!(new Request(url,init) as Request<unknown,IncomingRequestCfProperties>,
        {...env,QUEUE_NAME_PREFIX},createExecutionContext()));
    expect(result.status).toBe(403);
    expect(await result.text()).toContain("Verify your email");
  }
});
it("refuses foreign MCP origins before CORS including OPTIONS and retains local Inspector access",async()=>{
  const send=(base:string,method:string,source?:string)=>worker.fetch!(
    new Request(base+"/mcp",{method,headers:source?{Origin:source}:{}}) as Request<unknown,IncomingRequestCfProperties>,
    {...env,BETTER_AUTH_URL:base},createExecutionContext());
  for(const method of ["POST","OPTIONS"]) for(const source of ["null","https://foreign.invalid","http://localhost:6274",origin+"/path"]){
    const res=await send(origin,method,source);
    expect(res.status).toBe(403);
    expect(res.headers.has("Access-Control-Allow-Origin")).toBe(false);
  }
  expect((await send(origin,"POST")).status).toBe(401);
  const allowed = await send(origin,"OPTIONS",origin);
  expect(allowed.status).toBe(200);
  expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect((await send("http://localhost:8787","OPTIONS","http://localhost:6274")).ok).toBe(true);
});

it("returns a generic service failure on missing or broken RPC and never retries",async()=>{
  let calls=0;
  const fail=async()=>{ calls++; throw Error("private-error-detail"); };
  const broken={getByName:()=>({available:async()=>true,matches:fail,derive:fail})} as unknown as Env["PASSWORD_KDF"];
  const credentials={email:crypto.randomUUID()+"@example.org",password:crypto.randomUUID()};
  const call=(path:string,namespace:Env["PASSWORD_KDF"])=>worker.fetch!(new Request(BASE_URL+"/api/auth/"+path,{
    method:"POST",headers:{Origin:BASE_URL,"Content-Type":"application/json"},
    body:JSON.stringify({...credentials,name:"Synthetic",companyName:"Fixture"}),
  }) as Request<unknown,IncomingRequestCfProperties>,{...env,PASSWORD_KDF:namespace},createExecutionContext());
  expect((await call("sign-up/email",env.PASSWORD_KDF)).status).toBe(200);
  for(const ns of [undefined as unknown as Env["PASSWORD_KDF"],broken]){
    const response=await call("sign-in/email",ns);
    expect(response.status).toBe(503);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await response.text()).not.toContain("private-error-detail");
  }
  expect(calls).toBe(1);
  await expect(passwordHooks({...env,PASSWORD_KDF:broken}).hash(credentials.password)).rejects.toThrow();
  expect(calls).toBe(2);
});

it("bounds concurrent work to fixed private lanes and recovers after contention",async()=>{
  const names=new Set<string>();
  const create=()=>passwordHooks({...env,PASSWORD_KDF:{getByName(name:string){
    names.add(name);
    return env.PASSWORD_KDF.getByName(name);
  }} as unknown as Env["PASSWORD_KDF"]});
  const rpc=create();
  const password=crypto.randomUUID();
  const hash=await rpc.hash(password);
  const results=await Promise.allSettled(Array.from({length:8},()=>create().verify({hash,password})));
  expect(results.some(r=>r.status==="fulfilled" && r.value)).toBe(true);
  for(const result of results){
    if(result.status==="fulfilled") expect(result.value).toBe(true);
    else expect(result.reason.status).toBe("SERVICE_UNAVAILABLE");
  }
  expect([...names].every(name=>/^password-v1-[01]$/.test(name))).toBe(true);
  expect(await rpc.verify({hash,password})).toBe(true);
  await expect(rpc.hash("x".repeat(129))).rejects.toThrow();
});

it("admits only one operation per instance and writes no credential state",async()=>{
  const stub=env.PASSWORD_KDF.getByName("password-v1-0");
  const outcome=await runInDurableObject(stub,async(instance,state)=>{
    const password=crypto.randomUUID();
    const first=instance.derive(password,Date.now()+1500);
    const busy=await instance.derive(password,Date.now()+1500);
    const hash=await first;
    const recovered=hash!==null && await instance.matches(hash,password,Date.now()+1500);
    const schema=state.storage.sql.exec("SELECT name FROM sqlite_schema WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").toArray();
    return {schema,refused:busy===null,recovered,entries:(await state.storage.list()).size};
  });
  expect(outcome).toEqual({schema:[],refused:true,recovered:true,entries:0});
});

it("refuses stale and over-budget RPC before admission and recovers",async()=>{
  const lane=env.PASSWORD_KDF.getByName("password-v1-0");
  for(const end of [Date.now()-1,NaN,Date.now()+60000]){
    expect(await lane.derive("synthetic",end)).toBeNull();
    expect(await lane.available()).toBe(true);
  }
  expect(await lane.derive("synthetic",Date.now()+1500)).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
});

it("keeps the existing password and reset token on RPC failure and recovers once",async()=>{
  const email=crypto.randomUUID()+"@example.org", password=crypto.randomUUID();
  const changed=crypto.randomUUID(),reset=crypto.randomUUID();
  let cookie="",failure="",events:string[]=[];
  const binding={getByName(name:string){
    const stub=env.PASSWORD_KDF.getByName(name);
    return {
      available:()=>stub.available(),
      derive:(value:string,end:number)=>{
        events.push("hash");
        return failure==="hash"?null:stub.derive(value,end);
      },
      matches:(hash:string,value:string,end:number)=>{
        events.push("verify");
        return failure==="verify"?null:stub.matches(hash,value,end);
      }
    };
  }} as unknown as Env["PASSWORD_KDF"];
  const auth=createAuth({...env,PASSWORD_KDF:binding},BASE_URL);
  const call=(path:string,body:unknown)=>auth.handler(new Request(BASE_URL+"/api/auth/"+path,{
    method:"POST",headers:{Origin:BASE_URL,Cookie:cookie,"Content-Type":"application/json"},body:JSON.stringify(body),
  }));
  const signup=await call("sign-up/email",{email,password,name:"Synthetic"});
  expect(signup.status).toBe(200);
  cookie=signup.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
  const {user}=await signup.json() as {user:{id:string}};
  const change=()=>call("change-password",{currentPassword:password,newPassword:changed});
  const login=(password:string)=>call("sign-in/email",{email,password});
  for(const fault of ["hash","verify"]){
    failure=fault; events=[];
    expect((await change()).status).toBe(503);
    expect(events).toEqual(fault==="hash"?["hash"]:["hash","verify"]);
    failure="";
    expect((await login(password)).status).toBe(200);
  }
  expect((await change()).status).toBe(200);
  expect((await login(password)).status).toBe(401);
  const context=await auth.$context;
  expect(context.options.emailAndPassword).not.toHaveProperty("sendResetPassword");
  const token=crypto.randomUUID();
  await context.internalAdapter.createVerificationValue({identifier:"reset-password:"+token,value:user.id,
    expiresAt:new Date(Date.now()+60000)});
  const finish=()=>call("reset-password",{token,newPassword:reset});
  failure="hash";
  expect((await finish()).status).toBe(503);
  failure="";
  expect((await login(changed)).status).toBe(200);
  expect((await finish()).status).toBe(200);
  expect((await finish()).status).toBe(400);
  expect((await login(changed)).status).toBe(401);
  expect((await login(reset)).status).toBe(200);
});
