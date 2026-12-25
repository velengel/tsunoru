import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

test("returning to a deleted link refreshes only the still-displayed event", async () => {
  const script = await readFile(new URL("../../../assets/event-return.js", import.meta.url), "utf8");
  const listeners = {};
  const calls = [];
  let reloads = 0;
  let current = { dataset: { liveEvent: "book-club" } };
  const addEventListener = (key, handler) => { listeners[key] = handler; };
  const document = { hidden: false, addEventListener, querySelector: () => current };
  let status = 404;
  vm.runInNewContext(script, {
    window: { addEventListener }, document, AbortSignal,
    location: { reload: () => { reloads++; } },
    fetch: async (url, init) => {
      calls.push([url, init.cache, init.method ?? "GET"]);
      return { status, json: async () => ({ error: { code: "event_not_found" } }) };
    },
  });
  await listeners.pageshow({ persisted: false });
  assert.deepEqual(calls, []);
  await listeners.pageshow({ persisted: true });
  assert.deepEqual(calls, [["/api/events/book-club", "no-store", "GET"]]);
  assert.equal(reloads, 1);
  const late = listeners.visibilitychange();
  current = { dataset: { liveEvent: "different-event" } };
  await late;
  assert.equal(reloads, 1);
  for (status of [200, 500]) await listeners.visibilitychange();
  assert.equal(reloads, 1);
  current = null; // A creation form must not be replaced by a late result.
  await listeners.visibilitychange();
  assert.equal(calls.length, 4);
});
