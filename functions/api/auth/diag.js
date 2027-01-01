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
    const users = await env.DB.prepare("SELECT COUNT(*) AS cnt, MAX(created_at) AS latest FROM users").first();
    const keys = await env.DB.prepare("SELECT COUNT(*) AS cnt, MAX(created_at) AS latest FROM api_keys").first();
    const keyRows = await env.DB.prepare("SELECT name, prefix, created_at, revoked_at FROM api_keys ORDER BY created_at ASC LIMIT 10").all();
    const userRows = await env.DB.prepare("SELECT name, created_at FROM users ORDER BY created_at ASC LIMIT 10").all();
    return json({
      ok: true,
      users: users?.cnt ?? 0,
      latest_user_at: users?.latest ?? null,
      api_keys: keys?.cnt ?? 0,
      latest_key_at: keys?.latest ?? null,
      user_rows: userRows?.results || [],
      key_rows: keyRows?.results || [],
      events: events?.results || [],
    }, 200, { "cache-control": "no-store" });
  } catch (error) {
    return json({ ok: false, error: String(error?.message || error).slice(0, 200) }, 503, { "cache-control": "no-store" });
  }
}
