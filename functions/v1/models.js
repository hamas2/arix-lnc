import { MODELS } from "../_shared/models.js";
import { apiError, corsHeaders, json, withCors } from "../_shared/http.js";
import { authorizedApiKey } from "../_shared/auth.js";

export async function onRequestOptions() { return new Response(null, { status: 204, headers: corsHeaders }); }

export async function onRequestGet({ request, env }) {
  if (!await authorizedApiKey(request, env, false)) {
    return withCors(apiError("A valid API key is required.", 401, "invalid_api_key"));
  }
  const created = Math.floor(Date.now() / 1000);
  return withCors(json({
    object: "list",
    data: MODELS.map(({ id, label, supportsThinking, supportsVision, contextLength, maxOutputTokens }) => ({
      id,
      object: "model",
      created,
      owned_by: "arix",
      display_name: label,
      context_length: contextLength || 200000,
      max_output_tokens: maxOutputTokens || 65536,
      capabilities: {
        tools: true,
        streaming: true,
        thinking: Boolean(supportsThinking),
        vision: Boolean(supportsVision),
      },
    })),
  }));
}
