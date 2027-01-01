/* Arix Gateway — GitHub OAuth session, 3-key limit, and SDK examples for arix.us.ci */
(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const DEFAULT_BASE_URL = `${window.location.origin}/v1`;
  const MAX_KEYS = 3;

  const SDK_SNIPPETS = {
    python: {
      endpoint: "POST /v1/chat/completions",
      code: `from openai import OpenAI

client = OpenAI(
    api_key="arix_live_your_key",
    base_url="https://arix.us.ci/v1",
)

reply = client.chat.completions.create(
    model="arix-forge-v1",
    messages=[{"role": "user", "content": "مرحبا Arix"}],
)
print(reply.choices[0].message.content)`,
    },
    codex: {
      endpoint: "POST /v1/responses",
      code: `# ~/.codex/config.toml
model = "arix-forge-v1"
model_provider = "arix"

[model_providers.arix]
name = "Arix Gateway"
base_url = "https://arix.us.ci/v1"
env_key = "ARIX_API_KEY"
wire_api = "responses"`,
    },
    opencode: {
      endpoint: "POST /v1/responses",
      code: `// ~/.config/opencode/opencode.json
{
  "provider": {
    "arix": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://arix.us.ci/v1",
        "apiKey": "arix_live_your_key"
      },
      "models": {
        "arix-forge-v1": { "name": "Arix Forge" },
        "arix-nova-v1": { "name": "Arix Nova" }
      }
    }
  }
}`,
    },
    claude: {
      endpoint: "POST /v1/messages",
      code: `# Claude Code / Anthropic SDK
export ANTHROPIC_BASE_URL="https://arix.us.ci"
export ANTHROPIC_AUTH_TOKEN="arix_live_your_key"
export ANTHROPIC_MODEL="arix-forge-v1"

claude`,
    },
    curl: {
      endpoint: "POST /v1/chat/completions",
      code: `curl https://arix.us.ci/v1/chat/completions \\
  -H "Authorization: Bearer arix_live_your_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "arix-forge-v1",
    "stream": true,
    "messages": [{"role": "user", "content": "مرحبا"}]
  }'`,
    },
  };

  const toast = (message) => {
    const node = $("#toast");
    if (!node) return;
    node.textContent = message;
    node.classList.add("is-visible");
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => node.classList.remove("is-visible"), 2600);
  };

  const setError = (message) => {
    const gateNode = $("#gate-error");
    if (gateNode) {
      gateNode.textContent = message;
      gateNode.hidden = !message;
    }
    const node = $("#dashboard-error");
    if (node) {
      node.textContent = message;
      node.hidden = !message;
    } else if (!gateNode) {
      toast(message);
    }
  };

  const AUTH_ERROR_MESSAGES = {
    oauth_state: "انتهت صلاحية جلسة الدخول عبر GitHub. اضغط «المتابعة عبر GitHub» مرة أخرى.",
    oauth_config: "تسجيل الدخول عبر GitHub غير مكتمل الإعداد على الخادم.",
    oauth_credentials: "بيانات تطبيق GitHub OAuth غير صحيحة على الخادم.",
    oauth_token: "تعذر إكمال التحقق مع GitHub. أعد المحاولة.",
    oauth_user: "تعذر قراءة بيانات حساب GitHub. أعد المحاولة.",
    db: "تعذر حفظ الحساب في قاعدة البيانات. حاول لاحقاً.",
    oauth_failed: "تعذر إتمام تسجيل الدخول عبر GitHub. حاول مرة أخرى.",
  };

  const api = async (path, options = {}) => {
    const response = await fetch(path, {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });
    let data = {};
    try { data = await response.json(); } catch {}
    if (!response.ok) throw new Error(data.error?.message || data.error || "حدث خطأ غير متوقع.");
    return data;
  };

  const copy = async (value) => {
    try {
      await navigator.clipboard.writeText(value);
      toast("تم النسخ إلى الحافظة");
    } catch {
      toast("تعذر النسخ تلقائيًا");
    }
  };

  // Mobile menu toggle + Escape support
  const menuToggle = $("#menu-toggle");
  const mobileNav = $("#mobile-nav");
  const closeMenu = () => {
    if (!menuToggle || !mobileNav) return;
    menuToggle.setAttribute("aria-expanded", "false");
    mobileNav.hidden = true;
  };
  menuToggle?.addEventListener("click", () => {
    const expanded = menuToggle.getAttribute("aria-expanded") === "true";
    menuToggle.setAttribute("aria-expanded", String(!expanded));
    mobileNav.hidden = expanded;
  });
  mobileNav?.querySelectorAll("a").forEach((link) => link.addEventListener("click", closeMenu));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenu();
  });

  // SDK switcher tabs
  const sdkCodeEl = $("#sdk-code code");
  const sdkEndpointLabel = $("#sdk-endpoint-label");
  document.querySelectorAll(".sdk-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const spec = SDK_SNIPPETS[tab.dataset.sdk];
      if (!spec || !sdkCodeEl) return;
      document.querySelectorAll(".sdk-tab").forEach((t) => {
        t.classList.remove("is-active");
        t.setAttribute("aria-selected", "false");
      });
      tab.classList.add("is-active");
      tab.setAttribute("aria-selected", "true");
      sdkCodeEl.textContent = spec.code;
      if (sdkEndpointLabel) sdkEndpointLabel.textContent = spec.endpoint;
    });
  });

  const renderKeys = (keys) => {
    const list = $("#keys-list");
    const activeKeys = (keys || []).filter((k) => !k.revoked_at);
    $("#keys-count").textContent = `${activeKeys.length} / ${MAX_KEYS} مفاتيح نشطة`;

    const createBtn = $("#create-key-open");
    if (createBtn) {
      const limitReached = activeKeys.length >= MAX_KEYS;
      createBtn.disabled = limitReached;
      createBtn.textContent = limitReached ? "الحد الأقصى (3)" : "+ مفتاح جديد";
    }

    if (!keys.length) {
      list.innerHTML = '<p class="form-note">لا توجد مفاتيح بعد. أنشئ أول مفتاح الآن.</p>';
      return;
    }
    list.replaceChildren(...keys.map((key) => {
      const item = document.createElement("div");
      item.className = "key-item";
      const meta = document.createElement("div");
      const title = document.createElement("b");
      title.textContent = key.revoked_at ? `${key.name} (ملغي)` : key.name;
      const prefix = document.createElement("code");
      prefix.textContent = `${key.prefix}••••••••`;
      const date = document.createElement("small");
      date.textContent = new Date(key.created_at).toLocaleDateString("ar-IQ");
      meta.append(title, prefix, date);

      if (!key.revoked_at) {
        const revoke = document.createElement("button");
        revoke.className = "revoke-button";
        revoke.type = "button";
        revoke.dataset.revoke = key.id;
        revoke.textContent = "إلغاء";
        item.append(meta, revoke);
      } else {
        item.append(meta);
      }
      return item;
    }));
  };

  const loadKeys = async () => {
    const list = $("#keys-list");
    if (!list) return;
    list.innerHTML = '<div class="list-loading"><span class="spinner"></span> تحميل المفاتيح...</div>';
    try {
      const data = await api("/api/keys", { headers: {} });
      if (data.base_url) $("#user-base-url").textContent = data.base_url;
      renderKeys(data.keys || []);
    } catch (error) {
      setError(error.message);
    }
  };

  const enterDashboard = async ({ user, base_url, key }) => {
    $("#auth-container").hidden = true;
    $("#keys-panel").hidden = false;
    $("#dashboard-title").textContent = "لوحة المفاتيح والربط";
    $("#user-name-label").textContent = user?.name || "مستخدم GitHub";
    $("#user-email-label").textContent = user?.email || "";
    $("#user-base-url").textContent = base_url || DEFAULT_BASE_URL;
    if (key?.key) {
      $("#new-key-value").textContent = key.key;
      $("#new-key-box").hidden = false;
    }
    await loadKeys();
  };

  const SESSION_REASON_MESSAGES = {
    no_cookie: "تم استلام الحساب من GitHub لكن المتصفح لم يحفظ كوكي الجلسة (arix_session). عطّل مانع الكوكيز أو جرّب متصفحاً آخر.",
    expired: "انتهت صلاحية جلسة الدخول. أعد المحاولة.",
    bad_signature: "تعذر التحقق من توقيع الجلسة. تأكد أن SESSION_SECRET في Cloudflare لم يتغير ثم أعد المحاولة.",
    bad_format: "كوكي الجلسة تالف. امسح كوكيز الموقع وأعد المحاولة.",
    user_not_found: "الجلسة صحيحة لكن الحساب غير موجود في قاعدة البيانات.",
    db_error: "تعذر قراءة الحساب من قاعدة البيانات.",
    server_not_configured: "إعداد الجلسات أو قاعدة البيانات غير مكتمل على الخادم.",
  };

  // Restore session on load & handle OAuth errors
  (async () => {
    const params = new URLSearchParams(window.location.search);
    const authError = params.get("auth_error");
    if (authError) {
      setError(AUTH_ERROR_MESSAGES[authError] || AUTH_ERROR_MESSAGES.oauth_failed);
      window.history.replaceState({}, "", `${window.location.pathname}#keys`);
    }
    // One-time login token from the GitHub callback (#auth=...): exchange it same-origin for a session cookie.
    const tokenMatch = /^#auth=([A-Za-z0-9_-]+)$/.exec(window.location.hash || "");
    if (tokenMatch) {
      const loginToken = tokenMatch[1];
      window.history.replaceState({}, "", `${window.location.pathname}#keys`);
      try {
        const data = await api("/api/auth/session", { method: "POST", body: JSON.stringify({ token: loginToken }) });
        if (data.authenticated && data.user) {
          setError("");
          await enterDashboard(data);
          document.getElementById("keys")?.scrollIntoView();
          return;
        }
      } catch (error) {
        setError(error?.message || "تعذر إكمال تسجيل الدخول عبر GitHub.");
      }
    }
    try {
      const me = await api("/api/auth/me", { headers: {} });
      if (me.authenticated && me.user) {
        setError("");
        await enterDashboard(me);
        return;
      }
      if (authError) return;
      if (me.last_auth && me.last_auth !== "ok") {
        setError(AUTH_ERROR_MESSAGES[me.last_auth] || AUTH_ERROR_MESSAGES.oauth_failed);
      } else if (me.last_auth === "ok") {
        setError(SESSION_REASON_MESSAGES[me.session] || `تعذر التحقق من الجلسة بعد الدخول (${me.session || "unknown"}). أعد المحاولة.`);
      } else if (me.github_enabled === false) {
        setError("تسجيل الدخول عبر GitHub غير مفعّل حالياً على الخادم.");
      }
    } catch (error) {
      setError(`تعذر الاتصال بالخادم للتحقق من الجلسة: ${error?.message || "خطأ غير معروف"}`);
    }
  })();

  $("#logout-button")?.addEventListener("click", async () => {
    const button = $("#logout-button");
    if (button) button.disabled = true;
    try {
      await api("/api/auth/logout", { method: "POST", body: "{}" });
      setError("");
      window.history.replaceState({}, "", `${window.location.pathname}#keys`);
      window.location.reload();
    } catch (error) {
      setError(error.message);
      if (button) button.disabled = false;
    }
  });

  $("#create-key-open")?.addEventListener("click", () => {
    $("#create-key-form").hidden = false;
    $("#key-name").focus();
  });
  $("#create-key-cancel")?.addEventListener("click", () => {
    $("#create-key-form").hidden = true;
  });

  $("#create-key-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    setError("");
    const form = event.currentTarget;
    const btn = $("button[type=submit]", form);
    btn.disabled = true;
    try {
      const data = await api("/api/keys", {
        method: "POST",
        body: JSON.stringify({ name: $("#key-name").value }),
      });
      $("#new-key-value").textContent = data.key.key;
      $("#new-key-box").hidden = false;
      $("#create-key-form").hidden = true;
      $("#key-name").value = "";
      await loadKeys();
      toast("تم إنشاء المفتاح — انسخه الآن");
    } catch (error) {
      setError(error.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("#copy-base-url")?.addEventListener("click", () => copy($("#user-base-url").textContent));
  $("#copy-new-key")?.addEventListener("click", () => copy($("#new-key-value").textContent));
  $("#dismiss-new-key")?.addEventListener("click", () => {
    $("#new-key-box").hidden = true;
    $("#new-key-value").textContent = "";
  });

  $("#keys-list")?.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-revoke]");
    if (!button) return;
    button.disabled = true;
    try {
      await api(`/api/keys/${encodeURIComponent(button.dataset.revoke)}`, { method: "DELETE", body: "{}" });
      await loadKeys();
      toast("تم إلغاء المفتاح");
    } catch (error) {
      setError(error.message);
      button.disabled = false;
    }
  });

  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", () => copy(button.dataset.copy));
  });
  document.querySelectorAll("[data-copy-target]").forEach((button) => {
    button.addEventListener("click", () => {
      const target = document.getElementById(button.dataset.copyTarget);
      if (target) copy(target.innerText);
    });
  });
})();
