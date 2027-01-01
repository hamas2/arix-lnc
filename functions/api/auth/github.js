import { randomToken } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

const clean = (value) => (typeof value === "string" ? value.trim() : "");

async function logAuthEvent(env, step, detail = "") {
  try {
    if (!env.DB) return;
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS auth_events (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, step TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '')"
    ).run();
    await env.DB.prepare("INSERT INTO auth_events (created_at, step, detail) VALUES (?, ?, ?)")
      .bind(new Date().toISOString(), String(step).slice(0, 60), String(detail).slice(0, 200)).run();
  } catch { /* diagnostics must never break login */ }
}

export async function onRequestGet({ request, env }) {
  const clientId = clean(env.GITHUB_CLIENT_ID);
  const clientSecret = clean(env.GITHUB_CLIENT_SECRET);
  const sessionSecret = clean(env.SESSION_SECRET);
  if (!clientId || !clientSecret || sessionSecret.length < 32 || !env.DB) {
    await logAuthEvent(env, "start_blocked", `id=${Boolean(clientId)} secret=${Boolean(clientSecret)} db=${Boolean(env.DB)} session=${sessionSecret.length}`);
    return json({ error: "تسجيل GitHub غير مفعّل بعد. أضف GITHUB_CLIENT_ID و GITHUB_CLIENT_SECRET في Cloudflare." }, 503);
  }
  const url = new URL(request.url);
  const state = randomToken(24);
  const redirectUri = `${url.origin}/api/auth/github/callback`;
  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "read:user user:email");
  authorizeUrl.searchParams.set("state", state);

  await logAuthEvent(env, "oauth_start", `origin=${url.origin}`);

  const secure = url.protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      location: authorizeUrl.toString(),
      "set-cookie": `arix_oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${secure}`,
      "cache-control": "no-store",
    },
  });
}
