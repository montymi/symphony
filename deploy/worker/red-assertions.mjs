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
