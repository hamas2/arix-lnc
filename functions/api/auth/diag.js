import { json } from "../../_shared/http.js";

export async function onRequestGet({ env }) {
  if (!env.DB) return json({ ok: false, error: "no_db" }, 503, { "cache-control": "no-store" });
  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS auth_events (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, step TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '')"
    ).run();
    const events = await env.DB.prepare(
      "SELECT id, created_at, step, detail FROM auth_events ORDER BY id DESC LIMIT 40"
    ).all();
    const users = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM users").first();
    const keys = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM api_keys").first();
    return json({
      ok: true,
      users: users?.cnt ?? 0,
      api_keys: keys?.cnt ?? 0,
      events: events?.results || [],
    }, 200, { "cache-control": "no-store" });
  } catch (error) {
    return json({ ok: false, error: String(error?.message || error).slice(0, 200) }, 503, { "cache-control": "no-store" });
  }
}
