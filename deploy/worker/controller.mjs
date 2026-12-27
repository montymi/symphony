import {testCycle} from "./contract.mjs";
// Trusted controller. All injected operations are privileged; no worker chooses them.
import {planRun,withReservedWorker} from "./lifecycle.mjs";
import {githubReader,githubDiscovery,subconsciousInference} from "./provider-adapters.mjs";
import {applyEdits} from "./edits.mjs";
import {DISCOVERY_MODE} from "./scope-policy.mjs";
import {policy} from "./policy.mjs";
import {contextTools} from "./ariadne.mjs";
import {runnerCrash} from "./red-assertions.mjs";
import {predictedEvent,comparedEvent} from "./scope-prediction.mjs";
import {scopedLimits} from "./envelope.mjs";
import {rebaseProposal} from "./proposal-journal.mjs";
import {validateReceipt,checkConfigHash} from "./validation-receipt.mjs";
import {reportText} from "./repair-checks.mjs";
const BASE_PROOF_MS=6*3600*1000,RESUME_ROUND_WAIT_MS=8*60*1000;
import {validationProgress,validationReason} from "./validation-progress.mjs";

// Verify all cumulative edits against the newly admitted base. An invalid
// newest journal falls back to the already verified submitted PR, never an
// older attempt or a partial rebase. No saved implementation unlocks itself.
// The worker caps the task at 16384 bytes. Append the head and as much of the report as fits (cut on a character
// boundary); undefined when too little room remains to be useful.
export function fitReport(task,head,report,cap=16384){
 const room=cap-Buffer.byteLength(task)-Buffer.byteLength(head)-16;
 let text=report;
 while(text&&Buffer.byteLength(text)>room)text=text.slice(0,Math.floor(text.length*0.9));
 if(!text||(text.length<report.length&&text.length<200))return undefined;
 return task+head+text+(text.length<report.length?"\n[report trimmed]":"");
}
async function replayRefinement({prior,scope,readSource,cycle}){
 if(!prior)return;
 try{
  const originals=Object.create(null);
  for(const path of new Set(prior.state.edits.map(e=>e.path)))originals[path]=await readSource(path);
  const replay=state=>applyEdits({...state,files:scope.files,addable:scope.newFiles,originals});
  replay(prior.state);
  const tests=replay(prior.tests);
  // Tests corrected after the saved proof have none: resume in RED so that they earn their own.
  if(prior.red&&cycle.proves(tests,prior.red))cycle.restore(tests,prior.red);
  return prior;
 }catch{return undefined;}
}
export async function executeApproved({store,claim,repo,session,task,approvedText,contract,parent,seed,initial,files,newFiles=[],readMode,architecture,broker,create,launch,validate,preparePR,writePR,verifyPR,submit,limits,spend,readSource,predictScope,resumeRoundWaitMs=RESUME_ROUND_WAIT_MS}){
 if((readMode!==undefined&&readMode!==DISCOVERY_MODE)||!Array.isArray(files)||!Array.isArray(newFiles)||files.length<1||files.length+newFiles.length>16||new Set([...files,...newFiles]).size!==files.length+newFiles.length||
    [...files,...newFiles].some(p=>typeof p!=="string"||!p||p.length>512||p.split("/").some(x=>!x||[".","..",".git"].includes(x.toLowerCase()))||/[%\\\\\x00-\x1f]/.test(p))||
    typeof task!=="string"||Buffer.byteLength(task)>16384||!task||
    (architecture!==undefined&&(!["available","unavailable"].includes(architecture?.status)||
      (architecture.status==="available"&&(typeof architecture.context!=="string"||!architecture.context||Buffer.byteLength(architecture.context)>12000))))||
    typeof broker!=="string"||!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(broker))throw Error("invalid approved scope");
 // The subject came from dispatchOnce's verified admission, never the worker or ticket text. Bind it to
 // the operator-pinned token authority so a future issuer change cannot reuse another issuer's subject.
 const owner=architecture===undefined?undefined:{issuer:policy().connect.issuer,subject:architecture.subject};
 // The in-run repair loop needs the checks, the pinned source and a place to register; without any of them the run is as before.
 const repairing=typeof validate==="function"&&typeof preparePR==="function"&&typeof readSource==="function"&&store.repairChecks!==undefined;
 if(contract&&!repairing)throw Error("contract checks unavailable");
 const cycle=contract&&testCycle(contract,initial);
 const target=parent?.target;
 let lastGood;
 const plan=planRun(claim,repo),reservation=store.reserve(plan,claim,Date.now(),owner);
 // Checks are for the worker's use, so they end when its sandbox does (planRun sized it), not only when the lease does.
 const workerEnds=Math.min(plan.expiresAt,Date.now()+plan.timeout);
 const scope={files,newFiles,...(readMode===undefined?{}:{readMode})};
 // Optional QA observations never change claim, delivery or validator authority.
 try{if(approvedText)store.quality?.capture(plan.name,approvedText,scope);}catch{}
 // Ariadne's predicted scope is an observation too: which files the requirement brings up, recorded beside the
 // admitted scope. It is never shown to the worker, and no answer, refusal or failure of it changes the run.
 let prediction;
 try{
  prediction=typeof predictScope==="function"?await predictScope({task,repo}):undefined;
  if(prediction&&prediction.status!=="not_granted")store.recordTrace?.(plan.name,"scope.predicted",predictedEvent(prediction,[...files,...newFiles]));
 }catch{prediction=undefined;}
 const restored=!contract&&store.restoreCandidate?.(plan.name,scope);
 let replacements;
 if(restored){
  replacements=restored.replacements;
  try{store.recordTrace?.(plan.name,"checkpoint.reused",{sourceRun:restored.sourceRun,id:restored.id});}catch{}
 }else{
 let streaming=false;
 let result=await withReservedWorker({plan,reservation,create,mark:(...args)=>store.mark(...args),execute:async(vm)=>{
   const contextVerbs=contextTools(architecture,repo.name,readMode,repo.commit);
   const token=store.grantBroker(plan.name,{...scopedLimits(limits,files.length+newFiles.length),contextVerbs,files,...(readMode===undefined?{}:{readMode})});
   try{
     store.grantSpend(plan.name,spend);
     let redRound,usedRounds=0,baseOk=false,agentTask=task;
     const persistRed=()=>{
      if(!parent||!redRound)return;
      try{store.saveRefinementRed(plan.name,scope,contract,redRound,cycle.proof);}
      catch{try{store.recordTrace?.(plan.name,"checkpoint.unavailable",{kind:"red"});}catch{}}
     };
     // What the tests looked like, as the agent sent them, when they were last proven. A later proposal that differs is a
     // correction, which has rounds of its own.
     let provenTests,testsLocked=false;
     const testsOf=state=>!Array.isArray(state?.edits)?undefined:JSON.stringify([state.edits.filter(e=>cycle.tests.includes(e?.path)),
      cycle.tests.map(p=>state.newFiles?.[p]??null)]);
     const phaseOf=state=>!cycle?"validation":cycle.ready&&provenTests!==undefined&&state!==undefined&&testsOf(state)!==provenTests?"correct":cycle.phase;
     const permits=cycle&&(path=>cycle.permits(path)&&!(testsLocked&&cycle.tests.includes(path)));
     if(repairing)store.repairChecks.register(plan.name,{deadline:workerEnds,permits,phase:phaseOf,check:async(state,round,{roundsLeft,phase:budget,next}={})=>{
       const began=Date.now();
       // A later attempt supersedes the previous result, even on the same commit.
       // Clear it before the first await, including for aborted or incomplete rounds.
       lastGood=undefined;
       // The agent's current proposal, held to the same rules as its final one, then the same trusted checks that delivery requires.
       const teller=(round,phase)=>(r,feedback=r.invalid?{reason:"proposal"}:{})=>{
         const {passed,failed}=r;
         const detail=failed?{on:failed.on,check:failed.name,outcome:failed.outcome}:passed?{}:{incomplete:true};
         try{store.recordTrace?.(plan.name,"checks.finished",{round,phase,passed,...detail,...feedback});}catch{}
         return {passed,text:reportText({round,roundsLeft,...r})};
       };
       const refused=(text,feedback)=>{
         const report=teller(round,!cycle?"validation":cycle.phase)({passed:false,invalid:true},feedback);
         return {passed:false,ran:false,text:text??report.text};
       };
       // One run of the trusted checks on `tried`, in one phase.
       const run=async(tried,phase,round,correcting)=>{
         const say=teller(round,phase),proving=phase==="red";
         const onProgress=validationProgress(store,plan.name,repo,contract,round,phase);
         const prepared=await preparePR({repo,target,replacements:tried,claim,run:plan.name,title:task.split("\n")[0],session,files,newFiles,readMode});
         const failures=[];
         // The base is the same commit every round: once a trusted receipt shows its checks passed (in this run, or recently in
         // another run on the same base tree and check config), a round proves only the candidate. Delivery still runs both.
         const skipBase=baseOk||store.baseProven?.({repo:repo.name,base:repo.commit,baseTree:prepared.baseTree,configHash:checkConfigHash(repo.name),
          since:Date.now()-BASE_PROOF_MS})===true;
         const receipt=await validate({repo,replacements:tried,claim,plan:prepared,onProgress,onFailure:o=>failures.push(o),
          ...(skipBase?{skipBase:true}:{}),...(proving?{continueRed:cycle.mapped}:{})});
         const [failure]=failures;
         validateReceipt(receipt,prepared,{requirePassed:false});
         if(!skipBase&&receipt.cleanup==="stopped"&&receipt.checks.filter(c=>c.on==="base").every(c=>c.outcome==="passed"))baseOk=true;
         // The viewer and contract use only the content-free receipt.
         try{store.saveValidationRound?.(plan.name,round,prepared,receipt);}catch{}
         const bad=receipt.checks.find(c=>!["passed","not_run"].includes(c.outcome));
         const failed=bad&&{on:bad.on,name:bad.name,outcome:bad.outcome,output:failure?.name===bad.name&&failure.on===bad.on?failure.output:""};
         if(phase==="before"){
          const accepted=cycle.before(tried,receipt,skipBase);
          const report=say(failed?{passed:false,failed}:{passed:accepted},{before:accepted?"recorded":"missing"});
          return {accepted,passed:false,text:accepted?
           "BEFORE recorded: those tests pass on the code as it is today. Now edit each of them to its new Then, add the tests for the other rows, and run the checks again. They must fail.":
           "BEFORE missing. The tests of the rows with a Was must pass on the code as it is today, and be the only change. Do not implement yet.\n"+report.text};
         }
         if(proving){
          const accepted=cycle.red(tried,receipt,failures,skipBase);
          if(accepted){
           redRound=round;
           provenTests=testsOf(state);
           if(streaming)persistRed();
          }
          const matched=[...new Set(failures.flatMap(cycle.matches))];
          const missing=contract.cases.map(c=>c.id).filter(id=>!matched.includes(id));
          const diagnostic=failures.find(f=>!cycle.mapped(f))??failure??bad;
          const report=say({passed:false,...(diagnostic?{failed:diagnostic}:{})},
           {red:accepted?"recorded":"missing",matched,missing});
          // A runner that died reports no assertion at all. Say so, to the agent and in the trace, instead of "RED missing".
          const crash=accepted?undefined:failures.map(f=>runnerCrash(f.output)).find(Boolean);
          if(crash)try{store.recordTrace?.(plan.name,"check.crashed",{round,cause:crash});}catch{}
          const reason=crash?" The test runner crashed ("+crash+") before it could report a failing assertion, so no test was judged. "+
            "This is the runner or its setup, not your assertion: fix an import or collection error in your tests if there is one; otherwise it needs the owner."
           :missing.length?" No matching assertion for "+missing.join(", ")+".":" Check the baseline, suite results and cleanup.";
          const next=accepted?"RED recorded. Preserve the test files exactly. "+(correcting?"Your implementation was left out of this round: run the checks again to test it.":"Now implement the contracted fixes."):
           "RED missing."+reason+" Make each SPEC_B test fail on its own assertion. Setup and lookup errors do not count. "+
           (correcting?"Your changed tests do not count until they do."+(roundsLeft?"":" You have no corrections left: put the test files back exactly as they were when RED was last recorded."):"Do not implement yet.");
          return {accepted,passed:false,text:next+"\n"+report.text};
         }
         if(bad)return say({passed:false,failed});
         // A candidate-only round is progress, not delivery evidence: leave lastGood unset so delivery validates both sides.
         if(skipBase){
          validateReceipt(receipt,prepared,{candidateOnly:true});
          // Only a receipt that also shows the base passing (the seam ran it anyway) is delivery evidence.
          if(receipt.checks.every(c=>c.outcome==="passed"))lastGood={head:prepared.head,validation:validateReceipt(receipt,prepared)};
          return say({passed:true});
         }
         // Use the delivery guard before reporting success or caching the round.
         validateReceipt(receipt,prepared);
         lastGood={head:prepared.head,validation:receipt};
         return say({passed:true});
       };
       if(!state||!Array.isArray(state.edits)||(state.newFiles!==undefined&&(typeof state.newFiles!=="object"||state.newFiles===null||Array.isArray(state.newFiles))))return refused();
       const originals={};
       let at=round,phase=!cycle?"validation":cycle.phase;
       try{
         for(const path of new Set(state.edits.map(e=>e?.path)))if(!files.includes(path))return refused();
         for(const path of new Set(state.edits.map(e=>e.path)))originals[path]=await readSource(path);
         let candidate;
         try{candidate=applyEdits({edits:state.edits,newFiles:state.newFiles??{},files,addable:newFiles,originals});}
         catch(error){teller(round,phase)({passed:false},{reason:validationReason(error)});return {passed:false,ran:false,text:reportText({passed:false,round,roundsLeft,invalid:true})};}
         if(cycle){
          try{cycle.check(candidate);}
          catch(error){
           const steps=error?.detail==="test_steps_missing"?" "+error.cases.join(", ")+": the test does not carry its row. In each named test write the row's own words as comments, in order: "+
            "Given, then When above the code that acts, then Then above the code that asserts"+(cycle.phase==="before"?". For now, Then takes the words after Was.":"."):"";
           return refused((cycle.phase==="green"?"Keep the regression tests, each with its SPEC_B number, and change only contracted sources.":
            cycle.phase==="before"?"Propose only the tests of the rows that have a Was, each with its SPEC_B number, before anything else.":
            "Propose only the mapped tests, each with its SPEC_B number, before implementation.")+steps,{reason:"contract"});
          }
         }
         // A test changed after RED has no proof. Prove it again with the sources as they were, then, in this same round, try the
         // agent's implementation against it.
         const correcting=!!cycle?.ready&&!cycle.unchanged(candidate);
         if(!correcting)return await run(candidate,phase,round,false);
         phase="red";
         const old=cycle.redView(candidate),red=await run(old,phase,round,true);
         const implemented=Object.keys(candidate).some(p=>candidate[p]!==old[p]);
         const spare=Date.now()+Math.ceil((Date.now()-began)*1.25)+30000<=workerEnds;
         let report=red;
         if(red.accepted&&implemented&&spare&&next){
          phase="green";at=next();
          try{store.recordTrace?.(plan.name,"checks.started",{round:at});}catch{}
          const green=await run(candidate,phase,at,false);
          report={...green,text:"The corrected tests fail on the old code, as they must. "+(green.passed?"":"Then your implementation was tried against them. ")+green.text};
         }
         // The last correction is spent on tests that are proven. Another change could never be, and would lose the whole run.
         testsLocked=budget==="correct"&&roundsLeft===0&&red.accepted;
         return {passed:report.passed,text:report.text,...(testsLocked?{testsLocked:true}:{})};
       }catch(error){
         return teller(at,phase)({passed:false},{reason:validationReason(error)});
       }
     }});
     const previous=!contract&&store.previousProposal?.(plan.name,scope);
     if(previous&&typeof readSource==="function"){
      const rebased=await rebaseProposal(previous.state,scope,readSource);
      seed={...rebased,parent:previous.parent,head:previous.head};
     }
     if(parent){
      const prior=await replayRefinement({prior:store.previousRefinement?.(plan.name,scope,contract),scope,readSource,cycle});
      if(prior){
       if(!cycle.ready&&prior.implementation){
        // A pre-upgrade journal has no authenticated phase. Reproduce RED
        // against the submitted sources, spending one normal bounded round.
        const attempt=store.repairChecks.start(plan.name,prior.tests);
        if(attempt.status==="started"){
         usedRounds=attempt.round;
         try{store.recordTrace?.(plan.name,"checks.started",{round:attempt.round});}catch{}
         await store.repairChecks.wait(plan.name,attempt.id);
        }
       }
       // A GREEN resume already holds a verified RED and a saved implementation. Check that candidate now, before the agent
       // starts, so its first message is a real failure report instead of a long read-and-guess. Bounded: a slow or failed round
       // never blocks the agent, which then runs exactly as before. The round counts against the agent's rounds.
       if(cycle.ready&&usedRounds===0&&prior.implementation&&(prior.state.edits.length||Object.keys(prior.state.newFiles).length)){
        const attempt=store.repairChecks.start(plan.name,structuredClone(prior.state));
        if(attempt.status==="started"){
         usedRounds=attempt.round;
         try{store.recordTrace?.(plan.name,"checks.started",{round:attempt.round,reason:"resume"});}catch{}
         // Poll rather than wait(): wait() holds a timer to the worker deadline, which an abandoned wait would leak.
         const until=Math.min(Date.now()+resumeRoundWaitMs,workerEnds);
         let done;
         for(;;){
          const r=store.repairChecks.poll(plan.name,attempt.id);
          if(r.status!=="running"){done=r;break;}
          if(Date.now()>=until)break;
          await new Promise(resolve=>setTimeout(resolve,Math.max(1,Math.min(500,until-Date.now()))));
         }
         const left=Math.max(0,Math.round((workerEnds-Date.now())/60000));
         if(done?.status==="done"){
          // The worker caps the task at 16384 bytes, and the approved text may already fill most of it. Trim the report to
          // the room left (by bytes, on a character boundary) and skip it when too little remains to be useful.
          const head="\n\nThe repository's checks were already run on your saved edits (round "+done.round+"; "+done.roundsLeft+" more round"+
           (done.roundsLeft===1?"":"s")+" available; about "+left+" minutes remain). Their result follows. Do not run them again until you have changed something.\n";
          const fitted=fitReport(task,head,String(done.report.text));
          if(fitted)agentTask=fitted;
          else try{store.recordTrace?.(plan.name,"checks.resume_unreported",{round:attempt.round,reason:"no_room"});}catch{}
         }
         else try{store.recordTrace?.(plan.name,"checks.resume_unreported",{round:attempt.round});}catch{}
        }
       }
       seed={parent:prior.parent,head:prior.head,dropped:0,phase:cycle.ready?"green":"red",
        implementationWithheld:prior.implementation&&!cycle.ready,
        state:cycle.ready?prior.state:prior.tests};
      }
     }
     if(cycle?.ready)provenTests??=testsOf(seed?.state);
     if(Date.now()>=workerEnds)throw Error("worker deadline");
     streaming=store.startProposalJournal?.(plan.name,scope,seed,Date.now(),contract)===true;
     if(parent&&!streaming)throw Error("parent proposal unavailable");
     if(streaming&&redRound)persistRed();
     if(streaming&&seed)try{store.recordTrace?.(plan.name,"proposal.resumed",{sourceRun:seed.parent,inherited:seed.state.edits.length+Object.keys(seed.state.newFiles).length,dropped:seed.dropped,
      ...(seed.phase?{phase:seed.phase}:{}),...(seed.implementationWithheld?{implementationWithheld:true}:{}),
      ...(cycle?.ready?{redRun:cycle.proof.redRun??plan.name,redRound:cycle.proof.redRound??redRound}:{})});}catch{}
     return await launch(vm,{config:{broker,run:plan.name,repo:repo.name,commit:repo.commit,task:agentTask,files,...(contextVerbs.length?{contextVerbs}:{}),...(streaming?{proposalJournal:true}:{}),...(repairing?{repairRounds:Math.max(1,store.repairChecks.left(plan.name))}:{}),...(readMode===undefined?{}:{readMode}),...(Number.isSafeInteger(limits?.maxOutputTokens)?{maxOutputTokens:limits.maxOutputTokens}:{}),...(newFiles.length?{newFiles}:{}),...(architecture?.status==="available"?{architecture:architecture.context}:{})},token});
   }finally{store.repairChecks?.unregister(plan.name);store.revokeBroker(plan.name);}
 }});
 if(!result||result.run!==plan.name||result.repo!==repo.name||result.commit!==repo.commit)throw Error("invalid worker proposal");
 if(streaming){
  if(Object.keys(result).sort().join()!=="commit,journal,repo,run")throw Error("invalid journal completion");
  result={run:result.run,repo:result.repo,commit:result.commit,...store.finishProposalJournal(plan.name,result.journal)};
 }else if(result.journal!==undefined)throw Error("unexpected journal completion");
 if(result.edits!==undefined){
  // The worker proposes edits; the controller applies them to the pinned commit's real files, read with its own token.
  if(result.replacements!==undefined||typeof readSource!=="function"||!Array.isArray(result.edits))throw Error("invalid worker proposal");
  const originals={};
  for(const path of new Set(result.edits.map(e=>e?.path))){
   if(!files.includes(path))throw Error("invalid worker proposal");
   originals[path]=await readSource(path);
  }
  try{replacements=applyEdits({edits:result.edits,newFiles:result.newFiles,files,addable:newFiles,originals});}
  catch{throw Error("invalid worker proposal");}
 }else{
  replacements=result.replacements;
  if(!replacements||typeof replacements!=="object"||Array.isArray(replacements)||
    !Object.keys(replacements).length||Buffer.byteLength(JSON.stringify(replacements))>65536||
    Object.entries(replacements).some(([p,v])=>(!files.includes(p)&&!newFiles.includes(p))||typeof v!=="string"||v.includes("\x00")))throw Error("invalid worker proposal");
 }
 }
 // Each changed file, inside the prediction or outside it. Recorded, never refused: the admitted scope decides.
 try{const compared=comparedEvent(prediction,Object.keys(replacements));if(compared)store.recordTrace?.(plan.name,"scope.compared",compared);}catch{}
 if(Date.now()>=plan.expiresAt-30000||store.get(plan.name)?.state!=="stopped")throw Error("claim expired or cleanup unconfirmed");
 if(typeof preparePR!=="function"||typeof verifyPR!=="function")throw Error("validation receipt runtime missing");
 const proof=cycle?.finish(replacements);
 // The pull request lists each accepted row with its files and how it was proven, and says when a test was corrected on the way.
 const acceptance=contract&&{cases:contract.cases.map(({id,source,test,was})=>({id,source,test,edit:!!was})),corrections:proof.corrections??0};
 const deliveryArgs={repo,target,replacements,claim,run:plan.name,title:task.split("\n")[0],session,files,newFiles,readMode,...(acceptance?{acceptance}:{})};
 const prepared=await preparePR(deliveryArgs);
 if(restored&&(prepared.tree!==restored.tree||prepared.baseTree!==restored.baseTree))throw Error("restored candidate tree mismatch");
 // Optional preservation occurs only after the worker is stopped and its exact
 // Git candidate is prepared, but before validation. No checkpoint adds authority.
 try{
  const id=restored||contract?undefined:store.saveCandidateCheckpoint?.(plan.name,prepared,replacements);
  if(id)store.recordTrace?.(plan.name,"checkpoint.saved",{id,kind:"candidate-only"});
 }catch{
  // A disabled/unavailable checkpoint cannot substitute for independent validation
  // or block an otherwise valid delivery. Never put source or exception text in trace.
  try{store.recordTrace?.(plan.name,"checkpoint.unavailable",{kind:"candidate-only"});}catch{}
 }
 // A passing round on exactly this commit already is the independent validation of it; anything else is validated now.
 const reuse=lastGood?.head===prepared.head;
 const deliveryProgress=validationProgress(store,plan.name,repo,contract,0,"delivery");
 let validation;
 try{
  validation=reuse?lastGood.validation:await validate({repo,replacements,claim,plan:prepared,onProgress:deliveryProgress});
  store.saveValidationReceipt(plan.name,prepared,validation);
  if(!reuse)deliveryProgress({stage:"complete"});
 }catch(error){
  if(!reuse)deliveryProgress({stage:"incomplete",error});
  throw error;
 }
 if(contract){
  validateReceipt(validation,prepared);
  store.quality.contract(plan.name,contract,proof,validation);
  if(parent)await parent.verify();
 }
 try{store.quality?.candidate(plan.name,prepared,replacements,validation);}catch{}
 store.requireValidationReceipt(plan.name,{...prepared,validation});
 if(Date.now()>=plan.expiresAt-30000)throw Error("claim expired");
 store.beginDelivery(plan.name);
 const journal={save:p=>store.saveDeliveryIntent(plan.name,p),attempt:()=>store.beginPRAttempt(plan.name)};
 const pr=await writePR({...deliveryArgs,prepared,validation,journal});
 if(typeof pr!=="string"||!pr.startsWith("https://github.com/"+repo.name+"/pull/")||!/^\d+$/.test(pr.split("/").at(-1)))throw Error("invalid PR reference");
 store.recordPR(plan.name,pr);
 const written=store.getDeliveryIntent(plan.name);
 store.requireValidationReceipt(plan.name,written);
 if(await verifyPR(written,pr)!==true)throw Error("validated PR head unconfirmed");
 if(Date.now()>=plan.expiresAt-30000)throw Error("claim expired after PR creation; reconcile recorded receipt");
 if(await submit({claim,pr})!==true)throw Error("submission not confirmed; reconcile manually");
 store.markSubmitted(plan.name,pr);
 return {run:plan.name,pr};
}
export function controllerProviders({store,githubToken,discoveryToken,provider}){
 return {readFile:op=>op.readMode===DISCOVERY_MODE
  ?githubDiscovery({token:discoveryToken,repo:op.repo,commit:op.commit})(op)
  :githubReader({token:githubToken,repo:op.repo,commit:op.commit})(op),
 infer:subconsciousInference({...provider,reserveSpend:(op,cost)=>store.reserveSpend(op,cost),settleSpend:(op,o)=>store.settleSpend(op,o)})};
}
