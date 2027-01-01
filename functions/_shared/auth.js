const encoder = new TextEncoder();
const COOKIE_NAME = "arix_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;

let schemaReadyPromise = null;

export async function ensureAuthSchema(db) {
  if (!db) return;
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        github_id TEXT,
        created_at TEXT NOT NULL
      )`).run();
      try {
        await db.prepare("ALTER TABLE users ADD COLUMN github_id TEXT").run();
      } catch {
        /* Column github_id already exists. */
      }
      await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)").run();
      await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users(github_id) WHERE github_id IS NOT NULL").run();
      try {
        await db.prepare("ALTER TABLE api_keys ADD COLUMN user_id TEXT").run();
      } catch {
        /* Column user_id already exists. */
      }
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id, revoked_at)").run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS login_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at TEXT,
        new_key TEXT
      )`).run();
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const padded = str.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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

export async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return `pbkdf2$100000$${toBase64Url(salt)}$${toBase64Url(new Uint8Array(derived))}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 10_000) return false;
  const salt = fromBase64Url(parts[2]);
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return timingSafeEqual(toBase64Url(new Uint8Array(derived)), parts[3]);
}

function parseCookies(header = "") {
  return Object.fromEntries(String(header || "").split(";").map((part) => {
    const i = part.indexOf("=");
    return i < 0 ? ["", ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter(([key]) => key));
}

export async function createUserSessionCookie(userId, env, request) {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = `${userId}.${expiry}`;
  const value = `${payload}.${await sign(payload, env.SESSION_SECRET)}`;
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  // SameSite=Lax keeps the cookie working after the cross-site redirect back from GitHub.
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}${secure}`;
}

export function clearSessionCookie(request) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

export async function verifySession(request, env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32 || !env.DB) return { user: null, reason: "server_not_configured" };
  let value;
  try { value = parseCookies(request.headers.get("cookie"))[COOKIE_NAME]; } catch { return { user: null, reason: "bad_format" }; }
  if (!value) return { user: null, reason: "no_cookie" };
  const parts = value.split(".");
  if (parts.length !== 3) return { user: null, reason: "bad_format" };
  const [userId, expiryText, signature] = parts;
  const expiry = Number(expiryText);
  if (!userId || !signature || !Number.isSafeInteger(expiry)) return { user: null, reason: "bad_format" };
  if (expiry < Date.now() / 1000) return { user: null, reason: "expired" };
  const expected = await sign(`${userId}.${expiry}`, env.SESSION_SECRET);
  if (!timingSafeEqual(signature, expected)) return { user: null, reason: "bad_signature" };
  try {
    await ensureAuthSchema(env.DB);
    const user = await env.DB.prepare("SELECT id, name, email, created_at FROM users WHERE id = ?").bind(userId).first();
    return user ? { user, reason: "ok" } : { user: null, reason: "user_not_found" };
  } catch (error) {
    console.error("verify_session_db_error", error);
    return { user: null, reason: "db_error" };
  }
}

export async function getSessionUser(request, env) {
  return (await verifySession(request, env)).user;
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
