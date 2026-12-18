import {main,runOperatorCli} from "./staging-onboard.ts";
import {productionTarget} from "./staging-guard.ts";

if(import.meta.main) {
  await runOperatorCli(main(productionTarget,process.env.GITHUB_ACTIONS==="true"),"production");
}
