// Windows, Node 24. Run after cf build --mode staging-private. In-memory D1 only.
// Measure this Miniflare child (including D1 and native crypto), not billed CPU.
import {channel} from "node:diagnostics_channel";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {readFileSync,readdirSync} from "node:fs";
import {resolve} from "node:path";
import {Miniflare,Log,LogLevel} from "miniflare";
import {hashPassword} from "../node_modules/better-auth/node_modules/@better-auth/utils/dist/password.node.mjs";
import {extractCookies} from "./smoke-auth.ts";
import {onboard} from "./staging-onboard.ts";
import {stagingOrigin as origin} from "../src/auth/staging-mail.ts";

function check(ok){if(!ok) throw Error("Local benchmark assertion failed");}
const root=resolve(".cloudflare/output/v1/workers/default/bundle");
const read=p=>readFileSync(p,"utf8");
check(process.platform==="win32" && JSON.parse(read(".cloudflare/output/v1/config.json")).buildContext.mode==="staging-private");
const password=randomUUID(),email="manager@example.org";
const credentials={email,password};
const syntheticHash=await hashPassword(password);
let child;
const events=channel("child_process");
function capture({process:p}){p.once("spawn",()=>{if(/workerd(?:\.exe)?$/i.test(p.spawnfile)) child=p;});}
events.subscribe(capture);
function cpu(){
  check(child?.pid && child.exitCode===null);
  return Number(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
    "(Get-Process -Id "+child.pid+").TotalProcessorTime.Ticks"],{encoding:"utf8"}).trim())/10000;
}
let link;
const mf=new Miniflare({
  log:new Log(LogLevel.NONE),workers:[{config:{name:"auth",compatibilityDate:"2026-12-14",compatibilityFlags:["nodejs_compat"],
  manifest:{mainModule:"bench.js",modules:Object.fromEntries([
    {type:"ESModule",path:resolve(root,"bench.js"),contents:`
      import app from "./index.js";
      export {UserState,PasswordKdf} from "./index.js";
      import {verifyPassword} from "./password.js";
      export default {async fetch(req,env,ctx){
        const path=new URL(req.url).pathname;
        if(path==="/control" || path==="/verify"){
          const {hash,password}=await req.json();
          return new Response(String(path==="/control" || await verifyPassword(hash,password)));
        }
        // Match the service relay: Host is explicit and Node loopback fetch metadata is absent.
        const clean=new Request(req);
        clean.headers.set("host",new URL(req.url).host);
        clean.headers.delete("sec-fetch-mode");
        return app.fetch(clean,env,ctx);
      }};`},
    {type:"ESModule",path:resolve(root,"password.js"),contents:read("node_modules/better-auth/node_modules/@better-auth/utils/dist/password.node.mjs")},
    ...["index.js",...readdirSync(resolve(root,"assets")).filter(f=>f.endsWith(".js")).map(f=>"assets/"+f)]
      .map(file=>({type:"ESModule",path:resolve(root,file)})),
  ].map(m=>[m.path.slice(root.length+1).replaceAll("\\","/"),{type:"esm",contents:m.contents??read(m.path)}]))},
  env:{PASSWORD_KDF:{type:"durable-object",worker:"auth",exportName:"PasswordKdf"},AUTH_DB:{type:"d1",name:"auth"},USER_STATE:{type:"durable-object",worker:"auth",exportName:"UserState"},...Object.fromEntries(Object.entries({BETTER_AUTH_URL:origin,BETTER_AUTH_SECRET:randomUUID()+randomUUID(),
    REQUEST_STATE_HMAC_SECRET:randomUUID()+randomUUID(),QUEUE_NAME_PREFIX:"learn-mcp-step-21-staging",
    STAGING_MAIL:JSON.stringify({sender:"mail@example.org",recipients:[email,"reader@example.org"],apiKey:"xkeysib-"+randomUUID()})}).map(([name,value])=>[name,{type:"text",value}]))},exports:{PasswordKdf:{type:"durable-object",storage:"sqlite"},UserState:{type:"durable-object",storage:"sqlite"}}},
  dev:{outboundService:{type:"fetcher",handler:async req=>{
    check(req.url==="https://api.brevo.com/v3/smtp/email");
    link=(await req.json()).textContent.split("\n").at(-1);
    return Response.json({messageId:"<fixture@example.org>"},{status:201});
  }},},
}]});
const send=(url,init={})=>{
  check(new URL(url).origin===origin);
  return mf.dispatchFetch(url,{...init,redirect:"manual",headers:{
  ...Object.fromEntries(new Headers(init.headers)),host:new URL(origin).host}});
};
const post=(path,body,cookie="")=>send(origin+path,{method:"POST",headers:{Origin:origin,Cookie:cookie,
  "Content-Type":"application/json"},body:JSON.stringify(body)});
const signin="/api/auth/sign-in/email";
async function measure(label,count,fn){
  const start=cpu();
  for(let i=0;i<count;i++) await fn();
  const ms=(cpu()-start)/count;
  console.log(label,count,ms.toFixed(2),"ms process CPU/op");
}
try {
  await mf.ready;

  const db=await mf.getD1Database("AUTH_DB");
  for(const file of readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort()){
    const sql=read("migrations/"+file).replace(/^--.*$/gm,"").replace(/\s+/g," ");
    await db.exec(sql);
  }
  const signup=await post("/api/auth/sign-up/email",{...credentials,name:"Synthetic Manager",companyName:"Step 21 Synthetic Smoke"});
  check(signup.ok);
  const cookie=extractCookies(signup);
  await signup.text();
  check((await post("/api/auth/send-verification-email",{},cookie)).ok && link);
  check((await send(link,{headers:{Cookie:cookie}})).status===302);
  const login=async()=>{
    const r=await post(signin,credentials);
    check(r.ok && (await r.json()).user.emailVerified);
  };
  await measure("first plain sign-in after setup",1,login);
  for(const path of ["/control","/verify"]){
    const call=async()=>check(await (await post(path,{hash:syntheticHash,password})).text()==="true");
    await call();
    await measure(path,20,call);
  }
  await measure("warm plain sign-in",20,login);
  await measure("wrong password",10,async()=>{
    const r=await post(signin,{email,password:randomUUID()});
    check(r.status===401);await r.text();
  });
  const values={STAGING_MANAGER_EMAIL:email,STAGING_MANAGER_PASSWORD:password};
  let count=0;
  const oauthSamples=[];
  const traced=async(url,init)=>{
    if(new URL(url).pathname===signin) count++;
    const profile=new URL(url).pathname===signin && JSON.parse(init.body).oauth_query && oauthSamples.length<6;
    const start=profile?cpu():0;
    const out=await send(url,init);
    if(profile) oauthSamples.push(cpu()-start);
    if(out.status>=400) console.error(new URL(url).pathname,out.status);
    return out;
  };
  const identify=async()=>{
    const log=console.log;
    try{console.log=()=>{};await onboard("identify",values,traced);}
    finally{console.log=log;}
  };
  await measure("first identify",1,identify);
  console.log("sign-ins per identify",count);
  check(count===1);
  count=0;
  await measure("warm identify",10,identify);
  console.log("warm sign-ins per identify",count/10);
  check(count===10 && oauthSamples.length===6);
  console.log("OAuth sign-in first and next five mean (ms)",oauthSamples[0].toFixed(2),(oauthSamples.slice(1).reduce((a,b)=>a+b,0)/5).toFixed(2));
} finally {
  events.unsubscribe(capture);
  await mf.dispose();
}
