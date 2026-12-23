// Parse one bounded test stream at a time. Retain only behavior IDs.
// A title in progress output or a source excerpt is not an assertion failure.
export function assertionIds(text){
 const found=new Set();
 const tag=title=>/(?:^|[^A-Za-z0-9])SPEC_(B[1-9]\d{0,3})(?![A-Za-z0-9])/.exec(title)?.[1];
 let jest,unittest;
 for(const raw of text.split("\n")){
  const line=raw.trim();
  if(!line)continue;
  if(/^[●✕] /.test(line)){
   jest=tag(line);
   unittest=undefined;
  }else if(/^FAIL: test_/.test(line)){
   unittest=tag(line.split(" ",2)[1]);
   jest=undefined;
  }else if(line.startsWith("FAILED ")){
   // pytest's short summary identifies both the test and the cause.
   const [title,reason]=line.split(" - ",2);
   const id=/^FAILED \S+::test_/.test(title)&&tag(title);
   if(id&&/^(?:AssertionError\b|assert\s)/.test(reason??""))found.add(id);
   jest=unittest=undefined;
  }else if(/^(?:FAIL|ERROR|PASS|Tests|Test Suites|Ran)(?:[ :]|$)/.test(line)){
   jest=unittest=undefined;
  }else if(jest){
   // Only the first diagnostic belongs here. A later stack frame often
   // prints the source of an expect() that never ran.
   if(/^(?:Error:\s+)?(?:expect\(|Expected:|Expected value\b)/.test(line))found.add(jest);
   jest=undefined;
  }else if(unittest&&/^AssertionError(?:$|:)/.test(line)){
   found.add(unittest);
   unittest=undefined;
  }
 }
 return [...found];
}

// A test runner that died is not a failing test. Name the known ways one dies, from one bounded stream, so a run
// reports "the runner crashed" and not "your test did not fail". Fixed vocabulary; no output is kept.
const CRASHES=[
 ["pytest_internal",/^INTERNALERROR>/m],
 ["django_unpicklable_failure",/In order to see the traceback, you should install tblib|cannot be pickled|unpicklable/i],
 ["jest_suite_failed_to_run",/^\s*● Test suite failed to run/m],
 ["test_module_import",/^(?:ImportError: Failed to import test module|E\s+ModuleNotFoundError|ERROR collecting )/m],
 ["out_of_memory",/^(?:Killed|MemoryError)\s*$|JavaScript heap out of memory/m],
];
export function runnerCrash(text){
 if(typeof text!=="string")return;
 return CRASHES.find(([,pattern])=>pattern.test(text))?.[0];
}
