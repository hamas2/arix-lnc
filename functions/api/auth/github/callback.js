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

// Lightweight diagnostics (status codes only, no emails/tokens) so login failures can be traced.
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

const AUTH_STATUS_COOKIE = "arix_auth_status";

const statusCookie = (code, secure) =>
  `${AUTH_STATUS_COOKIE}=${encodeURIComponent(code)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=300${secure}`;

const backToGate = (env, code, secure) => {
  logAuthEvent(env, "fail", code);
  return new Response(null, {
    status: 302,
    headers: {
      location: `/?auth_error=${encodeURIComponent(code)}#keys`,
      "set-cookie": statusCookie(code, secure),
      "cache-control": "no-store",
    },
  });
};

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const cookies = parseCookies(request.headers.get("cookie") || "");
  const expectedState = cookies.arix_oauth_state || "";

  logAuthEvent(env, "callback_hit", `code=${code ? "yes" : "no"} state=${state ? "yes" : "no"} state_cookie=${expectedState ? "yes" : "no"} match=${Boolean(state && expectedState && state === expectedState)}`);

  if (!code || !state || !expectedState || state !== expectedState) return backToGate(env, "oauth_state", secure);

  const clientId = clean(env.GITHUB_CLIENT_ID);
  const clientSecret = clean(env.GITHUB_CLIENT_SECRET);
  const sessionSecret = clean(env.SESSION_SECRET);
  if (!clientId || !clientSecret || !env.DB || sessionSecret.length < 32) {
    logAuthEvent(env, "config_missing", `id=${Boolean(clientId)} secret=${Boolean(clientSecret)} db=${Boolean(env.DB)} session=${sessionSecret.length}`);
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
      const errCode = String(tokenData.error || `http_${tokenResp.status}`);
      logAuthEvent(env, "token_error", errCode);
      return backToGate(env, errCode === "incorrect_client_credentials" ? "oauth_credentials" : "oauth_token", secure);
    }
    logAuthEvent(env, "token_ok");

    const ghHeaders = {
      authorization: `Bearer ${accessToken}`,
      accept: "application/vnd.github+json",
      "user-agent": "arix-gateway",
    };
    const userResp = await fetch("https://api.github.com/user", { headers: ghHeaders });
    if (!userResp.ok) {
      logAuthEvent(env, "github_user_error", `http_${userResp.status}`);
      return backToGate(env, "oauth_user", secure);
    }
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
      } else {
        logAuthEvent(env, "github_emails_error", `http_${emailsResp.status}`);
      }
    }
    if (!email) {
      email = `${String(ghUser.login || ghUser.id || "user").toLowerCase()}@users.noreply.github.com`;
    }

    const displayName = String(ghUser.name || ghUser.login || "GitHub User").trim().slice(0, 60);

    // Stability: link accounts to the GitHub numeric ID so a changed/private email never opens a second account.
    const githubId = String(ghUser.id || "").trim();
    let user;
    let newRawKey = "";
    let userCreated = false;
    try {
      await ensureAuthSchema(env.DB);
      if (githubId) {
        user = await env.DB.prepare("SELECT id, name, email, github_id, created_at FROM users WHERE github_id = ?")
          .bind(githubId).first();
      }
      if (!user) {
        user = await env.DB.prepare("SELECT id, name, email, github_id, created_at FROM users WHERE email = ?")
          .bind(email).first();
        if (user && githubId && !user.github_id) {
          await env.DB.prepare("UPDATE users SET github_id = ? WHERE id = ? AND (github_id IS NULL OR github_id = '')")
            .bind(githubId, user.id).run();
        }
      }

      if (!user) {
        const userId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        // GitHub-only accounts never use a password; store a random unusable marker (not a PBKDF2 hash).
        const passwordMarker = `github$${randomToken(24)}`;
        await env.DB.prepare("INSERT INTO users (id, name, email, password_hash, github_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(userId, displayName, email, passwordMarker, githubId || null, createdAt).run();
        user = { id: userId, name: displayName, email, github_id: githubId || null, created_at: createdAt };
        userCreated = true;

        newRawKey = `arix_live_${randomToken(32)}`;
        await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID(), userId, "GitHub Key", newRawKey.slice(0, 18), await sha256(newRawKey), createdAt).run();
      }
    } catch (dbError) {
      logAuthEvent(env, "db_error", String(dbError?.message || dbError));
      // If a concurrent first login already created the user, reuse that row.
      try {
        if (githubId) {
          user = await env.DB.prepare("SELECT id, name, email, github_id, created_at FROM users WHERE github_id = ?")
            .bind(githubId).first();
        }
        if (!user) {
          user = await env.DB.prepare("SELECT id, name, email, github_id, created_at FROM users WHERE email = ?")
            .bind(email).first();
        }
      } catch { /* ignore */ }
      if (!user) return backToGate(env, "db", secure);
      newRawKey = "";
      userCreated = false;
    }
    logAuthEvent(env, "db_ok", userCreated ? "new_user" : "existing_user");

    // One-time same-origin login token delivered in the URL fragment.
    // The page exchanges it via POST /api/auth/session, which sets the cookie from a same-origin
    // response (reliable even when a browser drops cookies set on the cross-site GitHub redirect).
    let loginToken = "";
    try {
      await ensureAuthSchema(env.DB);
      loginToken = randomToken(32);
      await env.DB.prepare(
        "INSERT INTO login_tokens (token_hash, user_id, expires_at, used_at, new_key) VALUES (?, ?, ?, NULL, ?)"
      ).bind(await sha256(loginToken), user.id, Math.floor(Date.now() / 1000) + 180, newRawKey || null).run();
    } catch (tokenError) {
      loginToken = "";
      logAuthEvent(env, "token_store_error", String(tokenError?.message || tokenError));
    }

    const headers = new Headers({
      location: loginToken ? `/#auth=${loginToken}` : "/?auth=ok#keys",
      "cache-control": "no-store",
    });
    headers.append("set-cookie", await createUserSessionCookie(user.id, env, request));
    headers.append("set-cookie", `arix_oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
    headers.append("set-cookie", statusCookie("ok", secure));
    if (newRawKey) {
      headers.append("set-cookie", `arix_new_key=${encodeURIComponent(newRawKey)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=120${secure}`);
    }
    await logAuthEvent(env, "success", `${userCreated ? "new_user" : "existing_user"} token=${loginToken ? "yes" : "no"}`);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    logAuthEvent(env, "exception", String(error?.message || error));
    console.error("github_callback_error", error);
    return backToGate(env, "oauth_failed", secure);
  }
}
