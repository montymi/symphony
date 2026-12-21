// A recorded round in which every base check passed on this exact base tree under this exact check config (and the sandbox
// stopped), newer than `since`. Evidence only that the unchanged base was green; never delivery evidence on its own.
export function baseProven(db,{repo,base,baseTree,configHash,since}){
 if(!Number.isSafeInteger(since))return false;
 for(const row of db.prepare("SELECT receipt FROM validation_rounds WHERE finished_at>=? ORDER BY finished_at DESC LIMIT 60").all(since)){
  let r;try{r=JSON.parse(row.receipt);}catch{continue;}
  if(r?.repo!==repo||r.base!==base||r.baseTree!==baseTree||r.configHash!==configHash||r.cleanup!=="stopped"||!Array.isArray(r.checks))continue;
  const baseChecks=r.checks.filter(c=>c?.on==="base");
  if(baseChecks.length&&baseChecks.length*2===r.checks.length&&baseChecks.every(c=>c.outcome==="passed"&&c.commit===base&&c.tree===baseTree))return true;
 }
 return false;
}
