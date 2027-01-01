import { MODELS, UPSTREAMS } from "../_shared/models.js";
import { sha256 } from "../_shared/auth.js";
import { apiError, corsHeaders, json, readJson, withCors } from "../_shared/http.js";

async function authorized(request, env) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (!match || !env.DB) return false;
  const row = await env.DB.prepare("SELECT id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(await sha256(match[1])).first();
  if (row) await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(new Date().toISOString(), row.id).run();
  return Boolean(row);
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((item) => item && ["input_text", "text"].includes(item.type) && typeof item.text === "string")
    .map((item) => item.text).join("\n");
}

function toMessages(body) {
  const messages = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions.trim() });
  }
  if (typeof body.input === "string") {
    messages.push({ role: "user", content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue;
      const role = ["system", "user", "assistant"].includes(item.role) ? item.role : "user";
      const content = textFromContent(item.content ?? item.text);
      if (content) messages.push({ role, content });
    }
  }
  return messages;
}

export async function onRequestOptions() { return new Response(null, { status: 204, headers: corsHeaders }); }

export async function onRequestPost({ request, env }) {
  if (!await authorized(request, env)) return withCors(apiError("A valid API key is required.", 401, "invalid_api_key"));
  let body;
  try { body = await readJson(request); } catch (error) {
    return withCors(apiError(error.message === "body_too_large" ? "Request body is too large." : "Request body must be valid JSON.", error.message === "body_too_large" ? 413 : 400, "invalid_request_error"));
  }
  const selected = MODELS.find((model) => model.id === body.model);
  if (!selected) return withCors(apiError("Unknown model. Use GET /v1/models to list available models.", 400, "model_not_found"));
  if (body.stream === true) return withCors(apiError("Streaming is currently available through /v1/chat/completions.", 400, "stream_not_supported"));
  const messages = toMessages(body);
  if (!messages.length || messages.some((message) => message.content.length > 40_000)) {
    return withCors(apiError("input must contain readable text.", 400, "invalid_request_error"));
  }
  const requestedTokens = Number(body.max_output_tokens ?? 512);
  const numPredict = Number.isFinite(requestedTokens) ? Math.min(1024, Math.max(1, Math.floor(requestedTokens))) : 512;
  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) return withCors(apiError("temperature must be between 0 and 2.", 400, "invalid_request_error"));

  let upstream;
  try {
    upstream = await fetch(`${UPSTREAMS[selected.host]}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: selected.source, messages, stream: false, options: { num_predict: numPredict, temperature } }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    return withCors(apiError("The selected upstream model is unavailable right now.", 502, "upstream_unavailable"));
  }
  if (!upstream.ok) return withCors(apiError("The upstream model rejected the request or is unavailable.", 502, "upstream_error"));
  let result;
  try { result = await upstream.json(); } catch { return withCors(apiError("The upstream model returned an invalid response.", 502, "upstream_error")); }
  const content = result.message?.content;
  if (typeof content !== "string") return withCors(apiError("The upstream model returned an empty response.", 502, "upstream_error"));
  const created = Math.floor(Date.now() / 1000);
  return withCors(json({
    id: `resp_${crypto.randomUUID().replaceAll("-", "")}`,
    object: "response",
    created_at: created,
    status: "completed",
    model: selected.id,
    output: [{ id: `msg_${crypto.randomUUID().replaceAll("-", "")}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] }],
    output_text: content,
    usage: { input_tokens: result.prompt_eval_count || 0, output_tokens: result.eval_count || 0, total_tokens: (result.prompt_eval_count || 0) + (result.eval_count || 0) },
  }));
}
