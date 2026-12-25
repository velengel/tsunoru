import assert from "node:assert/strict";
import { test } from "node:test";
import { runSmoke } from "../../../scripts/verify-staging-real-url.mjs";

test("retired real URL smoke must stop before any fetch, even with an old code", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("unexpected network"); };
  await assert.rejects(runSmoke({ token: "a".repeat(64), fetchImpl }), /招待制/);
  assert.equal(calls, 0);
});
