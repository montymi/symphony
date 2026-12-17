// Strict OpenAI-compatible chat subset for LangChain. Reject unsupported fields rather than silently discarding them.
const keys=(o,allowed)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).every(k=>allowed.includes(k));
const name=n=>typeof n==="string"&&/^[a-zA-Z0-9_-]{1,64}$/.test(n);
// A run reads whole source files into the conversation and every model call resends all of it, so a
// conversation can reach hundreds of KB. Bounded here, in tokens-as-bytes the ledger reserves for.
export const MAX_CHAT_BYTES=8388608,MAX_CHAT_MESSAGES=512;
const id=n=>typeof n==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(n);
export function normalizeChat(value){
 if(!keys(value,["messages","tools","tool_choice"])||!Array.isArray(value.messages)||!value.messages.length||value.messages.length>MAX_CHAT_MESSAGES)throw Error("invalid chat");
 const pending=new Set(),seen=new Set();
 for(const m of value.messages){
  if(!keys(m,["role","content","tool_calls","tool_call_id","reasoning_content"])||!["system","user","assistant","tool"].includes(m.role))throw Error("invalid message");
  if(m.role==="tool"){
   if(!pending.delete(m.tool_call_id)||typeof m.content!=="string"||m.tool_calls!==undefined||m.reasoning_content!==undefined)throw Error("invalid tool result");
  }else{
   if(pending.size||m.tool_call_id!==undefined)throw Error("missing tool results");
   if(m.role!=="assistant"&&(typeof m.content!=="string"||m.tool_calls!==undefined||m.reasoning_content!==undefined))throw Error("invalid message");
   if(m.role==="assistant"){
    if(typeof m.content!=="string"&&m.content!==null)throw Error("invalid assistant content");
    if(m.reasoning_content!==undefined&&typeof m.reasoning_content!=="string")throw Error("invalid reasoning");
    if(m.tool_calls!==undefined){
     if(!Array.isArray(m.tool_calls)||!m.tool_calls.length||m.tool_calls.length>16)throw Error("invalid calls");
     for(const c of m.tool_calls){
      if(!keys(c,["id","type","function"])||!id(c.id)||seen.has(c.id)||c.type!=="function"||!keys(c.function,["name","arguments"])||!name(c.function.name)||typeof c.function.arguments!=="string")throw Error("invalid call");
      const args=JSON.parse(c.function.arguments);if(!args||typeof args!=="object"||Array.isArray(args))throw Error("invalid arguments");pending.add(c.id);seen.add(c.id);
     }
    }
   }
  }
 }
 if(pending.size)throw Error("missing tool results");
 if(value.tools!==undefined){
  if(!Array.isArray(value.tools)||value.tools.length>32)throw Error("invalid tools");
  const names=new Set();
  for(const t of value.tools){
   if(!keys(t,["type","function"])||t.type!=="function"||!keys(t.function,["name","description","parameters","strict"])||!name(t.function.name)||names.has(t.function.name)||!t.function.parameters||typeof t.function.parameters!=="object"||Array.isArray(t.function.parameters)||(t.function.description!==undefined&&typeof t.function.description!=="string")||(t.function.strict!==undefined&&typeof t.function.strict!=="boolean"))throw Error("invalid tool");
   names.add(t.function.name);
  }
 }
 if(value.tool_choice!==undefined&&!["auto","none","required"].includes(value.tool_choice))throw Error("unsupported tool choice");
 const encoded=JSON.stringify(value);
 if(Buffer.byteLength(encoded)>MAX_CHAT_BYTES)throw Error("chat too large");
 return JSON.parse(encoded);
}
export function chatBytes(value){return Buffer.byteLength(JSON.stringify(normalizeChat(value)));}
