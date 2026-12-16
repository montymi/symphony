// Pure authorization policy for a future trusted broker. No secrets or network calls.
// The transport must authenticate a run-bound principal and load its durable
// authorization record; never accept these fields as assertions from a worker.
const safePath = (path) => typeof path === "string" && path.length > 0 && path.length <= 512 &&
  !path.includes("%") && !path.startsWith("/") && !path.includes("\\") &&
  path.split("/").every(p => p && p !== "." && p !== ".." && p.toLowerCase() !== ".git") &&
  !/[\x00-\x1f\x7f]/.test(path);

export function authorizeOperation(record, request, now = Date.now()) {
  if (!Number.isFinite(now) || !record || typeof record.runId !== "string" || !record.runId || record.state !== "running" || !Number.isFinite(record.expiresAt) ||
      now >= record.expiresAt || !request || request.runId !== record.runId)
    return false;
  switch (request.kind) {
    case "repo.read":
      return typeof record.repo === "string" && /^montymi\/[a-zA-Z0-9_.-]+$/.test(record.repo) && typeof record.commit === "string" && /^[0-9a-f]{40}$/.test(record.commit) && request.repo === record.repo && request.commit === record.commit && safePath(request.path);
    case "model.infer":
      return typeof request.model === "string" && Array.isArray(record.models) &&
        record.models.includes(request.model) && Number.isSafeInteger(request.maxOutputTokens) &&
        request.maxOutputTokens > 0 && Number.isSafeInteger(record.maxOutputTokens) && request.maxOutputTokens <= record.maxOutputTokens;
    default:
      // No direct push, PR creation, merge, deployment, claim, submit or arbitrary URL.
      return false;
  }
}
