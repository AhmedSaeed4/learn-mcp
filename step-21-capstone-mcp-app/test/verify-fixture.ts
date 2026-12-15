import { createWorkerHandler } from "../src/index";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";

export async function verifyFixture(origin:string,email:string,cookie:string) {
  let delivered = "";
  const handler = createWorkerHandler({deliverVerification:async(recipient,url)=>{
    if (recipient===email) delivered=url;
  }});
  const send = (request:Request)=>handler.fetch!(request as Request<unknown,IncomingRequestCfProperties>,env,createExecutionContext());
  const res = await send(new Request(origin+"/api/auth/send-verification-email",{
    method:"POST", headers:{Origin:origin,Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({email,callbackURL:"/invitations"}).toString()
  }));
  expect(res.status).toBe(200);
  if (!delivered || new URL(delivered).origin!==origin) throw Error("Local verification failed");
  expect((await send(new Request(delivered,{headers:{Cookie:cookie}}))).status).toBe(302);
  expect(await env.AUTH_DB.prepare('SELECT "emailVerified" FROM "user" WHERE email=?').bind(email).first("emailVerified")).toBe(1);
}
