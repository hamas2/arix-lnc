import { createSessionCookie, sha256 } from "../../_shared/auth.js";
import { json, readJson, errorResponse } from "../../_shared/http.js";

const WINDOW_SECONDS = 15 * 60;
const LOCK_SECONDS = 15 * 60;

export async function onRequestPost({ request, env }) {
  if (!env.DB || !env.ADMIN_PASSWORD || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    return json({ error: "Admin setup is incomplete. Add D1, ADMIN_PASSWORD, and a 32+ character SESSION_SECRET." }, 503);
  }
  let body;
  try { body = await readJson(request, 8_000); } catch (error) { return errorResponse(error); }
  if (typeof body.password !== "string" || body.password.length > 512) return json({ error: "Password is required." }, 400);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const ipHash = await sha256(ip + env.SESSION_SECRET);
  const now = Math.floor(Date.now() / 1000);
  const attempt = await env.DB.prepare("SELECT attempts, first_attempt_at, locked_until FROM login_attempts WHERE ip_hash = ?")
    .bind(ipHash).first();
  if (attempt?.locked_until > now) return json({ error: "Too many attempts. Try again later." }, 429);

  if (body.password !== env.ADMIN_PASSWORD) {
    const first = attempt && now - attempt.first_attempt_at < WINDOW_SECONDS ? attempt.first_attempt_at : now;
    const count = attempt && now - attempt.first_attempt_at < WINDOW_SECONDS ? attempt.attempts + 1 : 1;
    const lockedUntil = count >= 5 ? now + LOCK_SECONDS : 0;
    await env.DB.prepare(`INSERT INTO login_attempts (ip_hash, attempts, first_attempt_at, locked_until)
      VALUES (?, ?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET attempts = excluded.attempts,
      first_attempt_at = excluded.first_attempt_at, locked_until = excluded.locked_until`)
      .bind(ipHash, count, first, lockedUntil).run();
    return json({ error: "Password is incorrect." }, 401);
  }

  await env.DB.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(ipHash).run();
  return json({ ok: true }, 200, { "set-cookie": await createSessionCookie(env, request), "cache-control": "no-store" });
}
