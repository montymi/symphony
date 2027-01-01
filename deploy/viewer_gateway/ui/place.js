// Edge replaces the fragment with its own token during pairing. Keep the passive role
// in the fixed path/query, including through sign-in. Never forward the phone's URL.
export const TV = "/ui?tv=1";
const WAIT = TV + "#on=1";
const KEPT = "symphony.tv.return";
const positive = (n) => Number.isSafeInteger(n) && n > 0;

export function address(run, at, seq, range) {
  if (!run || !/^sesh-[a-f0-9]{64}$/.test(run.name) || !positive(run.revision)) return WAIT;
  if (at !== null && (!Number.isSafeInteger(Math.floor(at)) || at < 0)) return WAIT;
  if ((seq !== null && !positive(seq)) || ![0, 60000, 300000].includes(range)) return WAIT;
  const params = new URLSearchParams({ on: "1", run: run.name, rev: run.revision });
  if (at !== null) params.set("at", Math.floor(at));
  if (seq !== null) params.set("seq", seq);
  if (range) params.set("range", range);
  return TV + "#" + params;
}

// One canonical encoding. Reject duplicate, unknown and non-decimal fields, including
// action names. Only an authenticated listing can resolve a place to a run.
export function readPlace(hash) {
  if (!hash || hash.length > 201 || !hash.startsWith("#on=1&")) return null;
  const p = new URLSearchParams(hash.slice(1));
  const run = { name: p.get("run"), revision: Number(p.get("rev")) };
  const at = p.has("at") ? Number(p.get("at")) : null;
  const seq = p.has("seq") ? Number(p.get("seq")) : null;
  const range = Number(p.get("range"));
  if (address(run, at, seq, range) !== TV + hash) return null;
  return { ...run, at, seq, range };
}

// Seeks and playback paint up to ten times a second. The seal debounces for 120 ms,
// so publishing every frame would leave the TV frozen until playback stopped.
export function publisher(setScreenPlace) {
  let last, sent = -Infinity;
  return (run, at, seq, range, playing) => {
    const now = performance.now();
    if (playing && now - sent < 350) return;
    const url = address(run, at, seq, range);
    if (url === last) return;
    last = url;
    sent = now;
    setScreenPlace(url);
  };
}

export function keepForSignIn() {
  try {
    if (readPlace(location.hash)) sessionStorage.setItem(KEPT, location.hash);
    else sessionStorage.removeItem(KEPT);
  } catch { /* Edge can still supply the next position. */ }
}

export function resumeDisplay() {
  if (!new URLSearchParams(location.search).has("resume")) return;
  let hash = location.hash;
  try {
    const kept = sessionStorage.getItem(KEPT);
    sessionStorage.removeItem(KEPT);
    if (!hash && readPlace(kept)) hash = kept;
  } catch { /* Storage may be unavailable. */ }
  history.replaceState(null, "", TV + hash);
}
