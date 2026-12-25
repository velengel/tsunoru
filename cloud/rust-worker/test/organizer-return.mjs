import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

const script = await readFile(new URL("../../../assets/google-signin.js", import.meta.url), "utf8");
test("return without storage notification checks identity before revealing organizer data", async () => {
  const events = {};
  const page = { hidden: false, dataset: { scope: "first" }, isConnected: true };
  const document = {
    hidden: false,
    getElementById: id => id === "organizer-private" ? page : null,
    addEventListener: (key, handler) => { events[key] = handler; },
  };
  let reloads = 0;
  let scope = "first";
  vm.runInNewContext(script, {
    window: { addEventListener: document.addEventListener }, document,
    MutationObserver: class { observe() {} },
    location: { reload: () => { reloads++; } },
    fetch: async () => ({ ok: !!scope, json: async () => ({ storage_scope: scope }) }),
  });
  for (const next of ["first", "second", null]) {
    document.hidden = true;
    events.visibilitychange?.();
    assert(page.hidden);
    scope = next;
    document.hidden = false;
    const pending = events.visibilitychange();
    assert(page.hidden);
    await pending;
    assert.equal(page.hidden, scope !== "first");
  }
  assert.equal(reloads, 2, "no reload on a normal return with unchanged identity");
});
