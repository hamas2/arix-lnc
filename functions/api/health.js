import { ensureAuthSchema } from "../_shared/auth.js";
import { json } from "../_shared/http.js";

export async function onRequestGet({ env }) {
  if (!env.DB) return json({ ok: false, db: "missing_binding" }, 503, { "cache-control": "no-store" });
  try {
    await ensureAuthSchema(env.DB);
    await env.DB.prepare("SELECT COUNT(*) AS cnt FROM users").first();
    return json({ ok: true, db: "ready" }, 200, { "cache-control": "no-store" });
  } catch (error) {
    console.error("health_db_error", error);
    return json({ ok: false, db: "error", message: String(error?.message || error).slice(0, 160) }, 503, { "cache-control": "no-store" });
  }
}
