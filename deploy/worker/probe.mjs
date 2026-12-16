// Trusted control-plane probe only. No arbitrary commands or worker dispatch.
export const options = () => ({
  persistent: false,
  networkPolicy: "deny-all",
  timeout: 60_000,
  resources: { vcpus: 1 },
  ports: [],
});

const probe = String.raw`
import os, socket, sys
for path in ("/identity", "/var/run/docker.sock", "/run/docker.sock"):
    if os.path.lexists(path):
        sys.exit(11)
for name in os.environ:
    if name == "AWS_CA_BUNDLE":
        continue # Platform CA trust path, not a credential.
    if name.startswith(("STYX_", "VERCEL_", "GITHUB_", "OPENAI_", "ANTHROPIC_", "AWS_", "RAILWAY_")) or name in ("GH_TOKEN", "SSH_AUTH_SOCK"):
        sys.exit(12)
for host, port in (("1.1.1.1", 443), ("169.254.169.254", 80), ("connect.montymi.com", 443)):
    try:
        with socket.create_connection((host, port), timeout=3):
            sys.exit(13)
    except OSError:
        pass
print("WORKER_PROBE_OK")
`;

export async function checkWorker(create) {
  const worker = await create(options());
  let passed = false;
  try {
    const result = await worker.runCommand("python3", ["-c", probe]);
    passed = result.exitCode === 0 && (await result.stdout()).trim() === "WORKER_PROBE_OK";
  } finally {
    // Cleanup failure must fail the probe, even when checks passed.
    await worker.stop();
  }
  if (!passed) throw new Error("worker isolation probe refused");
  return { status: "passed", scope: "negative smoke only" };
}
