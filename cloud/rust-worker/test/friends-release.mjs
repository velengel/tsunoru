import assert from "node:assert/strict";
import { execute, report } from "./friends-process.mjs";
import { randomUUID } from "node:crypto";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const staging = readFileSync(join(root, "wrangler.toml"), "utf8");
const { canonical, legacyFallback } = JSON.parse(readFileSync(join(root, "staging-origin.json")));
const target = {
  account: randomUUID().replaceAll("-", ""),
  worker: "tsunoru-friends",
  origin: "https://friends-" + randomUUID() + ".com",
  database: "tsunoru-friends-db",
  databaseId: randomUUID(),
  googleClient: "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com",
};
const inventory = {
  workerState: "dedicated-blocked",
  databaseState: "dedicated-empty",
  googleOrigin: target.origin,
  googleState: "dedicated-single-origin",
  secretNames: "INVITED_GOOGLE_SUBS,ORGANIZER_SESSION_SECRET",
};
const marker = "NEVER_PRINT_THIS_VALUE";

async function rehearse(directory) {
  const local = join(directory, "friends.local");
  const output = join(local, "wrangler.friends.json");
  const plan = join(local, "target.txt");
  const record = join(local, "inventory.txt");
  const lines = (data) => Object.entries(data).map(([k, v]) => k + "=" + v + "\n").join("");
  function input(values = target, evidence = inventory) {
    writeFileSync(plan, lines(values));
    writeFileSync(record, lines({ ...values, ...evidence }));
  }
  async function run(mode, accepted, ...args) {
    const result = await execute(directory, ["friends-release.mjs", mode, ...args], {
      INVITED_GOOGLE_SUBS: marker, ORGANIZER_SESSION_SECRET: marker, APP_ORIGIN: canonical,
    }, 5000);
    const log = result.stdout + result.stderr;
    assert.ok(!log.includes(marker) && !log.includes(target.account), "input in console output");
    assert.equal(result.status, accepted ? 0 : 1, mode + " exit");
    if (accepted) assert.match(log, /配備・実データ利用は未承認/);
    else assert.match(log, /拒否/);
  }

  copyFileSync(join(root, "friends-release.mjs"), join(directory, "friends-release.mjs"));
  mkdirSync(local);
  input();
  await run("prepare", true);
  const bytes = readFileSync(output, "utf8");
  assert.equal(statSync(output).mode & 0o077, 0);
  assert.ok(!bytes.includes(marker));
  const config = JSON.parse(bytes);
  assert.equal(config.name, target.worker);
  assert.equal(config.account_id, target.account);
  assert.equal(config.main, "../build/index.js");
  assert.deepEqual(config.assets, { directory: "../build/public", binding: "ASSETS",
    run_worker_first: true, not_found_handling: "single-page-application" });
  assert.deepEqual(config.routes, [{ pattern: new URL(target.origin).hostname, custom_domain: true }]);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.env, undefined);
  assert.deepEqual(config.vars, { APP_ORIGIN: target.origin, GOOGLE_CLIENT_ID: target.googleClient });
  assert.deepEqual(config.secrets, { required: inventory.secretNames.split(",") });
  assert.deepEqual(config.d1_databases, [{ binding: "DB", database_name: target.database,
    database_id: target.databaseId }]);
  assert.deepEqual(config.triggers, { crons: ["0 3 * * *"] });
  if (process.argv.includes("--wrangler")) {
    // Parse only; keep the pinned CLI's local state out of the operator's home.
    const parsed = await execute(directory, ["-e", `
      const { unstable_readConfig } = require("wrangler");
      const config = unstable_readConfig({ config: "friends.local/wrangler.friends.json" });
      process.stdout.write(JSON.stringify({
        main: config.main, assets: config.assets.directory, worker: config.name,
        d1: config.d1_databases, vars: config.vars, routes: config.routes,
        dev: config.workers_dev, previews: config.preview_urls,
        crons: config.triggers.crons, required: config.secrets.required
      }));
    `], {
      HOME: directory, WRANGLER_LOG_PATH: join(directory, "wrangler.log"),
      WRANGLER_SEND_METRICS: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    }, 10000);
    assert.equal(parsed.status, 0, "Wrangler config parse");
    assert.deepEqual(JSON.parse(parsed.stdout), {
      main: join(directory, "build/index.js"), assets: config.assets.directory, worker: target.worker,
      d1: config.d1_databases, vars: config.vars, routes: config.routes, dev: false, previews: false,
      crons: config.triggers.crons, required: config.secrets.required,
    });
  }
  await run("check", true);
  await run("prepare", false);
  await run("check", false, "--env", "staging");
  assert.equal(readFileSync(output, "utf8"), bytes);

  for (const change of [
    { workers_dev: true }, { preview_urls: true }, { triggers: { crons: [] } },
    { routes: [...config.routes, { pattern: "other.org/*" }] }, { env: { staging: {} } },
    { vars: { ...config.vars, INVITED_GOOGLE_SUBS: marker } },
    { d1_databases: [] }, { secrets: { required: [] } }, { build: { command: marker } },
  ]) {
    writeFileSync(output, JSON.stringify({ ...config, ...change }, null, 2) + "\n");
    await run("check", false);
  }
  writeFileSync(output, bytes.replace("{", '{"workers_dev": true,'));
  await run("check", false);
  writeFileSync(output, bytes);
  input({ ...target, databaseId: randomUUID() });
  await run("check", false);
  input(target, { ...inventory, workerState: "shared" });
  await run("check", false);
  unlinkSync(output);
  input();
  await run("check", false);

  const excluded = (key) => {
    const pattern = new RegExp("^" + key + ' = "([^"]+)"', "gm");
    const values = [...staging.matchAll(pattern)].map((m) => m[1]);
    assert.ok(values.length >= 2, "check both default and staging: " + key);
    return [...new Set(values)];
  };
  for (const change of [
    ...excluded("database_id").map(databaseId => ({ databaseId })), { databaseId: "wrong" }, { account: "" },
    ...excluded("name").map(worker => ({ worker })),
    ...excluded("database_name").map(database => ({ database })),
    { googleClient: "1234-local.apps.googleusercontent.com" }, { googleClient: marker },
    ...[...excluded("APP_ORIGIN"), canonical, legacyFallback, "https://other.workers.dev", "https://other.pages.dev",
      "https://127.0.0.1", "https://localhost",
      "http://friends.org", "https://user@friends.org", "https://friends.org:443",
      "https://friends.org/", "https://friends.org?x", "https://friends.org#x",
      "https://friends.org\nsecret=" + marker].map(origin => ({ origin })),
  ]) {
    input({ ...target, ...change }, { ...inventory, googleOrigin: change.origin ?? target.origin });
    await run("prepare", false);
  }
  for (const key of Object.keys(target)) {
    input(target, { ...inventory, [key]: "different" });
    await run("prepare", false);
  }
  for (const key of Object.keys(inventory)) {
    const evidence = { ...inventory };
    delete evidence[key];
    input(target, evidence);
    await run("prepare", false);
  }
  for (const change of [{ googleOrigin: canonical }, { databaseState: "existing" },
    { secretNames: "INVITED_GOOGLE_SUBS" }, { ORGANIZER_SESSION_SECRET: marker }]) {
    input(target, { ...inventory, ...change });
    await run("prepare", false);
  }
  input();
  writeFileSync(plan, "worker=" + marker + "\n" + lines(target));
  await run("prepare", false);
  unlinkSync(plan);
  await run("prepare", false);
  input();
  symlinkSync(plan, output);
  await run("prepare", false);
  await run("check", false);
  assert.equal(readFileSync(plan, "utf8"), lines(target));
  unlinkSync(output);
  const other = join(directory, "other");
  renameSync(local, other);
  symlinkSync(other, local);
  await run("prepare", false);
}

await report(async () => {
  const directory = mkdtempSync(join(root, ".friends-test-"));
  try {
    await rehearse(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, "PASS: 仮入力で設定を作成・照合。試用先・別経路・不足・改変を拒否。配備・実データ利用は未承認。");
