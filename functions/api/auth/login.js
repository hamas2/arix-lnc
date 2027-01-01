import { createUserSessionCookie, ensureAuthSchema, isSameOriginMutation, sha256, verifyPassword } from "../../_shared/auth.js";
import { errorResponse, json, readJson } from "../../_shared/http.js";

const WINDOW_SECONDS = 15 * 60;
const LOCK_SECONDS = 15 * 60;

export async function onRequestPost({ request, env }) {
  if (!isSameOriginMutation(request)) return json({ error: "تحقق المصدر فشل." }, 403);
  if (!env.DB || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    return json({ error: "إعداد الخادم غير مكتمل (D1 أو SESSION_SECRET)." }, 503);
  }
  let body;
  try { body = await readJson(request, 8_000); } catch (error) { return errorResponse(error); }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password || password.length > 512) return json({ error: "أدخل البريد الإلكتروني وكلمة المرور." }, 400);

  await ensureAuthSchema(env.DB);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const ipHash = await sha256(`login:${ip}:${env.SESSION_SECRET}`);
  const now = Math.floor(Date.now() / 1000);
  const attempt = await env.DB.prepare("SELECT attempts, first_attempt_at, locked_until FROM login_attempts WHERE ip_hash = ?")
    .bind(ipHash).first();
  if (attempt?.locked_until > now) return json({ error: "محاولات كثيرة خاطئة. حاول بعد قليل." }, 429);

  const user = await env.DB.prepare("SELECT id, name, email, password_hash, created_at FROM users WHERE email = ?")
    .bind(email).first();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    const first = attempt && now - attempt.first_attempt_at < WINDOW_SECONDS ? attempt.first_attempt_at : now;
    const count = attempt && now - attempt.first_attempt_at < WINDOW_SECONDS ? attempt.attempts + 1 : 1;
    const lockedUntil = count >= 5 ? now + LOCK_SECONDS : 0;
    await env.DB.prepare(`INSERT INTO login_attempts (ip_hash, attempts, first_attempt_at, locked_until)
      VALUES (?, ?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET attempts = excluded.attempts,
      first_attempt_at = excluded.first_attempt_at, locked_until = excluded.locked_until`)
      .bind(ipHash, count, first, lockedUntil).run();
    return json({ error: "البريد الإلكتروني أو كلمة المرور غير صحيحة." }, 401);
  }

  await env.DB.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(ipHash).run();
  const origin = new URL(request.url).origin;
  return json({
    user: { id: user.id, name: user.name, email: user.email, created_at: user.created_at },
    base_url: `${origin}/v1`,
  }, 200, {
    "set-cookie": await createUserSessionCookie(user.id, env, request),
    "cache-control": "no-store",
  });
}
