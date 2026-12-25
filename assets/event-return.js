(() => {
  // A page restored from browser history may never remount its Dioxus view.
  // Keep edits on live events. A delayed 404 must not replace another screen.
  let pending;
  function invalidate() { pending = undefined; }
  async function recheck() {
    if (document.hidden) return invalidate();
    const node = document.querySelector("[data-live-event]");
    const id = node?.dataset.liveEvent;
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || node.dataset.sending === "true") return;
    // Focus, visibility and history restoration can describe one return.
    if (pending?.node === node && pending.id === id) return;
    const check = pending = { node, id };
    try {
      const response = await fetch(`/api/events/${id}`, {
        cache: "no-store", signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 404 || (await response.json()).error?.code !== "event_not_found") return;
      if (pending !== check || document.hidden || document.querySelector("[data-live-event]") !== node ||
          node.dataset.liveEvent !== id || node.dataset.sending === "true") return;
      const editor = node.querySelector?.("[data-keep-input]");
      if (editor) editor.dispatchEvent(new Event("input", { bubbles: true }));
      else location.reload();
    } catch {
      // A network error is not evidence of deletion.
    } finally {
      if (pending === check) invalidate();
    }
  }
  window.addEventListener("blur", invalidate);
  window.addEventListener("focus", recheck);
  window.addEventListener("pageshow", event => event.persisted && recheck());
  document.addEventListener("visibilitychange", recheck);
})();
