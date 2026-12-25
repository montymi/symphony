// What the run viewer shows: bounded previews of what each model call carried and answered. Pure functions,
// no I/O. Everything is clipped, because a conversation holds whole source files and the ticket's text, and the
// trace is only a window onto it, not a copy. Nothing here is ever fed back into a run.
export const PREVIEW=4096;
// The model's reasoning is the part of a call a reader most wants and the part that costs the most time, so it gets a
// larger window than other previews. It is still clipped: it can quote whole source files and the ticket's text.
export const REASONING_PREVIEW=8192;
// The most of one call's reasoning that is kept whole (the model's own output limit is 131,072 tokens, well under this).
export const REASONING_MAX=1048576;
const clip=(v,limit=PREVIEW)=>{const s=typeof v==="string"?v:JSON.stringify(v??"");return {text:s.length>limit?s.slice(0,limit):s,length:s.length};};

// A tool call as the model made it. The edits the agent proposes are what a reader most wants to see, so
// their old and new text are kept apart, each clipped, not as one clipped JSON string.
export function summarizeCall(call){
 const name=String(call?.function?.name??"").slice(0,64);
 const raw=call?.function?.arguments;
 let args;try{args=typeof raw==="string"?JSON.parse(raw):raw;}catch{args=undefined;}
 const out={name,id:typeof call?.id==="string"?call.id.slice(0,64):undefined};
 if(args&&typeof args==="object"&&!Array.isArray(args)){
  if(typeof args.path==="string")out.path=args.path.slice(0,512);
  // What the owner has to approve, or refuse, after a run stops for more scope.
  if(name==="request_scope"){if(Array.isArray(args.paths))out.paths=args.paths.filter(p=>typeof p==="string").slice(0,16).map(p=>p.slice(0,512));
   if(typeof args.reason==="string")out.reason=args.reason.slice(0,500);}
  // The agent's detailed plan, given before its first edit: the files it means to touch and its steps.
  if(name==="submit_plan")out.plan={files:Array.isArray(args.files)?args.files.filter(p=>typeof p==="string").slice(0,24).map(p=>p.slice(0,512)):[],
   steps:Array.isArray(args.steps)?args.steps.filter(t=>typeof t==="string").slice(0,12).map(t=>t.slice(0,400)):[]};
  if(name==="propose_edit"&&typeof args.old==="string"&&typeof args.new==="string"){
   const o=clip(args.old),n=clip(args.new);out.edit={old:o.text,oldLength:o.length,new:n.text,newLength:n.length};
  }else if(name==="propose_new_file"&&typeof args.content==="string"){
   const c=clip(args.content);out.file={content:c.text,length:c.length};
  }
 }
 if(out.path===undefined&&out.edit===undefined&&out.file===undefined&&out.plan===undefined){const a=clip(raw);out.args=a.text;out.argsLength=a.length;}
 return out;
}

// The messages a request added since the one before it (the model is sent the whole conversation each time).
export function summarizeMessages(messages,from=0){
 if(!Array.isArray(messages))return [];
 const start=Number.isSafeInteger(from)&&from>=0&&from<=messages.length?from:0;
 return messages.slice(start).map(m=>{
  const c=clip(m?.content??"");
  const out={role:String(m?.role??"").slice(0,16),preview:c.text,length:c.length};
  if(typeof m?.tool_call_id==="string")out.toolCallId=m.tool_call_id.slice(0,64);
  if(Array.isArray(m?.tool_calls))out.toolCalls=m.tool_calls.slice(0,16).map(summarizeCall);
  return out;
 });
}

// A call's complete reasoning (never the answer), however the provider names it, or undefined when it sent none.
export function fullReasoning(completion){
 const m=completion?.choices?.[0]?.message;if(!m||typeof m!=="object")return undefined;
 let thought=[m.reasoning_content,m.reasoning].find(v=>typeof v==="string"&&v.length>0);
 if(thought===undefined&&typeof m.content==="string"){const t=/^\s*<think>([\s\S]*?)<\/think>\s*/.exec(m.content);if(t&&t[1].length>0)thought=t[1];}
 return thought===undefined?undefined:thought.slice(0,REASONING_MAX);
}

