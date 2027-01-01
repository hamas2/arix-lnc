import { getSessionUser } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => {
    const i = part.indexOf("=");
    return i < 0 ? ["", ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter(([k]) => k));
}

const clean = (value) => (typeof value === "string" ? value.trim() : "");

export async function onRequestGet({ request, env }) {
  const user = await getSessionUser(request, env);
  const githubEnabled = Boolean(
    clean(env.GITHUB_CLIENT_ID)
    && clean(env.GITHUB_CLIENT_SECRET)
    && clean(env.SESSION_SECRET).length >= 32
    && env.DB
  );
  if (!user) return json({ authenticated: false, github_enabled: githubEnabled }, 200, { "cache-control": "no-store" });

  const url = new URL(request.url);
  const cookies = parseCookies(request.headers.get("cookie") || "");
  const headers = new Headers({ "cache-control": "no-store" });
  let oneTimeKey = null;
  if (cookies.arix_new_key) {
    try { oneTimeKey = decodeURIComponent(cookies.arix_new_key); } catch {}
    const secure = url.protocol === "https:" ? "; Secure" : "";
    headers.append("set-cookie", `arix_new_key=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  }

  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify({
    authenticated: true,
    github_enabled: githubEnabled,
    user,
    base_url: `${url.origin}/v1`,
    ...(oneTimeKey ? { key: { key: oneTimeKey } } : {}),
  }), { status: 200, headers });
}
