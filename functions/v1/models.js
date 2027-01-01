import { MODELS } from "../_shared/models.js";
import { apiError, corsHeaders, json, withCors } from "../_shared/http.js";
import { sha256 } from "../_shared/auth.js";

async function authorized(request, env) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (!match || !env.DB) return false;
  return Boolean(await env.DB.prepare("SELECT id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(await sha256(match[1])).first());
}

export async function onRequestOptions() { return new Response(null, { status: 204, headers: corsHeaders }); }

export async function onRequestGet({ request, env }) {
  if (!await authorized(request, env)) return withCors(apiError("A valid API key is required.", 401, "invalid_api_key"));
  const created = Math.floor(Date.now() / 1000);
  return withCors(json({ object: "list", data: MODELS.map(({ id, label }) => ({ id, object: "model", created, owned_by: "arix", display_name: label })) }));
}
