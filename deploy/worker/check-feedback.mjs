// Advisory counters only. Sandbox output is untrusted and must never become
// viewer text, proof of a passing check, or the contract's regression evidence.
import {Writable} from "node:stream";
import {StringDecoder} from "node:string_decoder";

const MAX_BYTES=1048576,MAX_LINE=2048,MAX_SAMPLES=16,SAMPLE_MS=4000;

export function checkFeedback(onSample){
 const stats={},specs=new Set();
 let remaining=MAX_BYTES,closed=false,timer,dirty=false,count=0,ran=false;
 function snapshot(){
  return {...(Object.keys(stats).length?{stats:{...stats}}:{}),...(specs.size?{specs:[...specs]}:{})};
 }
 function sample(){
  timer=undefined;
  if(closed||!dirty||count>=MAX_SAMPLES||typeof onSample!=="function")return;
  count++;
  dirty=false;
  timer=setTimeout(sample,SAMPLE_MS);
  timer.unref?.();
  try{Promise.resolve(onSample(snapshot())).catch(()=>{});}catch{}
 }
 function set(key,n){
  if(n>=0&&n<=999999&&stats[key]!==n){stats[key]=n;dirty=true;}
 }
 function dots(s){
  for(const ch of s){
   const key=ch==="."?"passed":ch==="F"?"failed":ch==="E"?"errors":"skipped";
   set(key,(stats[key]??0)+1);
  }
 }
 function line(raw){
  const s=raw.replace(/\x1b\[[0-9;]*m/g,"").trim();
  if(!s)return;
  let m;
  if((m=/^Found (\d{1,6}) test(?:s|\(s\))?\.$/.exec(s)))set("tests",+m[1]);
  else if((m=/^Ran (\d{1,6}) tests? in [0-9.]+s$/.exec(s))){set("tests",+m[1]);ran=true;}
  else if(ran&&/^(?:OK|FAILED)(?: \([\w ,=]+\))?$/.test(s)){
   let passed=stats.tests;
   for(const [label,key] of [["failures","failed"],["errors","errors"],["skipped","skipped"]]){
    const n=Number(new RegExp("\\b"+label+"=(\\d{1,6})\\b").exec(s)?.[1]??0);
    if(n||stats[key]!==undefined)set(key,n);
    passed-=n;
   }
   if(s.startsWith("OK")||passed<stats.tests)set("passed",passed);
  }else if(/^Tests:\s+/.test(s)){
   for(const [,n,key] of s.matchAll(/\b(\d{1,6}) (failed|passed|skipped|total)\b/g))set(key==="total"?"tests":key,+n);
  }else if(/^Collecting \S/.test(s))set("packages",(stats.packages??0)+1);
  else if(s.startsWith("Successfully installed "))set("packages",s.split(/\s+/).length-2);
  else if((m=/^added (\d{1,6}) packages?\b/.exec(s)))set("packages",+m[1]);
  else if(/^[.FEs]+$/.test(s))dots(s);
  else if(specs.size<24&&/^(?:(?:FAIL|ERROR): test_|FAILED \S+::test_|[●✕] )/.test(s)){
   const id=/SPEC_(B[1-9]\d{0,3})(?![A-Za-z0-9])/.exec(s)?.[1];
   if(id&&!specs.has(id)){specs.add(id);dirty=true;}
  }
 }
 // Separate buffers prevent a partial stdout line joining unrelated stderr.
 // Discard an oversized line through its delimiter. Never parse its tail.
 function sink(){
  const decoder=new StringDecoder("utf8");
  let pending="",discard=false;
  function consume(text){
   let start=0;
   for(let i=0;i<=text.length;i++){
    if(i<text.length&&text[i]!=="\n"&&text[i]!=="\r")continue;
    if(pending.length+i-start>MAX_LINE)discard=true;
    if(!discard)pending+=text.slice(start,i);
    if(i===text.length)break;
    if(!discard)line(pending);
    pending="";discard=false;start=i+1;
   }
   // unittest flushes results without line endings. A single F, E or s
   // could be the beginning of a reporter header. Wait for its next byte.
   if(!discard&&!ran&&(pending==="."||/^[.FEs]{2,}$/.test(pending))){
    dots(pending);pending="";
   }
  }
  const stream=new Writable({decodeStrings:false,write(chunk,enc,done){
   try{
    if(!closed&&remaining>0){
     remaining-=Buffer.byteLength(chunk);
     if(remaining>=0)consume(typeof chunk==="string"?chunk:decoder.write(chunk));
     if(!timer&&dirty)sample();
    }
   }catch{} // A broken progress stream must not stop a check.
   done();
  }});
  stream.on("error",()=>{});
  return {stream,flush:()=>consume(decoder.end()+"\n")};
 }
 const out=sink(),err=sink();
 return {stdout:out.stream,stderr:err.stream,finish(){
  if(!closed){
   closed=true;
   clearTimeout(timer);
   out.flush();err.flush();
  }
  return snapshot();
 }};
}
