// Miniflare-only entry point. The scheduled outcome doesn't expose the
// rejection reason, so inspect the actual generated handler inside workerd.
import GeneratedWorker from "./index.js";

export default {
  async fetch(_request, env, ctx) {
    const worker = new GeneratedWorker(ctx, env);
    const methods = ["debug", "log", "info", "warn", "error"];
    const saved = methods.map(name => [name, console[name]]);
    let logged = false;
    let status = "resolved";
    try {
      for (const name of methods) console[name] = () => { logged = true; };
      await worker.scheduled({ cron: "0 3 * * *", scheduledTime: Date.now() });
    } catch (error) {
      // Return only the verdict, not the exception or any captured output.
      status = error instanceof Error && error.name === "Error"
        && error.message === "tsunoru_scheduled_cleanup_failed"
        && !("cause" in error) && Object.keys(error).length === 0
        && !/private-fixture|D1_ERROR|DELETE FROM/.test(error.stack)
        ? "fixed rejection" : "unexpected rejection";
    } finally {
      for (const [name, fn] of saved) console[name] = fn;
    }
    return new Response(logged ? "unexpected console output" : status);
  },
};
