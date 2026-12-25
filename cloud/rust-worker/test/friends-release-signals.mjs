import assert from "node:assert/strict";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execute, report } from "./friends-process.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

async function probe(phase, signal) {
  const scratch = mkdtempSync(join(root, ".friends-interrupt-"));
  try {
    // Keep even a failing regression's leftovers inside this probe's own scope.
    const worker = join(scratch, "cloud/rust-worker");
    mkdirSync(join(worker, "test"), { recursive: true });
    mkdirSync(join(scratch, "scripts"));
    for (const file of ["test/friends-process.mjs", "test/friends-release.mjs", "friends-release.mjs",
      "wrangler.toml", "staging-origin.json", "../../scripts/verification-process-group.mjs"]) {
      copyFileSync(join(root, file), join(worker, file));
    }
    const pidFile = join(scratch, "pid");
    const hold = `
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      const parent = process.ppid;
      if (parent <= 1) process.exit(1);
      if ("${phase}" === "wrangler") process.on("SIGTERM", () => {});
      process.kill(parent, "${signal}");
      setTimeout(() => process.exit(1), 10000);
    `;
    const args = ["test/friends-release.mjs"];
    if (phase === "acquire") {
      // Interrupt after the OS creates the directory but before JS receives it.
      writeFileSync(join(worker, "interrupt.cjs"), `
        const fs = require("node:fs");
        const create = fs.mkdtempSync;
        fs.mkdtempSync = (...args) => {
          const path = create(...args);
          process.kill(process.pid, "${signal}");
          return path;
        };
        require("node:module").syncBuiltinESMExports();
      `);
      args.unshift("--require", "./interrupt.cjs");
    } else if (phase === "failure") {
      writeFileSync(join(worker, "friends-release.mjs"), "process.exitCode = 7;");
    } else if (phase === "command") {
      writeFileSync(join(worker, "friends-release.mjs"),
        'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' + hold);
    } else {
      mkdirSync(join(worker, "node_modules/wrangler"), { recursive: true });
      writeFileSync(join(worker, "node_modules/wrangler/index.js"), hold);
      args.push("--wrangler");
    }

    const { status: code, signal: reason, stdout, stderr } = await execute(worker, args, {}, 12000, 2000);
    const leftover = readdirSync(worker).some(name => name.startsWith(".friends-test-"));
    if (phase === "failure") {
      assert.match(stderr, /prepare exit/);
    } else if (phase !== "acquire") {
      assert.ok(existsSync(pidFile), "the child must have started");
      const pid = Number(readFileSync(pidFile, "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    assert.deepEqual({ code, reason, leftover, pass: stdout.includes("PASS") },
      { code: signal ? (signal === "SIGINT" ? 130 : 143) : 1, reason: null, leftover: false, pass: false },
      phase + " " + signal);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

await report(async () => {
  for (const phase of ["acquire", "command", "wrangler"]) {
    for (const signal of ["SIGINT", "SIGTERM"]) await probe(phase, signal);
  }
  await probe("failure");
}, "PASS: SIGINT/SIGTERM at directory acquisition, command and Wrangler (6 cases) + command failure");
