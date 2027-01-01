const encoder = new TextEncoder();
const COOKIE_NAME = "arix_admin";
const SESSION_SECONDS = 8 * 60 * 60;

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value))));
}

export async function sha256(value) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomToken(bytes = 32) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return toBase64Url(value);
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => {
    const i = part.indexOf("=");
    return i < 0 ? ["", ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter(([key]) => key));
}

export async function createSessionCookie(env, request) {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const value = `${expiry}.${await sign(String(expiry), env.SESSION_SECRET)}`;
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}${secure}`;
}

export function clearSessionCookie(request) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
}

export async function isAdmin(request, env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return false;
  const value = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
  if (!value) return false;
  const [expiryText, signature, extra] = value.split(".");
  const expiry = Number(expiryText);
  if (!signature || extra || !Number.isSafeInteger(expiry) || expiry < Date.now() / 1000) return false;
  const expected = await sign(String(expiry), env.SESSION_SECRET);
  return signature === expected;
}

export function isSameOriginMutation(request) {
  const origin = request.headers.get("origin");
  return Boolean(origin && origin === new URL(request.url).origin);
}

export function extractApiKey(request) {
  const auth = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (auth) return auth[1];
  const xApiKey = request.headers.get("x-api-key") || request.headers.get("api-key");
  return xApiKey ? xApiKey.trim() : "";
}

export async function authorizedApiKey(request, env, updateLastUsed = true) {
  const token = extractApiKey(request);
  if (!token || !env.DB) return false;
  const row = await env.DB.prepare("SELECT id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(await sha256(token)).first();
  if (row && updateLastUsed) {
    await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), row.id).run();
  }
  return Boolean(row);
}

export { SESSION_SECONDS };
