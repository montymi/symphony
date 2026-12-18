// Trusted controller adapter. Snapshot is prepared and reviewed outside any run.
import {readFile} from "node:fs/promises";
import {MAX_SANDBOX_MS} from "./lifecycle.mjs";
const ORIGIN=/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/;
const RUN=/^sesh-[0-9a-f]{64}$/;
const MAX=65536;
// Only fixed, enumerated transport labels may cross the untrusted worker output boundary.
const FAILURE_NAMES=Object.freeze(["ConnectError","ReadTimeout","ConnectTimeout","APIConnectionError","APITimeoutError","TransportError","RemoteProtocolError","WriteTimeout","PoolTimeout","ReadError","WriteError","CloseError","NetworkError","ProxyError"]);
// The worker's stderr is discarded (it could carry a credential), so it says why it failed by its exit
// code, a fixed secret-free reason. Keep in step with EXIT in deepagents_worker.py. The wrapper adds 11
// (result over the size limit) and passes the rest through; anything else is "worker_failed".
export const WORKER_EXIT=Object.freeze({2:"worker_config_invalid",3:"worker_envelope_invalid",4:"worker_import_failed",
 5:"worker_broker_refused",6:"worker_broker_error",7:"worker_broker_unreachable",8:"worker_tool_refused",
 9:"worker_patch_budget",10:"worker_agent_failed",11:"worker_result_too_large"});
// The wait for a worker is one long request. A dropped connection (a proxy, a reset, the provider restarting) must not
// end a healthy run, so a waited-for command is started detached and waited for again, up to POLL_RETRIES times ¶»§q«^