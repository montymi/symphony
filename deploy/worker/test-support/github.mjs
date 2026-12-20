// Stateful GitHub Git-data/PR fixture. Object ids are checked against Git separately.
import assert from "node:assert/strict";
import {blobId,treeId,commitId} from "../git-objects.mjs";
export const commit="b".repeat(40),blob=blobId("x=1\n");
const entries=[{path:"a.py",mode:"100644",type:"blob",sha:blob}];
export const tree=treeId(entries);
export function memoryJournal(){
 let p,attempted=false;
 return {save:async plan=>{p=structuredClone(plan);return {...p,prAttempted:attempted};},
  attempt:async()=>{if(attempted)return false;attempted=true;return true;},
  get plan(){return p?{...structuredClone(p),prAttempted:attempted}:undefined;}};
}
export function gitMock({repo="montymi/sesh",base="main",read="read",write="write",initial=entries}={}){
 const calls=[],root="https://api.github.com/repos/"+repo;
 const trees=new Map([[treeId(initial),structuredClone(initial)]]),blobs=new Map([[blob,"x=1\n"]]),commits=new Map([[commit,{sha:commit,tree:{sha:treeId(initial)}}]]);
 const refs=new Map([[base,commit]]),prs=[];
 const state={calls,trees,blobs,commits,refs,prs,hook:undefined};
 const response=(data,status=200)=>new Response(JSON.stringify(data),{status});
 state.fetcher=async(url,opts)=>{
  assert.ok(url.startsWith(root));const path=url.slice(root.length),method=opts.method??"GET",body=opts.body?JSON.parse(opts.body):undefined;
  const auth=opts.headers.Authorization;
  // Source reads use the read credential; pull requests (read or write) and every mutation use the write credential.
  assert.equal(auth,method==="GET"&&!path.startsWith("/pulls")?"Bearer "+read:"Bearer "+write);
  const call={path,method,body,auth};calls.push(call);
  let data,status=200;
  if(path===""&&method==="GET")data={default_branch:base};
  else if(path.startsWith("/git/ref/heads/")&&method==="GET"){
   const name=path.slice("/git/ref/heads/".length),sha=refs.get(name);
   data=sha?{ref:"refs/heads/"+name,object:{sha}}:{};if(!sha)status=404;
  }else if(path.startsWith("/git/commits/")&&method==="GET"){data=commits.get(path.split("/").at(-1));if(!data)status=404;}
  else if(path.startsWith("/git/trees/")&&method==="GET"){
   const sha=path.split("/").at(-1),t=trees.get(sha);data={sha,truncated:false,tree:t?.map(e=>({...e,...(e.type==="blob"?{size:Buffer.byteLength(blobs.get(e.sha)??"")}:{})}))};if(!t)status=404;
  }else if(path.startsWith("/git/blobs/")&&method==="GET"){
   const sha=path.split("/").at(-1),content=blobs.get(sha);data={sha,size:Buffer.byteLength(content??""),encoding:"base64",content:Buffer.from(content??"").toString("base64")};if(content===undefined)status=404;
  }else if(path==="/git/blobs"&&method==="POST"){
   assert.equal(body.encoding,"utf-8");const sha=blobId(body.content);blobs.set(sha,body.content);data={sha};
  }else if(path==="/git/trees"&&method==="POST"){
   assert.deepEqual(Object.keys(body),["tree"]);const sha=treeId(body.tree);trees.set(sha,structuredClone(body.tree));data={sha};
  }else if(path==="/git/commits"&&method==="POST"){
   const sha=commitId(body);data={sha,tree:{sha:body.tree},parents:body.parents.map(sha=>({sha}))};commits.set(sha,data);
  }else if(path==="/git/refs"&&method==="POST"){
   const name=body.ref.slice("refs/heads/".length);assert.match(name,/^montymi\/[a-z0-9-]+\/[1-9][0-9]*\/[a-z0-9-]+$/);
   if(refs.has(name)){status=422;data={};}else{refs.set(name,body.sha);data={ref:body.ref,object:{sha:body.sha}};}
  }else if(path.startsWith("/pulls?")&&method==="GET"){
   const q=new URLSearchParams(path.split("?")[1]);assert.equal(q.get("state"),"all");
   data=prs.filter(p=>p.head.ref===q.get("head").split(":")[1]&&p.base.ref===q.get("base")).map(p=>({number:p.number}));
  }else if(path==="/pulls"&&method==="POST"){
   const number=prs.length+7;data={...body,number,state:"open",html_url:"https://github.com/"+repo+"/pull/"+number,
    head:{sha:refs.get(body.head),ref:body.head,repo:{full_name:repo}},base:{sha:refs.get(body.base),ref:body.base,repo:{full_name:repo}}};prs.push(data);
  }else if(/^\/pulls\/\d+$/.test(path)&&method==="GET"){data=prs.find(p=>p.number===Number(path.split("/").at(-1)));if(!data)status=404;}
  else if(path.startsWith("/compare/")&&method==="GET"){
   const [from,to]=path.slice("/compare/".length).split("?")[0].split("...");
   data=state.compare?.(from,to);if(!data)status=404;
  }
  else throw Error("unexpected "+method+" "+path);
  const override=await state.hook?.(call,data,status);
  return override??response(data??{},status);
 };
 return state;
}
