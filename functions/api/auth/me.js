import { verifySession } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

function parseCookies(header = "") {
  return Object.fromEntries(String(header || "").split(";").map((part) => {
    const i = part.indexOf("=");
    return i < 0 ? ["", ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter(([k]) => k));
}

const clean = (value) => (typeof value === "string" ? value.trim() : "");

async function logMeEvent(env, step, detail = "") {
  try {
    if (!env.DB) return;
    await env.DB.prepare("INSERT INTO auth_events (created_at, step, detail) VALUES (?, ?, ?)")
      .bind(new Date().toISOString(), String(step).slice(0, 60), String(detail).slice(0, 200)).run();
  } catch { /* diagnostics must never break login */ }
}

export async function onRequestGet({ request, env }) {
  const { user, reason } = await verifySession(request, env);
  const githubEnabled = Boolean(
    clean(env.GITHUB_CLIENT_ID)
    && clean(env.GITHUB_CLIENT_SECRET)
    && clean(env.SESSION_SECRET).length >= 32
    && env.DB
  );
  const url = new URL(request.url);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  const cookies = parseCookies(request.headers.get("cookie") || "");

  if (!user) {
    // Log only when the browser actually sent session/oauth artifacts, to avoid noise from anonymous visits.
    if (cookies.arix_session || cookies.arix_auth_status) {
      const raw = cookies.arix_session || "";
      const parts = raw ? raw.split(".") : [];
      await logMeEvent(env, "me_fail", `reason=${reason} has_session=${Boolean(raw)} parts=${parts.length} status=${cookies.arix_auth_status || ""} ua=${(request.headers.get("user-agent") || "").slice(0, 40)}`);
    }
    return json({
      authenticated: false,
      github_enabled: githubEnabled,
      session: reason,
      last_auth: cookies.arix_auth_status || "",
    }, 200, { "cache-control": "no-store" });
  }

  await logMeEvent(env, "me_ok", `user=${user.id.slice(0, 8)} has_key_cookie=${Boolean(cookies.arix_new_key)}`);

  const headers = new Headers({ "cache-control": "no-store" });
  let oneTimeKey = null;
  if (cookies.arix_new_key) {
    try { oneTimeKey = decodeURIComponent(cookies.arix_new_key); } catch {}
    headers.append("set-cookie", `arix_new_key=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  }
  if (cookies.arix_auth_status) {
    headers.append("set-cookie", `arix_auth_status=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  }

  headers.set("content-type", "application/json; charset=utf-8");
  const publicUser = { id: user.id, name: user.name, email: user.email, created_at: user.created_at };
  return new Response(JSON.stringify({
    authenticated: true,
    github_enabled: githubEnabled,
    user: publicUser,
    base_url: `${url.origin}/v1`,
    ...(oneTimeKey ? { key: { key: oneTimeKey } } : {}),
  }), { status: 200, headers });
}
