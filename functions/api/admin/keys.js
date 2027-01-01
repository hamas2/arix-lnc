import { isAdmin, isSameOriginMutation, randomToken, sha256 } from "../../_shared/auth.js";
import { json, readJson, errorResponse } from "../../_shared/http.js";

export async function onRequestGet({ request, env }) {
  if (!await isAdmin(request, env)) return json({ error: "Not signed in." }, 401);
  if (!env.DB) return json({ error: "D1 is not connected." }, 503);
  const { results } = await env.DB.prepare(`SELECT id, name, prefix, created_at, last_used_at, revoked_at
    FROM api_keys ORDER BY created_at DESC LIMIT 100`).all();
  return json({ keys: results }, 200, { "cache-control": "no-store" });
}

export async function onRequestPost({ request, env }) {
  if (!isSameOriginMutation(request)) return json({ error: "Origin check failed." }, 403);
  if (!await isAdmin(request, env)) return json({ error: "Not signed in." }, 401);
  if (!env.DB) return json({ error: "D1 is not connected." }, 503);
  let body;
  try { body = await readJson(request, 8_000); } catch (error) { return errorResponse(error); }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 60) return json({ error: "Name must be between 1 and 60 characters." }, 400);

  const key = `arix_live_${randomToken(32)}`;
  const id = crypto.randomUUID();
  const prefix = key.slice(0, 18);
  await env.DB.prepare("INSERT INTO api_keys (id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, name, prefix, await sha256(key), new Date().toISOString()).run();
  return json({ key: { id, name, prefix, key, created_at: new Date().toISOString() } }, 201, { "cache-control": "no-store" });
}
