// Git's object serialization, for functional interoperability with the GitHub Git-data API.
// Compute the expected immutable object ids before any remote write.
import {createHash} from 'node:crypto';
const SHA=/^[0-9a-f]{40}$/;
const object=(type,body)=>createHash('sha1').update(Buffer.from(`${type} ${body.length}\0`)).update(body).digest('hex');
export const blobId=content=>object('blob',Buffer.from(content));
export function treeId(entries){
 const modes={tree:['040000'],blob:['100644','100755','120000'],commit:['160000']};
 const names=new Set();
 for(const e of entries){
  if(typeof e.path!=='string'||!e.path||!e.path.isWellFormed()||/[\0/]/.test(e.path)||names.has(e.path)||
     !modes[e.type]?.includes(e.mode)||!SHA.test(e.sha))throw Error('invalid Git tree');
  names.add(e.path);
 }
 const key=e=>Buffer.from(e.path+(e.type==='tree'?'/':''));
 const chunks=[...entries].sort((a,b)=>Buffer.compare(key(a),key(b))).flatMap(e=>[
  Buffer.from(`${e.mode.replace(/^0/,'')} ${e.path}\0`),Buffer.from(e.sha,'hex')]);
 return object('tree',Buffer.concat(chunks));
}
export function commitBytes(payload){
 if(!SHA.test(payload.tree)||!Array.isArray(payload.parents)||payload.parents.length<1||payload.parents.length>2||!payload.parents.every(x=>SHA.test(x))||new Set(payload.parents).size!==payload.parents.length)throw Error('invalid Git commit');
 const who=person=>{
  if(!person||typeof person.name!=='string'||typeof person.email!=='string'||/[\r\n<>\0]/.test(person.name+person.email)||
     !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(person.date))throw Error('invalid Git identity');
  const epoch=Date.parse(person.date)/1000;
  if(!Number.isSafeInteger(epoch))throw Error('invalid Git date');
  return `${person.name} <${person.email}> ${epoch} +0000`;
 };
 if(typeof payload.message!=='string'||!payload.message.endsWith('\n')||!payload.message.isWellFormed())throw Error('invalid Git message');
 return Buffer.from(`tree ${payload.tree}\n${payload.parents.map(x=>`parent ${x}\n`).join('')}author ${who(payload.author)}\ncommitter ${who(payload.committer)}\n\n${payload.message}`);
}
export function commitId(payload){
 return object("commit",commitBytes(payload));
}
