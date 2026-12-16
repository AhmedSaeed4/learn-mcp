import {bindings,defineConfig} from "cf/config";
import * as entrypoint from "./relay.ts" with {type:"cf-worker"};

export default defineConfig(({mode})=>{
  if (mode!=="development") throw new Error("Local operator only");
  const worker=process.env.CONFIRM_PRIVATE_SETUP==="learn-mcp-step-21"
    ? "learn-mcp-step-21" : "learn-mcp-step-21-staging";
  return {worker:{
    name:"step21-local-operator",entrypoint,compatibilityDate:"2026-12-14",
    workersDev:false,previewUrls:false,
    env:{ORIGIN:bindings.text("https://"+worker+".foodninja2069.workers.dev"),TARGET:bindings.worker({worker,dev:{remote:true}})},
  }};
});
