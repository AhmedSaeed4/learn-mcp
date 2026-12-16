import {main} from "./staging-onboard.ts";
import {productionTarget} from "./staging-guard.ts";

if(import.meta.main) main(productionTarget,process.env.GITHUB_ACTIONS==="true").then(()=>console.log("Private check complete."),()=>{
  console.error("Private production step stopped. Inspect state before retrying.");
  process.exitCode=1;
});
