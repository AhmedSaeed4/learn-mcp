import {run} from "./staging-setup.ts";
import {productionTarget} from "./staging-guard.ts";

if(import.meta.main) run(productionTarget).then(version=>console.log("Production operation passed.",version??""),()=>{
  console.error("Production stopped. Inspect isolation before retrying.");
  process.exitCode=1;
});
