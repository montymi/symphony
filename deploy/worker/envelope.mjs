// The run envelope (docs/contracts/run-envelope.md). One definition of the result bound, so the sandbox wrapper, the
// launcher's read and the worker's own budget cannot disagree: a result that passes the worker's budget but dies at the
// wrapper is exactly how run 1 was lost. The Python worker repeats RESULT_BUDGET and MAX_NEW_FILE, and a test fails when it differs.
export const RESULT_MAX_BYTES=1048576;     // what the wrapper lets the worker write, and the launcher reads
export const RESULT_BUDGET_BYTES=1000000;  // the worker's budget: the serialized result, with headroom for JSON framing
export const MAX_NEW_FILE_BYTES=262144;    // one new file's complete text; equals the per-file cap after edits
export const ENVELOPE_IN_BYTES=65536;      // the launch envelope into the sandbox (unchanged)

// The minimum run size: a floor on the broker grant computed from the signed scope (paths = existing + new, at most 16).
// The operator's variables stay the base; the scope only raises a limit.
export function runFloor(paths){
 if(!Number.isSafeInteger(paths)||paths<1||paths>16)throw Error("invalid scope size");
 return Object.freeze({calls:40+20*paths,reads:20+10*paths});
}
export function scopedLimits(limits,paths){
 const f=runFloor(paths);
 return {...limits,calls:Math.max(Number.isSafeInteger(limits?.calls)?limits.calls:0,f.calls),reads:Math.max(Number.isSafeInteger(limits?.reads)?limits.reads:0,f.reads)};
}
