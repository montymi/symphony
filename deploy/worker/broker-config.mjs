// Configuration is supplied only by the trusted controller operator.
import {controllerProviders} from "./controller.mjs";
const model="subconscious/deepseek-v4.1-flash-marathon";
const deny=async()=>{throw Error("provider disabled")};
export function configuredProviders(store,env=process.env){
 const mode=env.SYMPHONY_BROKER_PROVIDERS??"0";
 if(mode==="0")return {mode:"disabled",readFile:deny,infer:deny};
 if(mode!=="1")throw Error("invalid broker mode");
 const {GITHUB_TOKEN:githubToken,SUBCONSCIOUS_API_KEY:token,SUBCONSCIOUS_BASE_URL:baseURL,SUBCONSCIOUS_MODEL:configuredModel}=env;
 const positive=name=>{
  const raw=env[name];
  if(typeof raw!=="string"||!/^[1-9][0-9]{0,11}$/.test(raw))throw Error("missing or invalid provider tariff");
  const n=Number(raw);if(!Number.isSafeInteger(n))throw Error("invalid provider tariff");return n;
 };
 if(typeof githubToken!=="string"||!githubToken||typeof token!=="string"||!token||
    baseURL!=="https://api.subconscious.dev/v1"||configuredModel!==model)throw Error("invalid broker configuration");
 const tariff={inputPerMillion:positive("SYMPHONY_MARATHON_INPUT_MICRODOLLARS_PER_MILLION"),
  outputPerMillion:positive("SYMPHONY_MARATHON_OUTPUT_MICRODOLLARS_PER_MILLION"),
  overheadTokens:positive("SYMPHONY_MARATHON_OVERHEAD_TOKENS")};
 if(tariff.overheadTokens<64||tariff.overheadTokens>100000)throw Error("invalid provider overhead");
 if(typeof store?.reserveSpend!=="function")throw Error("missing spend ledger");
 return {mode:"configured",...controllerProviders({store,githubToken,provider:{token,baseURL,model,tariff}})};
}
