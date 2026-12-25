import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A trailing slash makes lstat follow a directory symlink.
const local = fileURLToPath(new URL("./friends.local", import.meta.url));
const output = join(local, "wrangler.friends.json");
const fields = ["account", "worker", "origin", "database", "databaseId", "googleClient"];
const required = ["INVITED_GOOGLE_SUBS", "ORGANIZER_SESSION_SECRET"];
// The test compares the exclusion against both D1 bindings in wrangler.toml.
const stagingDatabase = "28a6410c-bf8b-4f93-9b22-5fcd77c15cd4";
const nonProduction = /(?:^|[.-])(?:staging|stage|pilot|preview|local|test|demo|sandbox)(?:[.-]|$)/;

class Rejected extends Error {}
function ensure(ok, message) {
  if (!ok) throw new Rejected(message);
}

function read(file) {
  const stat = lstatSync(file);
  ensure(stat.isFile() && stat.nlink === 1 && stat.size <= 8192, "通常の小さなファイルだけを使用してください");
  return readFileSync(file, "utf8");
}

// No dotenv expansion, ignored keys or duplicate assignments. Only report known field names.
function parse(name, allowed) {
  const result = Object.create(null);
  const lines = read(join(local, name)).replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  for (const line of lines) {
    const pair = /^([a-zA-Z]+)=([a-zA-Z0-9_.,:/-]+)$/.exec(line);
    ensure(pair && allowed.includes(pair[1]) && !(pair[1] in result), name + " の書式、未知の項目、重複を確認してください");
    result[pair[1]] = pair[2];
  }
  for (const key of allowed) ensure(key in result, name + " に必要な項目: " + key);
  return result;
}

function hostname(origin) {
  ensure(URL.canParse(origin), "正規 HTTPS origin を確認してください");
  const url = new URL(origin);
  ensure(url.origin === origin && url.protocol === "https:" && !url.port, "正規 HTTPS origin を確認してください");
  const host = url.hostname;
  const labels = host.split(".");
  ensure(host.length <= 253 && labels.length > 1 && /^[a-z]{2,63}$/.test(labels.at(-1)) &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    !nonProduction.test(host) &&
    !/(^|\.)(workers\.dev|pages\.dev|localhost|internal|invalid|example|example\.(org|net|com))$/.test(host),
    "試用・代替経路ではない専用ドメインが必要です");
  return host;
}

function render() {
  const target = parse("target.txt", fields);
  const { account, worker, origin, database, databaseId, googleClient } = target;
  const host = hostname(origin);
  ensure(/^[a-f0-9]{32}$/.test(account) && !/^0+$/.test(account), "account を確認してください");
  for (const name of [worker, database]) {
    ensure(/^tsunoru-[a-z0-9][a-z0-9-]{0,53}[a-z0-9]$/.test(name) && !nonProduction.test(name),
      "専用 Worker と D1 の名前を確認してください");
  }
  ensure(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(databaseId) &&
    !/^[0-]+$/.test(databaseId) && databaseId !== stagingDatabase, "専用 D1 の ID を確認してください");
  const client = /^(\d+-[a-z0-9]+(?:-[a-z0-9]+)*)\.apps\.googleusercontent\.com$/.exec(googleClient);
  ensure(client && client[1].length <= 255 && !nonProduction.test(client[1]), "Google の公開クライアント ID を確認してください");

  const expected = {
    ...target,
    workerState: "dedicated-blocked",
    databaseState: "dedicated-empty",
    googleOrigin: origin,
    googleState: "dedicated-single-origin",
    secretNames: required.join(","),
  };
  const record = parse("inventory.txt", Object.keys(expected));
  for (const key of Object.keys(expected)) {
    ensure(record[key] === expected[key], "資源記録の不一致: " + key);
  }

  return JSON.stringify({
    name: worker,
    account_id: account,
    main: "../build/index.js",
    compatibility_date: "2026-09-03",
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: host, custom_domain: true }],
    assets: { directory: "../build/public", binding: "ASSETS",
      run_worker_first: true, not_found_handling: "single-page-application" },
    d1_databases: [{ binding: "DB", database_name: database, database_id: databaseId }],
    triggers: { crons: ["0 3 * * *"] },
    vars: { APP_ORIGIN: origin, GOOGLE_CLIENT_ID: googleClient },
    secrets: { required },
  }, null, 2) + "\n";
}

try {
  const [mode, ...extra] = process.argv.slice(2);
  ensure(["prepare", "check"].includes(mode) && !extra.length, "prepare または check だけを指定してください");
  ensure(lstatSync(local).isDirectory(), "friends.local は実ディレクトリにしてください");
  const bytes = render();
  if (mode === "prepare") {
    writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
  }
  ensure(read(output) === bytes, "生成時から設定が変わりました。配備を止めて再照合してください");
  console.log((mode === "prepare" ? "設定を作成。" : "設定と資源記録が一致。") +
    "実資源は未確認。配備・実データ利用は未承認。");
} catch (error) {
  const reason = error instanceof Rejected ? error.message :
    "friends.local の入力・生成物・権限を確認してください。既存ファイルは上書きしません";
  console.error("拒否: " + reason);
  process.exitCode = 1;
}
