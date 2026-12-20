# Candidate checkpoints (execution version control / Sesh #127)

Status: first implementation, opt-in, controller-private. This is **not** arbitrary event replay, conversation continuation, or a new execution grant.

## What is captured

After the provider confirms the worker stopped, the controller validates the final worker proposal and prepares the exact candidate Git objects. Before starting independent validation, it may preserve the final changed-file bytes and a versioned manifest. Capture is bound to the exact admitted ticket revision/text hash, claim, repository, base commit/tree, candidate commit/tree, signed file-scope fingerprint, admission digest, budget and model configuration fingerprint. Every replacement must resolve to its corresponding regular file in the prepared candidate Git tree. The immutable content IDs are SHA-256; file content is also verified against its Git blob ID. A sorted file list gives deterministic identity within the same settled run state. The recorded trace event hash is correlation only, not an authoritative journal or restore source.

Before lifecycle cleanup converts model calls into expired tombstones, the controller records hashes of terminal model-call identities and broker request identities, only if the broker grant was revoked and all known spend reservations are settled. The capture checks these against the stopped worker's tombstones and refuses unknown/pending outcomes or any begun delivery. No remote write is performed by checkpoint capture.

## Storage and operational boundary

- Existing private, FULL-synchronous controller SQLite database; atomic manifest and blob insertion. The storage implementation is separate from display traces. One immutable candidate checkpoint per run; no cross-run deduplication.
- AES-256-GCM authenticated encryption with independent random nonces and run/kind/content-ID associated data. No raw model messages, tool-result bodies, hidden reasoning, private notes, credentials from configuration, or raw provider requests are checkpointed. Approved source replacements themselves can contain sensitive repository material; encryption is not secret detection.
- Size bounds: 16 changed paths, 256 KiB each, 1 MiB combined, 32 KiB manifest and 64 MiB aggregate encrypted content. Reads reject missing or corrupted blobs, wrong encryption key and mismatched admission binding; expired claims are not accepted.
- Retention: 14 days, matching the trace-age limit. Prune on controller open, eligible stop and capture, with cascading deletion; expired reads refuse even if cleanup has not run. This is logical retention, not a guarantee of physical erasure from WAL or backups. Lethe deletion/backup and key rotation integration remain outstanding.
- Disabled unless the operator provisions `SYMPHONY_CANDIDATE_CHECKPOINT_KEY` as a separately managed 32-byte key encoded as exactly 64 lowercase hex characters. Never put the value in code, worker config, logs, Sesh, or viewer. Malformed configuration refuses startup. **Do not enable in production** until source secret handling, key lifecycle, Lethe retention and deletion have been reviewed and accepted. No production key is provisioned by this change.
- The only runtime trace events are `checkpoint.saved` (content ID and candidate-only label) or `checkpoint.unavailable`. No browser/broker route provides checkpoint contents. If capture fails, normal validation/delivery still uses the existing trusted receipt and live PR verification gates.

## What remains before portable execution version control

Sesh #109/#116 now preserve an encrypted worker proposal journal at acknowledged mutation boundaries. Candidate-only checkpoints preserve the final tree, while the journal recovers acknowledged partial proposals on a new claim. Neither reconstructs chat history or model-native state. No branch/restore endpoint or replay of external operations is introduced. #109/#116 add the private fresh-claim reuse path described in run-continuity.md: exact same admitted principal, ticket text, scope, repository and base, with a stopped earlier run and no prior delivery; repeat candidate validation on newly prepared Git objects. The private diagnostic reader still requires the original live binding, while historical recovery is separately authorized by the new claim. Candidate lineage is a source run and content ID; per-event checkpoint branching and model-switch continuation remain unimplemented.

## Verification

Synthetic tests cover deterministic ID under file-order changes, ciphertext-only storage, reopen and exact file reconstruction, tamper/missing content, key mismatch, changed bindings, expired claim, retention, out-of-scope/oversized candidate and unknown model outcomes. Controller integration verifies a validation failure leaves a candidate checkpoint and never permits a PR or submission.
