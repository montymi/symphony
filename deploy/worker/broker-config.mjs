// Configuration is supplied only by the trusted controller operator.
import {controllerProviders} from "./controller.mjs";
import {policy} from "./policy.mjs";
const deny=async()=>{throw Error("provider disabled")};
export function configuredProviders(store,env=process.env){
 const mode=env.SYMPHONY_BROKER_PROVIDERS??"0";
 if(mode==="0")return {mode:"disabled",readFile:deny,infer:deny};
 if(mode!=="1")throw Error("invalid broker mode");
 const inference=policy().inference; // the endpoint and model are operator policy, not code
 if(!inference)throw Error("inference not in policy");
 const model=inference.model;
 const {GITHUB_TOKEN:githubToken,SUBCONSCIOUS_API_KEY:token,SUBCONSCIOUS_BASE_URL:baseURL,SUBCONSCIOUS_MODEL:configuredModel}=env;
 const positive=name=>{
  const raw=env[name];
  if(typeof raw!=="string"||!/^[1-9][0-9]{0,11}$/.test(raw))throw Error("missing or invalid provider tariff");
  const n=Number(raw);if(!Number.isSafeInteger(n))throw Error("invalid provider tariff");return n;
 };
 if(typeof githubToken!=="string"||!githubToken||typeof token!=="string"||!token||
    baseURL!==inference.baseUrl||configuredModel!==model)throw Error("invalid broker configuration");
 const tariff={inputPerMillion:positive("SYMPHONY_MARATHON_INPUT_MICRODOLLARS_PER_MILLION"),
  outputPerMillion:positive("SYMPHONY_MARATHON_OUTPUT_MICRODOLLARS_PER_MILLION"),
  overheadTokens:positive("SYMPHONY_MARATHON_OVERHEAD_TOKENS")};
 if(tariff.overheadTokens<64||tariff.overheadTokens>100000)throw Error("invalid provider overhead");
 // Optional: what a cached prompt token costs. Never above the input rate. Without it cached tokens cost the full rate.
 if(env.SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION!==undefined){
  tariff.cachedInputPerMillion=positive("SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION");
  if(tariff.cachedInputPerMillion>tariff.inputPerMillion)throw Error("invalid provider tariff");
 }
 // Settling a call to its reported usage is on unless the operator turns it off (the reservation then stands, as before).
 const switchValue=env.SYMPHONY_SPEND_SETTLE;
 if(switchValue!==undefined&&!["on","off"].includes(switchValue))throw Error("invalid broker configuration");
 // Whether the model's reasoning is switched on at the provider (Subconscious's chat_template_kwargs.enable_thinking).
 // Unset leaves the provider's own default, which is what runs before this setting existed did.
 const thinking=env.SYMPHONY_MODEL_THINKING;
 if(thinking!==undefined&&!["on","off"].includes(thinking))throw Error("invalid broker configuration");
 if(typeof store?.reserveSpend!=="function")throw Error("missing spend ledger");
 return {mode:"configured",...controllerProviders({store,githubToken,discoveryToken:env.SYMPHONY_RUNTIME_GITHUB_READ_TOKEN,provider:{token,baseURL,model,tariff,settle:switchValue!=="off",...(thinking===undefined?{}:{thinking})}})};
}
