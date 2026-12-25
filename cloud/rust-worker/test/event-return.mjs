import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

test("focus alone checks the link and overlapping returns share a request", async () => {
  const script = await readFile(new URL("../../../assets/event-return.js", import.meta.url), "utf8");
  const listeners = {};
  const requests = [];
  let reloads = 0;
  let warnings = 0;
  let current = { dataset: { liveEvent: "book-club" } };
  const addEventListener = (name, fn) => { listeners[name] = fn; };
  const document = { hidden: false, addEventListener, querySelector: () => current };
  vm.runInNewContext(script, {
    window: { addEventListener }, document, AbortSignal, Event,
    location: { reload: () => { reloads++; } },
    fetch: () => new Promise(resolve => requests.push(resolve)),
  });
  const gone = { status: 404, json: async () => ({ error: { code: "event_not_found" } }) };
  const focus = listeners.focus?.();
  assert.equal(requests.length, 1, "window focus without a visibility change");
  const visible = listeners.visibilitychange();
  const history = listeners.pageshow({ persisted: true });
  assert.equal(requests.length, 1);
  requests[0](gone);
  await Promise.all([focus, visible, history]);
  assert.equal(reloads, 1);

  const pending = listeners.focus();
  current.dataset.sending = "true";
  requests[1](gone);
  await pending;
  await listeners.focus();
  assert.equal(requests.length, 2, "do not compete with a submission");
  assert.equal(reloads, 1);
  current = null; // deletion confirmation or DELETE in progress
  await listeners.focus();
  assert.equal(requests.length, 2);
  current = { dataset: { liveEvent: "other-event" } };
  const editing = listeners.focus();
  current.querySelector = selector => selector === "[data-keep-input]" ? {
    dispatchEvent: event => { if (event.type === "input" && event.bubbles) warnings++; },
  } : null;
  requests[2](gone);
  await editing;
  assert.equal(warnings, 1);
  assert.equal(reloads, 1, "retain an answer started while the check was in flight");

  const old = listeners.focus();
  listeners.blur();
  const back = listeners.focus();
  assert.equal(requests.length, 5, "a new return must not trust a check begun before blur");
  requests[3](gone);
  requests[4]({ status: 200 });
  await Promise.all([old, back]);
  assert.equal(warnings, 1);
});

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
