// One-shot operator command inside the trusted controller image. No listener or dispatch.
import {configurePolicy,loadPolicy} from "./policy.mjs";
import {validatorPreflight} from "./validation-seam.mjs";

const [name,commit,...extra]=process.argv.slice(2);
try{configurePolicy(loadPolicy());}catch{configurePolicy(null);}
const receipt=await validatorPreflight({env:process.env,repo:extra.length?null:{name,commit}});
console.log(JSON.stringify(receipt));
process.exitCode=receipt.passed?0:1;
