(() => {
  // Dioxus can mount the login form after this script, including after logout.
  const changeKey = "tsunoru.cloud.session-change";
  let revision = 0;
  let confirmedScope;
  let mounted;
  let focus;

  function conceal(page) {
    if (!page || page.hidden) return;
    const field = document.activeElement;
    if (page.contains(field)) {
      focus = { field, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection };
    }
    page.hidden = true;
  }

  function reveal(page) {
    page.hidden = false;
    const saved = focus;
    focus = undefined;
    if (!saved || !page.contains(saved.field) || !saved.field.isConnected) return;
    if (document.activeElement !== document.body && document.activeElement !== saved.field) return;
    saved.field.focus({ preventScroll: true });
    if (saved.start != null) saved.field.setSelectionRange(saved.start, saved.end, saved.direction);
  }

  function sendResult(check, result) {
    check.value = result;
    check.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // Install listeners before issuing even the first request. A change can
  // invalidate an in-flight check or a result awaiting the Dioxus render.
  async function recheck() {
    const current = ++revision;
    confirmedScope = undefined;
    const check = document.getElementById("organizer-check");
    const page = document.getElementById("organizer-private");
    const target = check || page;
    conceal(page);
    if (!target || document.hidden) return;
    const retry = document.getElementById("session-retry");
    const stale = () => current !== revision || !target.isConnected || document.hidden;
    try {
      const response = await fetch("/api/organizer/session", {
        cache: "no-store", signal: AbortSignal.timeout(30_000),
      });
      let scope;
      if (response.ok) {
        const result = await response.json();
        if (result.authenticated !== true || typeof result.storage_scope !== "string" ||
            !/^[a-f0-9]{64}$/.test(result.storage_scope)) throw new Error();
        scope = result.storage_scope;
      } else if (response.status !== 401) {
        throw new Error();
      }
      if (stale()) return;
      if (check) {
        confirmedScope = scope;
        sendResult(check, scope || "required");
        return;
      }
      if (!scope || scope !== page.dataset.scope) return location.reload();
      if (retry) retry.hidden = true;
      reveal(page);
    } catch {
      if (stale()) return;
      if (check) return sendResult(check, "failed");
      if (retry) {
        retry.hidden = false;
        retry.onclick = recheck;
      }
    }
  }

  window.addEventListener("storage", event => {
    if (event.key === changeKey || event.key === null) recheck();
  });
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", recheck);
  window.addEventListener("pagehide", () => {
    ++revision;
    confirmedScope = undefined;
    conceal(document.getElementById("organizer-private"));
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) recheck();
  });

  let started;
  async function mount() {
    const check = document.getElementById("organizer-check");
    const page = document.getElementById("organizer-private");
    if (mounted !== (check || page)) {
      mounted = check || page;
      if (page && confirmedScope && page.dataset.scope === confirmedScope && !document.hidden) {
        reveal(page);
      } else if (mounted) {
        recheck();
      }
      confirmedScope = undefined;
    }
    const target = document.getElementById("google-signin-button");
    const status = document.getElementById("signin-status");
    if (!target || !status || target === started) return;
    started = target;
    const nonce = target.dataset.nonce;
    const failed = () => {
      status.textContent = "Googleログインを確認できませんでした。接続を確認してやり直してください。";
    };
    try {
      const config = await fetch("/api/organizer/config", { cache: "no-store" });
      if (!config.ok || !nonce) return failed();
      const { client_id } = await config.json();
      if (!window.google?.accounts?.id) {
        await new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "https://accounts.google.com/gsi/client";
          script.referrerPolicy = "origin";
          script.onload = resolve;
          script.onerror = reject;
          document.head.appendChild(script);
        });
      }
      if (!target.isConnected) return;
      const googleId = window.google.accounts.id;
      let busy = false;
      googleId.initialize({
        client_id, nonce, auto_select: false,
        callback: async ({ credential }) => {
          if (busy || !target.isConnected) return;
          busy = true;
          status.textContent = "招待を確認しています…";
          try {
            const response = await fetch("/api/organizer/session", {
              method: "POST", credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ id_token: credential, nonce }),
            });
            if (response.status === 403) {
              status.textContent = "このアカウントでは利用できません。招待されたGoogleアカウントを選んでください。";
              return;
            }
            if (!response.ok) return failed();
            const check = await fetch("/api/organizer/session", { cache: "no-store" });
            if (!check.ok) {
              status.textContent = "ログイン状態を保存できません。Cookieを許可してやり直してください。";
              return;
            }
            try { localStorage.setItem(changeKey, String(Date.now())); } catch { /* storage unavailable */ }
            location.reload();
          } catch { failed(); }
          finally { busy = false; }
        },
      });
      googleId.renderButton(target, { theme: "outline", size: "large", width: Math.min(300, target.clientWidth) });
      status.textContent = "";
    } catch { failed(); }
  }
  new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
  mount();
})();
