/* Arix lnc — focused GitHub login page. */
(() => {
  const errorNode = document.getElementById("login-error");
  const showError = (message) => { if (errorNode) { errorNode.textContent = message; errorNode.hidden = false; } };
  const authErrors = {
    oauth_state: "انتهت صلاحية جلسة GitHub. اضغط المتابعة وحاول مرة ثانية.",
    oauth_config: "تسجيل الدخول عبر GitHub غير مكتمل الإعداد على الخادم.",
    oauth_credentials: "بيانات GitHub OAuth غير صحيحة على الخادم.",
    oauth_token: "تعذر إكمال التحقق مع GitHub. حاول مرة ثانية.",
    oauth_user: "تعذر قراءة حساب GitHub. حاول مرة ثانية.",
    oauth_failed: "تعذر إتمام تسجيل الدخول عبر GitHub. حاول مرة ثانية.",
  };
  const api = async (path, options = {}) => {
    const response = await fetch(path, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || "تعذر إكمال تسجيل الدخول.");
    return data;
  };
  (async () => {
    const authError = new URLSearchParams(window.location.search).get("auth_error");
    if (authError) {
      showError(authErrors[authError] || "تعذر إتمام تسجيل الدخول عبر GitHub. حاول مرة ثانية.");
      history.replaceState({}, "", "/login");
    }
    const token = /^#auth=([A-Za-z0-9_-]+)$/.exec(window.location.hash || "")?.[1];
    if (token) {
      history.replaceState({}, "", "/login");
      try { const data = await api("/api/auth/session", { method: "POST", body: JSON.stringify({ token }) }); if (data.authenticated) { window.location.replace("/#models"); return; } } catch (error) { showError(error.message); }
    }
    try { const me = await api("/api/auth/me"); if (me.authenticated) window.location.replace("/#models"); } catch (error) { showError(error.message); }
  })();
})();
