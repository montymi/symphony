// The reviewed, pinned @vercel/sandbox SDK is installed only in the trusted control plane image.
// Loaded lazily so a missing SDK refuses the run (runtime/validation seam) before any lock or claim.
// vercelWorker and the validation seam both re-check that the returned class has create().
export const loadSandbox=async()=>(await import("@vercel/sandbox")).Sandbox;
