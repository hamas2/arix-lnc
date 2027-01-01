import { ensureAuthSchema, getSessionUser, isSameOriginMutation, randomToken, sha256 } from "../../_shared/auth.js";
import { errorResponse, json, readJson } from "../../_shared/http.js";

export async function onRequestGet({ request, env }) {
  const user = await getSessionUser(request, env);
  if (!user) return json({ error: "يرجى تسجيل الدخول أولاً." }, 401);
  await ensureAuthSchema(env.DB);
  const { results } = await env.DB.prepare(`SELECT id, name, prefix, created_at, last_used_at, revoked_at
    FROM api_keys WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`).bind(user.id).all();
  return json({ keys: results, base_url: `${new URL(request.url).origin}/v1` }, 200, { "cache-control": "no-store" });
}

export async function onRequestPost({ request, env }) {
  if (!isSameOriginMutation(request)) return json({ error: "تحقق المصدر فشل." }, 403);
  const user = await getSessionUser(request, env);
  if (!user) return json({ error: "يرجى تسجيل الدخول أولاً." }, 401);
  let body;
  try { body = await readJson(request, 8_000); } catch (error) { return errorResponse(error); }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 60) return json({ error: "اسم المفتاح يجب أن يكون بين 1 و 60 حرفًا." }, 400);

  await ensureAuthSchema(env.DB);
  const activeCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM api_keys WHERE user_id = ? AND revoked_at IS NULL")
    .bind(user.id).first();
  if ((activeCount?.cnt || 0) >= 10) return json({ error: "وصلت للحد الأقصى (10 مفاتيح نشطة لكل حساب)." }, 400);

  const key = `arix_live_${randomToken(32)}`;
  const id = crypto.randomUUID();
  const prefix = key.slice(0, 18);
  const createdAt = new Date().toISOString();
  await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, name, prefix, await sha256(key), createdAt).run();
  return json({
    key: { id, name, prefix, key, created_at: createdAt },
    base_url: `${new URL(request.url).origin}/v1`,
  }, 201, { "cache-control": "no-store" });
}
