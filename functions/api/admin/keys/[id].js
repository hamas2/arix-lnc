import { isAdmin, isSameOriginMutation } from "../../../_shared/auth.js";
import { json } from "../../../_shared/http.js";

export async function onRequestDelete({ request, env, params }) {
  if (!isSameOriginMutation(request)) return json({ error: "Origin check failed." }, 403);
  if (!await isAdmin(request, env)) return json({ error: "Not signed in." }, 401);
  if (!env.DB) return json({ error: "D1 is not connected." }, 503);
  const result = await env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), params.id).run();
  if (!result.meta.changes) return json({ error: "Key was not found or was already revoked." }, 404);
  return json({ ok: true });
}
