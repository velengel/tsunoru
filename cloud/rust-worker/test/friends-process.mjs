import { spawn } from "node:child_process";
import { once } from "node:events";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { ownedGroupCleanup } from "../../../scripts/verification-process-group.mjs";

// Imported by both drivers before either can acquire a temporary directory.
const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => interrupted.abort(signal));
}

export async function execute(directory, args, env, timeout, grace = 500) {
  interrupted.signal.throwIfAborted();
  const child = spawn(process.execPath, args, {
    cwd: directory, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = ownedGroupCleanup(child, 500);
  const closed = new Promise(resolve => child.once("close", resolve));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const cancel = AbortSignal.any([interrupted.signal, AbortSignal.timeout(timeout)]);
  let force;
  const terminate = () => {
    child.kill("SIGTERM");
    force = setTimeout(() => child.kill("SIGKILL"), grace);
  };
  cancel.addEventListener("abort", terminate, { once: true });
  let status, signal;
  try {
    // Reap the leader before probing its group; inherited pipes may still be open.
    [status, signal] = await once(child, "exit");
  } finally {
    cancel.removeEventListener("abort", terminate);
    clearTimeout(force);
    await stop();
    await closed;
  }
  cancel.throwIfAborted();
  return { status, signal, stdout, stderr };
}

export async function report(check, message) {
  try {
    await check();
    await yieldTurn();
  } catch (error) {
    if (!interrupted.signal.aborted || error !== interrupted.signal.reason) throw error;
  }
  if (interrupted.signal.aborted) {
    process.exitCode = interrupted.signal.reason === "SIGINT" ? 130 : 143;
  } else {
    console.log(message);
  }
}
