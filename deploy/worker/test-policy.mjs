// Fixture policy for the tests: two profiles, so the language-agnostic path (a repo with its own sandbox
// image and its own tool) is exercised, not just the default. The values mirror the shared admission test
// vectors; production values live in the operator's policy document.
import {parsePolicy,configurePolicy} from "./policy.mjs";
export const TEST_POLICY_DOC={
 version:1,
 service:{id:"symphony",issuer:"charon",styx_subject:"404153149151043513",grants:["sesh.claim@1","sesh.submit@1","sesh.tickets@1"],read_only_grants:["sesh.tickets@1"],
  context_grants:["ariadne.connections@1","ariadne.decisions@1","ariadne.neighbors@1","ariadne.query@1","ariadne.repos@1"]},
 connect:{origin:"https://connect.montymi.com",issuer:"https://styx.montymi.com"},
 broker:{origin:"https://symphony.montymi.com"},
 branches:{prefix:"montymi"},
 inference:{base_url:"https://api.subconscious.dev/v1",model:"subconscious/deepseek-v4.1-flash-marathon"},
 repos:{"montymi/*":"default","montymi/rusty":"rust"},
 profiles:{
  default:{hosts:["github.com","pypi.org","files.pythonhosted.org","registry.npmjs.org"],checks:[
   {name:"backend-install",cwd:"backend",cmd:"python3",args:["-m","pip","install","-r","requirements.txt"],timeoutMs:600000},
   {name:"backend-tests",cwd:"backend",cmd:"python3",args:["manage.py","test","styx"],timeoutMs:600000}]},
  rust:{image:"vercel/sandbox/universal",hosts:["github.com","crates.io","static.crates.io","index.crates.io"],checks:[
   {name:"cargo-test",cwd:".",cmd:"cargo",args:["test","--locked"],timeoutMs:900000}]}}
};
export const TEST_POLICY=parsePolicy(TEST_POLICY_DOC);
export const useTestPolicy=()=>configurePolicy(TEST_POLICY);
