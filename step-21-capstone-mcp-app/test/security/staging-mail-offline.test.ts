import {verifyPassword} from "better-auth/crypto";
import {BASE_URL,fetchWorker,signUpAndIssueToken} from "./helpers";
import {mintReadOnlySmokeToken,privateManagerLogin} from "../../scripts/smoke-auth";
import {readMcpResponse} from "../../scripts/mcp-release-checks";
import {mcpRequest} from "../../scripts/smoke";
import {env} from "cloudflare:workers";
import {createExecutionContext} from "cloudflare:test";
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
  const bindings={...env,BETTER_AUTH_URL:origin,QUEUE_NAME_PREFIX:new URL(origin).hostname.split(".")[0],
    [origin===productionOrigin?"PRODUCTION_MAIL":"STAGING_MAIL"]:JSON.stringify({sender:"mail@example.org",recipients:[email,"reader@example.org"],apiKey:"xkeysib-"+"z".repeat(25)})};
  let cookie="";
  const call=(path:string,body?:unknown)=>worker.fetch!(
    new Request(origin+"/api/auth/"+path,{method:body?"POST":"GET",
      headers:{Cookie:cookie,Origin:origin,"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined
    }) as Request<unknown,IncomingRequestCfProperties>,bindings,createExecutionContext());
  const credentials={email,password:crypto.randomUUID()};
  expect((await call("sign-up/email",{...credentials,name:"Synthetic Reader",companyName:"Step 21 Synthetic Smoke"})).status).toBe(200);
  const badLogin=await call("sign-in/email",{...credentials,password:crypto.randomUUID()});
  expect(badLogin.status).toBe(401);
  expect(badLogin.headers.has("set-cookie")).toBe(false);
  const login=await call("sign-in/email",credentials);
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
  if(origin===productionOrigin) {
    expect(link.startsWith(productionOrigin+"/api/auth/verify-email?")).toBe(true);
    return;
  }
  const paths:string[]=[];
  const transport=async(url:string | URL | Request,init?:RequestInit)=>{
    paths.push(new URL(String(url)).pathname);
    const headers=new Headers(init?.headers);
    headers.set("Host",new URL(origin).host);
    const out=await fetchWorker(new Request(url,{...init,headers,redirect:"manual"}));
    return out;
  };
  const loginInput={...credentials,origin,fetchFn:transport};
  await expect(privateManagerLogin({...loginInput,password:crypto.randomUUID()})).rejects.toThrow("401");
  expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(1);
  expect(paths).not.toContain("/api/auth/oauth2/consent");
  paths.length=0;
  const token=await privateManagerLogin(loginInput);
  expect(paths.filter(p=>p.endsWith("/sign-in/email"))).toHaveLength(1);
  expect(paths.indexOf("/api/auth/get-session")).toBeGreaterThan(0);
  expect(paths.indexOf("/api/auth/oauth2/consent")).toBeGreaterThan(paths.indexOf("/api/auth/get-session"));
  const response=await mcpRequest(origin+"/mcp","tools/call",
    {name:"who_am_i",arguments:{}},token,transport);
  const who=await readMcpResponse(response,1) as any;
  expect([response.status,who.error?.code,!!who.result?.isError]).toEqual([200,undefined,false]);
  const manager=who.result?.structuredContent;
  expect(manager).toMatchObject({organizationName:"Step 21 Synthetic Smoke",role:"admin",email});
  email="reader@example.org";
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
