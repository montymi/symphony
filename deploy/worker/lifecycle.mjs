// Trusted controller only. Never expose this module as a worker-callable API.
// The caller must persist the claim/run reservation before calling this function.
import { options } from "./probe.mjs";
import { createHash } from "node:crypto";
import { isRepo } from "./repo-policy.mjs";
import { policy } from "./policy.mjs";

const hex = (v,n) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
// A sandbox may live as long as the claim lease allows, up to this cap. The cap and the delivery reserve are settings so
// they can follow the sandbox provider's plan (Hobby: 45 minutes, Pro: 24 hours) and the claim lease Sesh grants
// (SESH_CLAIM_LEASE_MINUTES); unset they are today's values. See docs/contracts/run-continuity.md.
export const MAX_SANDBOX_MS = 2_400_000;
const bounded = (raw, fallback, lo, hi) => {
  if (typeof raw !== "string" || !/^[0-9]{1,9}$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= lo && n <= hi ? n : fallback;
};
// The longest a worker sandbox may be asked to live: SYMPHONY_RUNTIME_MAX_SANDBOX_MS, 1 minute to 24 hours.
export const maxSandboxMs = (env = process.env) => bounded(env.SYMPHONY_RUNTIME_MAX_SANDBOX_MS, MAX_SANDBOX_MS, 60_000, 86_400_000);
// Time kept after the worker's deadline for delivery (validation and the pull request), which must also finish before the
// claim expires: SYMPHONY_DELIVERY_RESERVE_MS, 0 to 1 hour. Unset it is 0, which is today's behaviour.
export const deliveryReserveMs = (env = process.env) => bounded(env.SYMPHONY_DELIVERY_RESERVE_MS, 0, 0, 3_600_000);

export function planRun(claim, repo, now = Date.now(), {reserve = deliveryReserveMs()} = {}) {
  if (!claim || claim.service !== policy().service.id ||
      !Number.isSafeInteger(claim.id) || claim.id < 1 ||
      !Number.isSafeInteger(claim.claim_id) || claim.claim_id < 1 ||
      !Number.isSafeInteger(claim.ready_revision) || claim.ready_revision < 1 ||
      typeof claim.text_hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(claim.text_hash) ||
      !hex(claim.nonce,32)) throw Error("invalid claim binding");
  if (!repo || !isRepo(repo.name) ||
      !hex(repo.commit,40)) throw Error("invalid repository binding");
  const expiry = Date.parse(claim.expires_at);
  const timeout = Math.min(maxSandboxMs(), expiry - now - 30_000 - reserve);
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
