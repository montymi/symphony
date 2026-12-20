import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {blobId,treeId,commitId} from "./git-objects.mjs";

test("planned blobs, mixed-mode trees and explicit commits match Git's own object serialization",()=>{
 const dir=mkdtempSync(join(tmpdir(),"symphony-git-objects-"));
 const person={name:"symphony",email:"symphony@users.noreply.github.com",date:"2026-12-19T12:34:56Z"};
 const env={...process.env,GIT_AUTHOR_NAME:person.name,GIT_AUTHOR_EMAIL:person.email,GIT_AUTHOR_DATE:person.date,
  GIT_COMMITTER_NAME:person.name,GIT_COMMITTER_EMAIL:person.email,GIT_COMMITTER_DATE:person.date};
 const git=(args,input)=>{
  const p=spawnSync("git",args,{cwd:dir,input,encoding:"utf8",env});assert.equal(p.status,0,p.stderr);return p.stdout.trim();
 };
 try{
  git(["init","--bare","--quiet"]);
  const content="x=2\n# café\n",blob=git(["hash-object","-w","--stdin"],content);assert.equal(blobId(content),blob);
  const leaf=[{path:"executable",mode:"100755",type:"blob",sha:blob},{path:"link",mode:"120000",type:"blob",sha:blob}];
  const mktree=entries=>git(["mktree","--missing","-z"],entries.map(e=>`${e.mode} ${e.type} ${e.sha}\t${e.path}\0`).join(""));
  const subtree=mktree(leaf);assert.equal(treeId(leaf),subtree);
  const root=[{path:"a",mode:"040000",type:"tree",sha:subtree},{path:"a.c",mode:"100644",type:"blob",sha:blob},
   {path:"é.txt",mode:"100644",type:"blob",sha:blob},{path:"vendor",mode:"160000",type:"commit",sha:"a".repeat(40)}];
  const tree=mktree(root);assert.equal(treeId(root),tree);
  const parent=git(["-c","commit.gpgsign=false","commit-tree",tree],"baseline\n");
  const payload={tree,parents:[parent],author:person,committer:person,message:"Approved change\n\nExact durable intent.\n"};
  assert.equal(commitId(payload),git(["-c","commit.gpgsign=false","commit-tree",tree,"-p",parent],payload.message));
  // a draft brought up to date with its base branch: two parents, in this order, exactly as Git writes them
  const other=git(["-c","commit.gpgsign=false","commit-tree",tree],"upstream\n");
  const merge={...payload,parents:[parent,other]};
  assert.equal(commitId(merge),git(["-c","commit.gpgsign=false","commit-tree",tree,"-p",parent,"-p",other],payload.message));
  for(const parents of [[],[parent,other,parent],[parent,parent],[parent,"nope"]])assert.throws(()=>commitId({...payload,parents}),/invalid Git commit/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
