(() => {
  // Dioxus can mount the login form after this script, including after logout.
  const changeKey = "tsunoru.cloud.session-change";
  const privatePage = () => document.getElementById("organizer-private");
  let revision = 0;
  async function recheck() {
    const current = ++revision;
    const page = privatePage();
    if (!page) return;
    page.hidden = true;
    if (document.hidden) return;
    const retry = document.getElementById("session-retry");
    try {
      const response = await fetch("/api/organizer/session", { cache: "no-store" });
      if (!response.ok && response.status >= 500) throw new Error();
      const scope = response.ok && (await response.json()).storage_scope;
      if (revision !== current || !page.isConnected || document.hidden) return;
      if (!scope || page.dataset.scope !== scope) return location.reload();
      if (retry) retry.hidden = true;
      page.hidden = false;
    } catch {
      if (retry && revision === current && page.isConnected) {
        retry.hidden = false;
        retry.onclick = recheck;
      }
    }
  }
  window.addEventListener("storage", event => {
    if (event.key === changeKey) recheck();
  });
  document.addEventListener("visibilitychange", recheck);
  window.addEventListener("pagehide", () => {
    ++revision;
    const page = privatePage();
    if (page) page.hidden = true;
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) recheck();
  });

  let started;
  async function mount() {
    const page = privatePage();
    if (page && document.hidden) page.hidden = true;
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
