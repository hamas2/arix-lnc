import { createUserSessionCookie, ensureAuthSchema, hashPassword, isSameOriginMutation, randomToken, sha256 } from "../../_shared/auth.js";
import { errorResponse, json, readJson } from "../../_shared/http.js";

const WINDOW_SECONDS = 60 * 60;

export async function onRequestPost({ request, env }) {
  if (!isSameOriginMutation(request)) return json({ error: "تحقق المصدر فشل." }, 403);
  if (!env.DB || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    return json({ error: "إعداد الخادم غير مكتمل (D1 أو SESSION_SECRET)." }, 503);
  }
  let body;
  try { body = await readJson(request, 8_000); } catch (error) { return errorResponse(error); }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (name.length < 2 || name.length > 60) return json({ error: "الاسم يجب أن يكون بين 2 و 60 حرفًا." }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return json({ error: "أدخل بريدًا إلكترونيًا صحيحًا." }, 400);
  if (password.length < 8 || password.length > 256) return json({ error: "كلمة المرور يجب أن تكون 8 أحرف على الأقل." }, 400);

  await ensureAuthSchema(env.DB);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const regIpHash = await sha256(`reg:${ip}:${env.SESSION_SECRET}`);
  const now = Math.floor(Date.now() / 1000);
  const attempt = await env.DB.prepare("SELECT attempts, first_attempt_at, locked_until FROM login_attempts WHERE ip_hash = ?")
    .bind(regIpHash).first();
  if (attempt && attempt.locked_until > now) {
    return json({ error: "تم تجاوز حد التسجيل المؤقت. حاول لاحقًا." }, 429);
  }

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "هذا البريد مسجّل مسبقًا. سجّل الدخول بدلاً من ذلك." }, 409);

  const userId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const passwordHash = await hashPassword(password);

  await env.DB.prepare("INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(userId, name, email, passwordHash, createdAt).run();

  const rawKey = `arix_live_${randomToken(32)}`;
  const keyId = crypto.randomUUID();
  const prefix = rawKey.slice(0, 18);
  await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(keyId, userId, "Default Key", prefix, await sha256(rawKey), createdAt).run();

  const first = attempt && now - attempt.first_attempt_at < WINDOW_SECONDS ? attempt.first_attempt_at : now;
  const count = attempt && now - attempt.first_attempt_at < WINDOW_SECONDS ? attempt.attempts + 1 : 1;
  const lockedUntil = count >= 8 ? now + WINDOW_SECONDS : 0;
  await env.DB.prepare(`INSERT INTO login_attempts (ip_hash, attempts, first_attempt_at, locked_until)
    VALUES (?, ?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET attempts = excluded.attempts,
    first_attempt_at = excluded.first_attempt_at, locked_until = excluded.locked_until`)
    .bind(regIpHash, count, first, lockedUntil).run();

  const origin = new URL(request.url).origin;
  return json({
    user: { id: userId, name, email, created_at: createdAt },
    base_url: `${origin}/v1`,
    key: { id: keyId, name: "Default Key", prefix, key: rawKey, created_at: createdAt },
  }, 201, {
    "set-cookie": await createUserSessionCookie(userId, env, request),
    "cache-control": "no-store",
  });
}
