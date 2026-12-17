// Trusted controller only. Never expose this module as a worker-callable API.
// The caller must persist the claim/run reservation before calling this function.
import { options } from "./probe.mjs";
import { createHash } from "node:crypto";
import { isRepo } from "./repo-policy.mjs";
import { policy } from "./policy.mjs";

const hex = (v,n) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
// A sandbox may live as long as the claim lease allows, up to this. The lease (30 minutes) is what binds in practice.
export const MAX_SANDBOX_MS = 2_400_000;

export function planRun(claim, repo, now = Date.now()) {
  if (!claim || claim.service !== policy().service.id ||
      !Number.isSafeInteger(claim.id) || claim.id < 1 ||
      !Number.isSafeInteger(claim.claim_id) || claim.claim_id < 1 ||
      !Number.isSafeInteger(claim.ready_revision) || claim.ready_revision < 1 ||
      typeof claim.text_hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(claim.text_hash) ||
      !hex(claim.nonce,32)) throw Error("invalid claim binding");
  if (!repo || !isRepo(repo.name) ||
      !hex(repo.commit,40)) throw Error("invalid repository binding");
  const expiry = Date.parse(claim.expires_at);
  const timeout = Math.min(MAX_SANDBOX_MS, expiry - now - 30_000);
  if (!Number.isFinite(timeout) || timeout < 10_000) throw Error("claim lease too short");
  const binding = JSON.stringify([claim.id, claim.claim_id, claim.ready_revision, claim.text_hash, claim.nonce, repo.name, repo.commit]);
  const name = "sesh-" + createHash("sha256").update(binding).digest("hex");
  return Object.freeze({name, repo: Object.freeze({name: repo.name, commit: repo.commit}), timeout, expiresAt: expiry});
}

export async function withReservedWorker({plan, reservation, create, mark, execute}) {
  // Reservation must be made durably by trusted caller, not supplied by a model.
  if (!reservation || reservation.name !== plan.name || reservation.state !== "reserved")
    throw Error("missing durable reservation");
  // Persist ambiguous starting state BEFORE provider request; no retry on error.
  const remaining = () => Math.min(plan.timeout, plan.expiresAt - Date.now() - 30_000);
  if (remaining() < 10_000) throw Error("claim lease too short");
  // mark must perform atomic expected-state compare-and-set, throwing on conflict.
  await mark("starting", plan.name, "reserved");
  let vm;
  try {
    const timeout = remaining();
    if (timeout < 10_000) throw Error("claim lease too short");
    vm = await create({...options(), name:plan.name, timeout});
    await mark("running", plan.name, "starting");
    if (remaining() <= 0) throw Error("claim lease expired during provisioning");
    return await execute(vm, plan);
  } finally {
    if (vm) {
      try { await mark("stopping", plan.name, ["starting", "running"]); } catch { /* stop even when persistence fails */ }
      await vm.stop();
      // Provider stop is not sufficient to permit automatic recovery.
      await mark("stopped", plan.name, "stopping");
    }
    // If creation fails ambiguously, leave starting state for reconciliation.
  }
}