export function summarizeCompletion(completion){
 const choice=completion?.choices?.[0],m=choice?.message??{};
 const c=clip(m.content??"");
 const out={finish:typeof choice?.finish_reason==="string"?choice.finish_reason.slice(0,32):undefined,content:c.text,contentLength:c.length};
 // Providers name the field differently; take the first that is text. Absent means the provider did not send any,
 // which the viewer shows as such rather than as an empty thought.
 let thought=[m.reasoning_content,m.reasoning].find(v=>typeof v==="string"&&v.length>0),said=c;
 // One of Subconscious's pages describes the reasoning as <think> tags at the start of the content instead.
 if(thought===undefined&&typeof m.content==="string"){
  const t=/^\s*<think>([\s\S]*?)<\/think>\s*/.exec(m.content);
  if(t){thought=t[1];said=clip(m.content.slice(t[0].length));out.content=said.text;out.contentLength=said.length;}
 }
 if(thought!==undefined){const r=clip(thought,REASONING_PREVIEW);out.reasoning=r.text;out.reasoningLength=Math.min(r.length,REASONING_MAX);}
 if(Array.isArray(m.tool_calls))out.toolCalls=m.tool_calls.slice(0,16).map(summarizeCall);
 const u=completion?.usage;
 if(u&&typeof u==="object"){
  const n=k=>Number.isSafeInteger(u[k])&&u[k]>=0?u[k]:undefined;
  out.usage={prompt:n("prompt_tokens"),completion:n("completion_tokens"),total:n("total_tokens")};
  const r=Number.isSafeInteger(u.completion_tokens_details?.reasoning_tokens)&&u.completion_tokens_details.reasoning_tokens>=0
   ?u.completion_tokens_details.reasoning_tokens:undefined;
  if(r!==undefined)out.usage.reasoning=r;
 }
 return out;
}

// A report run (docs/contracts/report-runs.md) reads source to look for unfixed weaknesses. Its trace keeps which tools it called on
// which files and how much was said, never what: no source, no reasoning, no answer.
const TEXTS=["preview","content","reasoning","args"],DROPPED=["edit","file","plan","paths","reason"];
export function withhold(value){
 if(Array.isArray(value))return value.map(withhold);
 if(value===null||typeof value!=="object")return value;
 const out={};
 for(const [k,v] of Object.entries(value))if(!DROPPED.includes(k))out[k]=TEXTS.includes(k)?"":withhold(v);
 return out;
}

// One recorder per broker: remembers, per run, how many messages the last request had and how many calls were made,
// and writes events best effort. A trace failure is never a run failure.
export function createTracer(store){
 const seen=new Map();
 const put=(run,kind,data,blobs)=>{try{
  // Asked each time from the durable grant; if it cannot be read, nothing is recorded.
  if(store.grantEffect?.(run)!==undefined)store.recordTrace?.(run,kind,{...withhold(data),withheld:true});
  else store.recordTrace?.(run,kind,data,undefined,blobs);
 }catch{}};
 return Object.freeze({
  request(run,{model,maxTokens,chat}){
   const entry=seen.get(run)??{messages:0,calls:0};
   entry.calls+=1;
   const sent=chat.messages.length;
   put(run,"model.request",{call:entry.calls,model:String(model??"").slice(0,128),maxTokens,messages:sent,
    bytes:Buffer.byteLength(JSON.stringify(chat)),tools:Array.isArray(chat.tools)?chat.tools.length:0,
    new:summarizeMessages(chat.messages,entry.messages)});
   entry.messages=sent;seen.set(run,entry);
   if(seen.size>64)seen.delete(seen.keys().next().value);
   return entry.calls;
  },
  response(run,call,completion,latencyMs){{const full=fullReasoning(completion);put(run,"model.response",{call,latencyMs,...summarizeCompletion(completion)},full===undefined?undefined:{reasoning:full});}},
  failure(run,call,stage){put(run,"model.error",{call,stage:String(stage).slice(0,32)});},
  read(run,path,bytes){put(run,"repo.read",{path:String(path).slice(0,512),bytes});},
  readFailure(run,path){put(run,"repo.error",{path:String(path).slice(0,512)});}
 });
}
