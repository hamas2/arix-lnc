import { createUserSessionCookie, ensureAuthSchema, sha256 } from "../../_shared/auth.js";
import { readJson } from "../../_shared/http.js";

const clean = (value) => (typeof value === "string" ? value.trim() : "");

async function logEvent(env, step, detail = "") {
  try {
    if (!env.DB) return;
    await env.DB.prepare("INSERT INTO auth_events (created_at, step, detail) VALUES (?, ?, ?)")
      .bind(new Date().toISOString(), String(step).slice(0, 60), String(detail).slice(0, 200)).run();
  } catch { /* diagnostics must never break login */ }
}

const fail = (message, status = 400) =>
  new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export async function onRequestPost({ request, env }) {
  const sessionSecret = clean(env.SESSION_SECRET);
  if (!env.DB || sessionSecret.length < 32) return fail("إعداد الجلسة غير مكتمل على الخادم.", 503);

  let body;
  try { body = await readJson(request, 2000); } catch { return fail("طلب غير صالح.", 400); }
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!token) return fail("رمز الدخول مفقود.", 400);

  try {
    await ensureAuthSchema(env.DB);
    const now = Math.floor(Date.now() / 1000);
    const hash = await sha256(token);
    const row = await env.DB.prepare(
      "SELECT token_hash, user_id, expires_at, used_at, new_key FROM login_tokens WHERE token_hash = ?"
    ).bind(hash).first();
    if (!row || row.used_at || Number(row.expires_at) < now) {
      await logEvent(env, "session_token_fail", row ? (row.used_at ? "used" : "expired") : "not_found");
      return fail("انتهت صلاحية جلسة الدخول عبر GitHub. اضغط «المتابعة عبر GitHub» مرة أخرى.", 400);
    }

    const user = await env.DB.prepare("SELECT id, name, email, created_at FROM users WHERE id = ?")
      .bind(row.user_id).first();
    if (!user) {
      await logEvent(env, "session_token_fail", "user_missing");
      return fail("الحساب غير موجود.", 400);
    }

    const newKey = typeof row.new_key === "string" && row.new_key ? row.new_key : "";

    await env.DB.prepare("UPDATE login_tokens SET used_at = ?, new_key = NULL WHERE token_hash = ?")
      .bind(new Date().toISOString(), hash).run();

    const url = new URL(request.url);
    const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    headers.append("set-cookie", await createUserSessionCookie(user.id, env, request));
    const secure = url.protocol === "https:" ? "; Secure" : "";
    headers.append("set-cookie", `arix_new_key=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
    headers.append("set-cookie", `arix_auth_status=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
    headers.append("set-cookie", `arix_oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);

    await logEvent(env, "session_ok", `user=${user.id.slice(0, 8)} key=${newKey ? "new" : "existing"}`);

    return new Response(JSON.stringify({
      authenticated: true,
      user: { id: user.id, name: user.name, email: user.email, created_at: user.created_at },
      base_url: `${url.origin}/v1`,
      ...(newKey ? { key: { key: newKey } } : {}),
    }), { status: 200, headers });
  } catch (error) {
    console.error("session_exchange_error", error);
    await logEvent(env, "session_error", String(error?.message || error));
    return fail("تعذر إكمال تسجيل الدخول. حاول مرة أخرى.", 500);
  }
}
