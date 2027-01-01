import {
  createUserSessionCookie,
  ensureAuthSchema,
  randomToken,
  sha256,
} from "../../../_shared/auth.js";
import { json } from "../../../_shared/http.js";

const clean = (value) => (typeof value === "string" ? value.trim() : "");

function parseCookies(header = "") {
  return Object.fromEntries(String(header || "").split(";").map((part) => {
    const i = part.indexOf("=");
    return i < 0 ? ["", ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter(([key]) => key));
}

const AUTH_STATUS_COOKIE = "arix_auth_status";

const statusCookie = (code, secure) =>
  `${AUTH_STATUS_COOKIE}=${encodeURIComponent(code)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=300${secure}`;

const backToGate = (code, secure) => new Response(null, {
  status: 302,
  headers: {
    location: `/?auth_error=${encodeURIComponent(code)}#keys`,
    "set-cookie": statusCookie(code, secure),
    "cache-control": "no-store",
  },
});

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const cookies = parseCookies(request.headers.get("cookie") || "");
  const expectedState = cookies.arix_oauth_state || "";

  if (!code || !state || !expectedState || state !== expectedState) return backToGate("oauth_state", secure);

  const clientId = clean(env.GITHUB_CLIENT_ID);
  const clientSecret = clean(env.GITHUB_CLIENT_SECRET);
  const sessionSecret = clean(env.SESSION_SECRET);
  if (!clientId || !clientSecret || !env.DB || sessionSecret.length < 32) {
    return json({ error: "GitHub OAuth not configured." }, 503);
  }

  try {
    const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: `${url.origin}/api/auth/github/callback`,
      }),
    });
    const tokenData = await tokenResp.json().catch(() => ({}));
    const accessToken = tokenData.access_token;
    if (!accessToken) {
      return backToGate(tokenData.error === "incorrect_client_credentials" ? "oauth_credentials" : "oauth_token", secure);
    }

    const ghHeaders = {
      authorization: `Bearer ${accessToken}`,
      accept: "application/vnd.github+json",
      "user-agent": "arix-gateway",
    };
    const userResp = await fetch("https://api.github.com/user", { headers: ghHeaders });
    if (!userResp.ok) return backToGate("oauth_user", secure);
    const ghUser = await userResp.json();

    let email = typeof ghUser.email === "string" ? ghUser.email.trim().toLowerCase() : "";
    if (!email) {
      const emailsResp = await fetch("https://api.github.com/user/emails", { headers: ghHeaders });
      if (emailsResp.ok) {
        const emails = await emailsResp.json().catch(() => []);
        const primary = Array.isArray(emails)
          ? (emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) || emails[0])
          : null;
        if (primary?.email) email = String(primary.email).trim().toLowerCase();
      }
    }
    if (!email) {
      email = `${String(ghUser.login || ghUser.id || "user").toLowerCase()}@users.noreply.github.com`;
    }

    const displayName = String(ghUser.name || ghUser.login || "GitHub User").trim().slice(0, 60);

    let user;
    let newRawKey = "";
    try {
      await ensureAuthSchema(env.DB);
      user = await env.DB.prepare("SELECT id, name, email, created_at FROM users WHERE email = ?")
        .bind(email).first();

      if (!user) {
        const userId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        // GitHub-only accounts never use a password; store a random unusable marker (not a PBKDF2 hash).
        const passwordMarker = `github$${randomToken(24)}`;
        await env.DB.prepare("INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(userId, displayName, email, passwordMarker, createdAt).run();
        user = { id: userId, name: displayName, email, created_at: createdAt };

        newRawKey = `arix_live_${randomToken(32)}`;
        await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID(), userId, "GitHub Key", newRawKey.slice(0, 18), await sha256(newRawKey), createdAt).run();
      }
    } catch (dbError) {
      // If a concurrent first login already created the user, reuse that row.
      try {
        user = await env.DB.prepare("SELECT id, name, email, created_at FROM users WHERE email = ?")
          .bind(email).first();
      } catch { /* ignore */ }
      if (!user) {
        console.error("github_callback_db_error", dbError);
        return backToGate("db", secure);
      }
      newRawKey = "";
    }

    const headers = new Headers({
      location: "/#keys",
      "cache-control": "no-store",
    });
    headers.append("set-cookie", await createUserSessionCookie(user.id, env, request));
    headers.append("set-cookie", `arix_oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
    headers.append("set-cookie", statusCookie("ok", secure));
    if (newRawKey) {
      headers.append("set-cookie", `arix_new_key=${encodeURIComponent(newRawKey)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=120${secure}`);
    }
    return new Response(null, { status: 302, headers });
  } catch (error) {
    console.error("github_callback_error", error);
    return backToGate("oauth_failed", secure);
  }
}
