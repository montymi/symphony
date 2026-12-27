import {createServer} from "node:https";
import {createServer as createHttpServer} from "node:http";
import {randomBytes} from "node:crypto";
import {normalizeChat} from "./chat-contract.mjs";
import {createTracer} from "./trace.mjs";
import {isUiPath} from "./ui-server.mjs";
import {readGraph} from "./ariadne.mjs";
import {createModelCalls} from "./model-calls.mjs";
// A request carries the whole conversation (see chat-contract.mjs); a reply carries up to the granted output tokens.
export const MAX_BODY=10485760,MAX_REPLY=1048576;
// All a report run's worker may ask for (docs/contracts/report-runs.md). Checked before any operation is looked at.
const REPORT_KINDS=["repo.read","repo.list","context.read","model.infer"];
const send=(res,status,body)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(body));};
// The trusted controller owns the TLS configuration and provider functions.
// No raw URL, arbitrary HTTP headers, shell commands or credentials are accepted.
export function brokerHandler({store,readFile,readContext,infer,ui}){
  const tracer=createTracer(store);
  const modelCalls=createModelCalls({store,infer,tracer});
  return async(req,res)=>{
    try{
      if(isUiPath(req.url))return ui?ui(req,res):send(res,404,{error:"not found"});
      // Authenticate before reading a byte of the body: the public side accepts bodies of megabytes, so anyone holding
      // any 64-hex string must not be able to make this process buffer and parse one.
      const probe=/^(?:\/v1\/operation|\/runs\/(sesh-[0-9a-f]{64})\/v1\/chat\/completions)\/probe$/.exec(req.url);
      if(probe){
        const h=req.headers.authorization;
        const known=req.method==="POST"&&typeof h==="string"&&/^Bearer [0-9a-f]{64}$/.test(h)&&store.grantKnown(h.slice(7),probe[1]);
        res.writeHead(known?204:403,{"cache-control":"no-store"});res.end();return;
      }
      const match=/^\/runs\/(sesh-[0-9a-f]{64})\/v1\/chat\/completions$/.exec(req.url);
      if(req.method!=="POST"||(req.url!=="/v1/operation"&&!match))return send(res,404,{error:"not found"});
      const auth=req.headers.authorization;
      if(typeof auth!=="string"||!/^Bearer [0-9a-f]{64}$/.test(auth))return send(res,403,{error:"refused"});
      if(req.headers["content-type"]!=="application/json")return send(res,415,{error:"unsupported media"});
      if(!store.grantKnown(auth.slice(7),match?.[1]))return send(res,403,{error:"refused"});
      if(Number(req.headers["content-length"])>MAX_BODY)return send(res,413,{error:"too large"});
      let size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY){send(res,413,{error:"too large"});return;}chunks.push(chunk);}
      const body=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let request=body;
      if(match){
        // Polls carry no prompt and can never create a call. The existing public proxy forwards this
        // exact authenticated POST route, so no new ingress endpoint or arbitrary forwarded header is needed.
        if(body&&typeof body==="object"&&!Array.isArray(body)&&body.symphony_poll===true&&
           Object.keys(body).sort().join() === "symphony_call_id,symphony_poll"){
          const r=modelCalls.poll(auth.slice(7),match[1],body.symphony_call_id);return send(res,r.status,r.body);
        }
        if(!body||typeof body!=="object"||Array.isArray(body)||!Object.keys(body).every(k=>["model","messages","tools","tool_choice","max_tokens","max_completion_tokens","stream","n","symphony_call_id"].includes(k))||
           (body.stream!==undefined&&body.stream!==false)||(body.n!==undefined&&body.n!==1)||
           (body.max_tokens!==undefined&&body.max_completion_tokens!==undefined)||
           !Number.isSafeInteger(body.max_tokens??body.max_completion_tokens)||(body.max_tokens??body.max_completion_tokens)<1)throw Error("unsupported chat request");
        const {model,messages,tools,tool_choice}=body;
        const max_tokens=body.max_tokens??body.max_completion_tokens;
        const chat=normalizeChat({messages,...(tools===undefined?{}:{tools}),...(tool_choice===undefined?{}:{tool_choice})});
        request={kind:"model.infer",runId:match[1],requestId:randomBytes(16).toString("hex"),model,chat,maxOutputTokens:max_tokens};
        if(body.symphony_call_id!==undefined){
          if(typeof body.symphony_call_id!=="string"||!/^[0-9a-f]{32}$/.test(body.symphony_call_id))throw Error("invalid call id");
          request.requestId=body.symphony_call_id;
          try{const r=modelCalls.submit(auth.slice(7),request);return send(res,r.status,r.body);}
          catch(e){if(e?.code==="call_conflict")return send(res,409,{error:"call_conflict"});throw e;}
        }
      }
      const effect=store.grantEffect?.(match?.[1]??request?.runId);
      if(effect!==undefined&&(effect!=="report"||!REPORT_KINDS.includes(request?.kind)))return send(res,403,{error:"refused"});
      // Run-scoped proposal operations use the existing authenticated ingress,
      // but never enter the inference/repository-provider dispatch path.
      if(!match&&["proposal.save","proposal.resume"].includes(request?.kind)){
        const result=store.proposalOperation(auth.slice(7),request);
        if(request.kind==="proposal.save"&&!result.replayed)try{store.recordTrace?.(request.runId,"proposal.saved",{seq:result.seq,head:result.head});}catch{}
        return send(res,200,result);
      }
      // The in-run repair loop. Like the proposal operations it never reaches inference or repository providers; it needs only a live
      // grant for this exact run, because the controller's own closure, round limit and lease floor decide everything else.
      if(!match&&["checks.start","checks.poll"].includes(request?.kind)){
        const run=request.runId;
        if(typeof run!=="string"||!/^sesh-[0-9a-f]{64}$/.test(run)||!store.grantKnown(auth.slice(7),run))return send(res,403,{error:"refused"});
        if(request.kind==="checks.start"){
          if(Object.keys(request).sort().join()!=="kind,runId,state"||!request.state||typeof request.state!=="object"||Array.isArray(request.state))return send(res,400,{error:"invalid request"});
          const r=store.repairChecks.start(run,request.state);
          if(r.status==="started")try{store.recordTrace?.(run,"checks.started",{round:r.round});}catch{}
          return send(res,200,r);
        }
        if(Object.keys(request).sort().join()!=="id,kind,runId"||!/^[0-9a-f]{32}$/.test(request.id??""))return send(res,400,{error:"invalid request"});
        return send(res,200,store.repairChecks.poll(run,request.id));
      }
      const op=store.authorizeBroker(auth.slice(7),request);
      const run=op.runId??request.runId;
      if(op.kind==="context.read"){
        const audit={verb:op.verb,name:op.name,requestId:op.requestId};
        if(!store.recordTrace(run,"context.request",audit))throw Error("trace unavailable");
        let answer;
        try{
          answer=await readGraph(op,readContext);
          store.requireLiveGrant(auth.slice(7),run);
        }
        catch{
          store.recordTrace(run,"context.failed",{...audit,bytes:0});
          return send(res,502,{error:"context unavailable"});
        }
        if(!store.recordTrace(run,"context.read",{...audit,bytes:Buffer.byteLength(answer.text),asOf:answer.asOf,clipped:answer.clipped}))
          throw Error("trace unavailable");
        return send(res,200,{result:answer.text});
      }
      const call=match?tracer.request(run,{model:request.model,maxTokens:request.maxOutputTokens,chat:request.chat}):0;
      const started=Date.now();
      let result;
      try{
        result=await ((op.kind==="repo.read"||op.kind==="repo.list")?readFile(op):infer(op));
      }catch{
        if(match)tracer.failure(run,call,"provider");else tracer.readFailure(run,request.path);
        return send(res,502,{error:"provider failed"});
      }
      // Providers must return bounded plain-text results, not headers or credentials.
      if(typeof result!=="string"||Buffer.byteLength(result)>MAX_REPLY){if(match)tracer.failure(run,call,"response");return send(res,502,{error:"invalid provider response"});}
      if(match){
        let completion;
        try{completion=JSON.parse(result);}catch{tracer.failure(run,call,"completion");return send(res,502,{error:"invalid completion"});}
        if(completion?.model!==request.model||!Array.isArray(completion.choices)||completion.choices.length!==1||completion.choices[0]?.message?.role!=="assistant"){tracer.failure(run,call,"completion");return send(res,502,{error:"invalid completion"});}
        tracer.response(run,call,completion,Date.now()-started);
        return send(res,200,completion);
      }
      // What a report may cite is what this run was really given. Not best effort: an unrecorded read is not answered.
      if(effect==="report"&&op.kind==="repo.read")store.recordServed(run,op.path,auth.slice(7));
      tracer.read(run,request.path,Buffer.byteLength(result));
      return send(res,200,{result});
    }catch{
      if(!res.headersSent)send(res,403,{error:"refused"});
    }
  };
}
// Only for a loopback listener behind trusted platform TLS termination.
export function createLoopbackBroker(deps){
  const server=createHttpServer(brokerHandler(deps));
  server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=24;
  return server;
}
export function createBrokerServer(tls,deps){
  if(!tls?.key||!tls?.cert)throw Error("TLS required");
  const server=createServer(tls,brokerHandler(deps));
  server.requestTimeout=15000;
  server.headersTimeout=10000;
  server.maxHeadersCount=24;
  return server;
}
