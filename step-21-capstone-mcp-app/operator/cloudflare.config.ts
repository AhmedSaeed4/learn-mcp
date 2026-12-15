import {bindings,defineConfig} from "cf/config";
import * as entrypoint from "./relay.ts" with {type:"cf-worker"};

export default defineConfig(({mode})=>{
  if (mode!=="development") throw new Error("Local operator only");
  return {worker:{
    name:"step21-local-operator",entrypoint,compatibilityDate:"2026-12-14",
    workersDev:false,previewUrls:false,
    env:{TARGET:bindings.worker({worker:"learn-mcp-step-21-staging",dev:{remote:true}})},
  }};
});
