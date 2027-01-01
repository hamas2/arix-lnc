import { randomToken } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

const clean = (value) => (typeof value === "string" ? value.trim() : "");

export async function onRequestGet({ request, env }) {
  const clientId = clean(env.GITHUB_CLIENT_ID);
  const clientSecret = clean(env.GITHUB_CLIENT_SECRET);
  const sessionSecret = clean(env.SESSION_SECRET);
  if (!clientId || !clientSecret || sessionSecret.length < 32 || !env.DB) {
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
