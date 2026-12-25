// Controller-side client for the private Elixir bridge. The controller holds no Sesh
// or Styx credential: ticket reads, claims and submissions all go through
// SymphonyElixir.Sesh.Execution/Adapter over a loopback shared-secret channel.
const URL_RE=/^http:\/\/127\.0\.0\.1:[1-9][0-9]{1,4}$/;
const MAX=65536;
export const SECRET_RE=/^[0-9a-f]{64}$/;
export class BridgeError extends Error{
 // outcome "refused": provably no remote effect. "uncertain": the write may have happened.
 constructor(code,outcome){super(code);this.name="BridgeError";this.code=code;this.outcome=outcome;}
}
export function createBridgeClient({url,secret,fetcher=fetch,timeoutMs=30000}){
 if(typeof url!=="string"||!URL_RE.test(url)||typeof secret!=="string"||!SECRET_RE.test(secret))
  throw Error("invalid bridge client configuration");
 const call=async(path,body,timeout=timeoutMs)=>{
  let res,text;
  try{
   res=await fetcher(url+"/internal/v1/sesh/"+path,{method:"POST",redirect:"error",signal:AbortSignal.timeout(timeout),
    headers:{authorization:"Bearer "+secret,"content-type":"application/json"},body:JSON.stringify(body)});
   text=await res.text();
  }catch{throw new BridgeError("bridge_transport","uncertain");}
  if(text.length>MAX)throw new BridgeError("bridge_response_too_large","uncertain");
  let json;
  try{json=JSON.parse(text);}catch{json=undefined;}
  if(res.status===200&&json&&typeof json==="object"&&!Array.isArray(json))return json;
  const refused=res.status>=400&&res.status<500&&json?.outcome==="refused";
  throw new BridgeError(typeof json?.error==="string"&&/^[a-z_]{1,64}$/.test(json.error)?json.error:"bridge_refused",refused?"refused":"uncertain");
 };
 return Object.freeze({
  readContext:body=>call("context",body,10000),
  // Live, adapter-normalised ticket. Callers must still verify its hash binding.
  readTicket:id=>call("ticket",{id}),
  // Exact-revision/hash/nonce claim. The nonce is the durable preclaim nonce.
  claimTicket:({ticketId,revision,textHash,nonce})=>call("claim",{id:ticketId,ready_revision:revision,text_hash:textHash,nonce}),
  submit:async({claim,pr})=>(await call("submit",{claim,pr})).ok===true,
  // Answer a report request (docs/contracts/report-runs.md). True only when Sesh confirmed it for exactly this claim.
  sendReport:async({claim,report})=>(await call("report",{claim,report})).ok===true,
  // Give a claim back (docs/contracts/claim-release.md). True only when Sesh confirmed it for exactly this claim.
  releaseClaim:async({claim,reason})=>(await call("release",{claim,reason})).ok===true
 });
}
