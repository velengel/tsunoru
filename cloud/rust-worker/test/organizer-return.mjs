import "./event-return.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

const script = await readFile(new URL("../../../assets/google-signin.js", import.meta.url), "utf8");
const alice = "a".repeat(64);
const bob = "b".repeat(64);

function start() {
  const events = {};
  const requests = [];
  const accepted = [];
  const nodes = {};
  let observe;
  let reloads = 0;
  const document = {
    hidden: false, body: {}, activeElement: null,
    getElementById: id => nodes[id] ?? null,
    addEventListener: (key, handler) => { events[key] = handler; },
  };
  const input = {
    value: "架空の読書会", selectionStart: 1, selectionEnd: 3, isConnected: true,
    focus() { document.activeElement = this; },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
  };
  function mountPage(scope) {
    let hidden = true;
    nodes["organizer-private"] = {
      get hidden() { return hidden; },
      set hidden(value) {
        if (value && document.activeElement === input) {
          document.activeElement = document.body;
          input.selectionStart = input.selectionEnd = 0;
        }
        hidden = value;
      },
      dataset: { scope }, isConnected: true, contains: element => element === input,
    };
    observe();
    return nodes["organizer-private"];
  }
  nodes["organizer-check"] = {
    isConnected: true,
    dispatchEvent(event) {
      assert.equal(event.type, "input");
      accepted.push(this.value);
      this.isConnected = false;
      delete nodes["organizer-check"];
    },
  };
  vm.runInNewContext(script, {
    window: { addEventListener: document.addEventListener }, document, Event, AbortSignal,
    MutationObserver: class { constructor(cb) { observe = cb; } observe() {} },
    location: { reload: () => { reloads++; } },
    fetch(url, options) {
      assert.equal(url, "/api/organizer/session");
      assert.equal(options.cache, "no-store");
      const { promise, resolve } = Promise.withResolvers();
      requests.push(async scope => {
        resolve({ ok: !!scope, status: scope ? 200 : 401,
          json: async () => ({ authenticated: true, storage_scope: scope }) });
        await setImmediate();
      });
      return promise;
    },
  });
  return { requests, events, accepted, mountPage, document, input, reloads: () => reloads };
}

test("A's late first response cannot restore A after a storage notification before private mount", async () => {
  const app = start();
  app.events.storage({ key: "tsunoru.cloud.session-change" });
  assert.equal(app.requests.length, 2);
  await app.requests[0](alice);
  assert.deepEqual(app.accepted, []);
  await app.requests[1](bob);
  assert.deepEqual(app.accepted, [bob]);
  assert.equal(app.mountPage(bob).hidden, false);
});

test("identity changes between confirmation and rendering keep the old page hidden", async () => {
  const app = start();
  await app.requests[0](alice);
  app.events.storage({ key: "tsunoru.cloud.session-change" });
  const page = app.mountPage(alice);
  assert(page.hidden);
  await app.requests.at(-1)(bob);
  assert(page.hidden);
  assert.equal(app.reloads(), 1);
});

test("focus alone rechecks identity, ignores older results and preserves input and selection", async () => {
  const app = start();
  await app.requests[0](alice);
  const page = app.mountPage(alice);
  app.input.focus();
  app.events.focus();
  assert(page.hidden);
  await app.requests[1](alice);
  assert(!page.hidden);
  assert.equal(app.document.activeElement, app.input);
  assert.deepEqual([app.input.value, app.input.selectionStart, app.input.selectionEnd], ["架空の読書会", 1, 3]);
  assert.equal(app.reloads(), 0);
  app.events.focus();
  app.events.focus();
  await app.requests[3](bob);
  await app.requests[2](alice);
  assert(page.hidden);
  assert.equal(app.reloads(), 1);
});

test("visibility return without storage notification does not show a logged-out session", async () => {
  const app = start();
  await app.requests[0](alice);
  const page = app.mountPage(alice);
  app.document.hidden = true;
  app.events.visibilitychange();
  assert(page.hidden);
  app.document.hidden = false;
  app.events.visibilitychange();
  assert(page.hidden);
  await app.requests[1](null);
  assert(page.hidden);
  assert.equal(app.reloads(), 1);
});

test("a newer first check wins even if the original resolves last while the tab is visible", async () => {
  const app = start();
  app.events.focus();
  await app.requests[1](bob);
  await app.requests[0](alice);
  assert.deepEqual(app.accepted, [bob]);
  assert.equal(app.mountPage(bob).hidden, false);
});

test("initial 401 only requests login, and never restores a saved account", async () => {
  const app = start();
  await app.requests[0](null);
  assert.deepEqual(app.accepted, ["required"]);
  assert.equal(app.reloads(), 0);
});
