// Trusted controller only. Never expose this module as a worker-callable API.
// The caller must persist the claim/run reservation before calling this function.
import { options } from "./probe.mjs";

const hex = (v,n) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
export function planRun(claim, repo, now = Date.now()) {
  if (!claim || claim.service !== "symphony" ||
      !Number.isSafeInteger(claim.id) || claim.id < 1 ||
      !Number.isSafeInteger(claim.claim_id) || claim.claim_id < 1 ||
      !Number.isSafeInteger(claim.ready_revision) || claim.ready_revision < 1 ||
      typeof claim.text_hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(claim.text_hash) ||
      !hex(claim.nonce,32)) throw Error("invalid claim binding");
  if (!repo || !/^montymi\/[a-zA-Z0-9_.-]+$/.test(repo.name) ||
      !hex(repo.commit,40)) throw Error("invalid repository binding");
  const expiry = Date.parse(claim.expires_at);
  const timeout = Math.min(600_000, expiry - now - 30_000);
  if (!Number.isFinite(timeout) || timeout < 10_000) throw Error("claim lease too short");
  const name = "sesh-" + claim.id + "-" + claim.ready_revision + "-" + claim.nonce;
  return Object.freeze({name, repo: Object.freeze({...repo}), timeout, expiresAt: expiry});
}

export async function withReservedWorker({plan, reservation, create, mark, execute}) {
  // Reservation must be made durably by trusted caller, not supplied by a model.
  if (!reservation || reservation.name !== plan.name || reservation.state !== "reserved")
    throw Error("missing durable reservation");
  // Persist ambiguous starting state BEFORE provider request; no retry on error.
  await mark("starting", plan.name);
  let vm;
  try {
    vm = await create({...options(), name:plan.name, timeout:plan.timeout});
    await mark("running", plan.name);
    return await execute(vm, plan);
  } finally {
    if (vm) {
      await mark("stopping", plan.name).catch(()=>{});
      await vm.stop();
      // Provider stop is not sufficient to permit automatic recovery.
      await mark("stopped", plan.name);
    }
    // If creation fails ambiguously, leave starting state for reconciliation.
  }
}
