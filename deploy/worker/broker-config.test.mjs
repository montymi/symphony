import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {configuredProviders} from "./broker-config.mjs";
test("providers disabled by default, even with present credentials",async()=>{
 const p=configuredProviders({}, {GITHUB_TOKEN:"reader",SUBCONSCIOUS_API_KEY:"key"});
 assert.equal(p.mode,"disabled");
 await assert.rejects(p.readFile({}),/disabled/);
 await assert.rejects(p.infer({}),/disabled/);
});
const env={SYMPHONY_BROKER_PROVIDERS:"1",GITHUB_TOKEN:"reader",SUBCONSCIOUS_API_KEY:"key",
 SUBCONSCIOUS_BASE_URL:"https://api.subconscious.dev/v1",SUBCONSCIOUS_MODEL:"subconscious/deepseek-v4.1-flash-marathon",
 SYMPHONY_MARATHON_INPUT_MICRODOLLARS_PER_MILLION:"1000000",
 SYMPHONY_MARATHON_OUTPUT_MICRODOLLARS_PER_MILLION:"1000000",
 SYMPHONY_MARATHON_OVERHEAD_TOKENS:"128"};
test("explicit configuration requires fixed provider and independently supplied tariff",()=>{
 const store={reserveSpend(){}};
 assert.throws(()=>configuredProviders(store,{SYMPHONY_BROKER_PROVIDERS:"1"}));
 for(const bad of [{SYMPHONY_BROKER_PROVIDERS:"true"},{SUBCONSCIOUS_BASE_URL:"https://example.org"},
 {SUBCONSCIOUS_MODEL:"other"},{SYMPHONY_MARATHON_INPUT_MICRODOLLARS_PER_MILLION:"0"},
 {SYMPHONY_MARATHON_OVERHEAD_TOKENS:"63"}])assert.throws(()=>configuredProviders(store,{...env,...bad}));
 assert.throws(()=>configuredProviders({},env));
 const p=configuredProviders(store,env);
 assert.equal(p.mode,"configured");
 assert.equal(typeof p.readFile,"function");
 assert.equal(typeof p.infer,"function");
});

test("the cached-input rate is optional, positive and never above the input rate; the settle switch is on, off or unset",()=>{
 const store={reserveSpend(){},settleSpend(){}};
 for(const ok of [{},{SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION:"100000"},{SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION:"1000000"},
   {SYMPHONY_SPEND_SETTLE:"on"},{SYMPHONY_SPEND_SETTLE:"off"}])assert.equal(configuredProviders(store,{...env,...ok}).mode,"configured");
 for(const bad of [{SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION:"0"},{SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION:"1000001"},
   {SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION:"abc"},{SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION:""},
   {SYMPHONY_SPEND_SETTLE:"yes"},{SYMPHONY_SPEND_SETTLE:""},{SYMPHONY_SPEND_SETTLE:"OFF"},{SYMPHONY_SPEND_SETTLE:"1"}])
  assert.throws(()=>configuredProviders(store,{...env,...bad}),/./,JSON.stringify(bad));
});
test("the thinking switch is on, off or unset, and nothing else",()=>{
 const store={reserveSpend(){},settleSpend(){}};
 for(const ok of [{},{SYMPHONY_MODEL_THINKING:"on"},{SYMPHONY_MODEL_THINKING:"off"}])assert.equal(configuredProviders(store,{...env,...ok}).mode,"configured");
 for(const bad of [{SYMPHONY_MODEL_THINKING:"yes"},{SYMPHONY_MODEL_THINKING:""},{SYMPHONY_MODEL_THINKING:"ON"},{SYMPHONY_MODEL_THINKING:"high"}])
  assert.throws(()=>configuredProviders(store,{...env,...bad}),/./,JSON.stringify(bad));
});
