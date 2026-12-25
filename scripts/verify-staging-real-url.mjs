import { pathToFileURL } from "node:url";

// Keep the previous CLI and module entry points fail-closed for old runbooks.
const message = "招待制への変更に伴い、試用コードによる実URL検証を停止しました。通信はしていません。cloud/rust-worker/README.md の確認手順を参照してください。";
export async function runSmoke() {
  throw new Error(message);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error(message);
  process.exitCode = 1;
}
