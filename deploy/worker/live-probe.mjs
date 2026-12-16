// Run from a trusted control plane with the reviewed @vercel/sandbox SDK installed.
import { Sandbox } from "@vercel/sandbox";
import { checkWorker } from "./probe.mjs";

const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId } = process.env;
if (!token || !teamId || !projectId) {
  console.error("Missing scoped sandbox control-plane configuration");
  process.exitCode = 1;
} else {
  try {
    const result = await checkWorker((opts) => Sandbox.create({ ...opts, token, teamId, projectId }));
    console.log(JSON.stringify(result));
  } catch {
    // No provider errors or credentials in the logs.
    console.error("Worker probe or cleanup failed");
    process.exitCode = 1;
  }
}
