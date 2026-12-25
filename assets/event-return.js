(() => {
  // A page restored from browser history may never remount its Dioxus view.
  // Keep edits on live events. A delayed 404 must not replace another screen.
  async function recheck() {
    if (document.hidden) return;
    const node = document.querySelector("[data-live-event]");
    const id = node?.dataset.liveEvent;
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    try {
      const response = await fetch(`/api/events/${id}`, {
        cache: "no-store", signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 404 || (await response.json()).error?.code !== "event_not_found") return;
      if (document.querySelector("[data-live-event]") === node && node.dataset.liveEvent === id) {
        location.reload();
      }
    } catch {
      // A network error is not evidence of deletion.
    }
  }
  window.addEventListener("pageshow", event => event.persisted && recheck());
  document.addEventListener("visibilitychange", recheck);
})();
