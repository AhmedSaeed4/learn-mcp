// Only loaded by the operator's transient local Vite process.
export default {
  async fetch(request:Request,env:{TARGET:Fetcher;ORIGIN?:string}) {
    if (request.method!=="POST" || request.headers.has("Origin") ||
        new URL(request.url).pathname!=="/relay") return new Response(null,{status:403});
    const {url,headers,body,method}=await request.json<{
      url:string;headers:Record<string,string>;body?:string;method:string;
    }>();
    const dest=new URL(url);
    if(dest.origin!==(env.ORIGIN??"https://learn-mcp-step-21-staging.foodninja2069.workers.dev") ||
      !(dest.pathname.startsWith("/api/auth/") || ["/mcp","/health","/invitations","/invitations/accept"].includes(dest.pathname)))
      return new Response(null,{status:403});
    try {
      headers.host=dest.host;
      const res=await env.TARGET.fetch(new Request(url,{headers,method,body,redirect:"manual"}));
      const pairs:[string,string][]=[];
      res.headers.forEach((value,key)=>{
        if(["content-type","location","www-authenticate"].includes(key)) pairs.push([key,value]);
      });
      for(const cookie of res.headers.getSetCookie()) pairs.push(["set-cookie",cookie]);
      return Response.json({status:res.status,headers:pairs,body:await res.text()},{headers:{"Cache-Control":"no-store"}});
    } catch {return new Response(null,{status:502});}
  }
};
