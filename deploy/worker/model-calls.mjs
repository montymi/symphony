// Trusted broker only. A connection is a reader of a durable call, never its lifetime or identity.
// The queued -> dispatched CAS is before the potentially billable operation; no dispatched call is replayed.
const pending=row=>({status:202,body:{symphony_call_id:row.request_id,state:row.state,deadline:row.deadline}});
const reply=row=>{
 if(!row)return {status:404,body:{error:"call_not_found"}};
 if(row.state==="succeeded")return {status:200,body:JSON.parse(row.result)};
 if(row.state==="queued"||row.state==="dispatched")return pending(row);
 return {status:row.state==="unknown"?409:row.state==="expired"?410:422,body:{error:row.error||"call_failed"}};
};
export function createModelCalls({store,infer,tracer}){
 const schedule=(token,row)=>{
  if(row?.state!=="queued")return;
  setImmediate(async()=>{
   let op,call=0;
   try{
    // Recheck revocation, run state and deadline after the acknowledgement's event-loop turn.
    store.readModelCall(token,row.run_name,row.request_id);
    op=store.startModelCall(row.run_name,row.request_id);
    if(!op)return;
    call=tracer.request(op.runId,{model:op.model,maxTokens:op.maxOutputTokens,chat:op.chat});
    const started=Date.now(),result=await infer(op);
    if(typeof result!=="string"||Buffer.byteLength(result)>1048576)throw Error("invalid completion");
    const completion=JSON.parse(result);
    if(completion?.model!==op.model||!Array.isArray(completion.choices)||completion.choices.length!==1||
       completion.choices[0]?.message?.role!=="assistant")throw Error("invalid completion");
    // Persist before any poll can return the answer. A storage failure must never turn into a resend.
    if(store.finishModelCall(op.runId,op.requestId,{result}))tracer.response(op.runId,call,completion,Date.now()-started);
   }catch(e){
    if(!op)return; // A revoked/expired queued call has no upstream dispatch.
    const hard=["upstream_refused","spend_denied"].includes(e?.code);
    try{store.finishModelCall(op.runId,op.requestId,{error:hard?e.code:"upstream_outcome_unknown",unknown:!hard});}catch{}
    tracer.failure(op.runId,call,hard?"refused":"uncertain");
   }
  });
 };
 return {
  submit(token,request){
   const row=store.registerModelCall(token,request);
   schedule(token,row);return reply(row);
  },
  poll(token,run,id){
   const row=store.readModelCall(token,run,id);
   schedule(token,row);return reply(row);
  }
 };
}
