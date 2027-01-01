import { ensureAuthSchema, getSessionUser, isSameOriginMutation } from "../../../_shared/auth.js";
import { json } from "../../../_shared/http.js";

export async function onRequestDelete({ request, env, params }) {
  if (!isSameOriginMutation(request)) return json({ error: "تحقق المصدر فشل." }, 403);
  const user = await getSessionUser(request, env);
  if (!user) return json({ error: "يرجى تسجيل الدخول أولاً." }, 401);
  await ensureAuthSchema(env.DB);
  const result = await env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), params.id, user.id).run();
  if (!result.meta.changes) return json({ error: "المفتاح غير موجود أو تم إلغاؤه مسبقًا." }, 404);
  return json({ ok: true });
}
