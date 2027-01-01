import { DEFAULT_SYSTEM_CONTEXT, MODELS, UPSTREAMS } from "../../_shared/models.js";
import { apiError, corsHeaders, json, readJson, withCors } from "../../_shared/http.js";
import { sha256 } from "../../_shared/auth.js";
import { collectDarkPs, requestDarkPs, streamDarkPs } from "../../_shared/darkps.js";
import { agentMessages, cleanToolText, normalizeTools, parseToolCalls } from "../../_shared/agent.js";
import { requestDarkPsWs } from "../../_shared/darkps-ws.js";

async function authorized(request, env) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (!match || !env.DB) return false;
  const row = await env.DB.prepare("SELECT id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(await sha256(match[1])).first();
  if (row) await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(new Date().toISOString(), row.id).run();
  return Boolean(row);
}

function validMessages(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.length <= 50 && messages.every((item) => {
    if (!item || !["system", "user", "assistant", "tool"].includes(item.role)) return false;
    if (item.content === null && item.role === "assistant" && Array.isArray(item.tool_calls)) return item.tool_calls.length <= 8;
    if (typeof item.content === "string") return item.content.length <= 40_000;
    if (!Array.isArray(item.content) || item.content.length > 8) return false;
    return item.content.every((part) => part && typeof part === "object" && (typeof part.text === "string" || part.type === "image_url"));
  });
}

function withSystemContext(messages, env) {
  const context = typeof env.ARIX_SYSTEM_CONTEXT === "string" && env.ARIX_SYSTEM_CONTEXT.trim() ? env.ARIX_SYSTEM_CONTEXT.trim() : DEFAULT_SYSTEM_CONTEXT;
  return context ? [{ role: "system", content: context }, ...messages] : messages;
}

function thinkingLevel(body, selected) {
  if (!selected.supportsThinking) return undefined;
  const requested = body.reasoning_effort || body.reasoning?.effort;
  if (requested === "low" || requested === "medium" || requested === "high" || requested === "max") return requested;
  if (requested === "xhigh") return "max";
  return body.think === true ? "high" : undefined;
}

function openAIError(message, status, code) { return withCors(apiError(message, status, code)); }

function streamResponse(upstream, model) {
  const reader = upstream.body.pipeThrough(new TextDecoderStream()).getReader();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let buffer = "";
  let finished = false;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const newline = buffer.indexOf("\n");
          if (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const item = JSON.parse(line);
            if (item.message?.content) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: item.message.content }, finish_reason: null }] })}\n\n`));
            if (item.done) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
              finished = true;
              controller.close();
            }
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            if (buffer.trim()) {
              const item = JSON.parse(buffer);
              if (item.message?.content) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: item.message.content }, finish_reason: null }] })}\n\n`));
            }
            if (!finished) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          buffer += value;
        }
      } catch {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: "The upstream model stream ended unexpectedly." } })}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    },
    async cancel() { await reader.cancel(); },
  });
  return withCors(new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } }));
}

export async function onRequestOptions() { return new Response(null, { status: 204, headers: corsHeaders }); }

export async function onRequestPost({ request, env }) {
  if (!await authorized(request, env)) return openAIError("A valid API key is required.", 401, "invalid_api_key");
  let body;
  try { body = await readJson(request); } catch (error) {
    return openAIError(error.message === "body_too_large" ? "Request body is too large." : "Request body must be valid JSON.", error.message === "body_too_large" ? 413 : 400, "invalid_request_error");
  }
  if (!validMessages(body.messages)) return openAIError("messages must contain 1–50 supported messages with string content.", 400, "invalid_request_error");
  const selected = MODELS.find((model) => model.id === body.model);
  if (!selected) return openAIError("Unknown model. Use GET /v1/models to list available models.", 400, "model_not_found");
  if (body.stream !== undefined && typeof body.stream !== "boolean") return openAIError("stream must be a boolean.", 400, "invalid_request_error");

  const requestedTokens = Number(body.max_tokens ?? body.max_completion_tokens ?? 512);
  const numPredict = Number.isFinite(requestedTokens) ? Math.min(1024, Math.max(1, Math.floor(requestedTokens))) : 512;
  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) return openAIError("temperature must be between 0 and 2.", 400, "invalid_request_error");
  const upstreamUrl = `${UPSTREAMS[selected.host]}/api/chat`;
  const upstreamMessages = withSystemContext(body.messages, env);
  const tools = body.tool_choice === "none" ? [] : normalizeTools(body.tools);
  if (Array.isArray(body.tools) && body.tools.length && !tools.length) return openAIError("tools must contain valid function definitions.", 400, "invalid_request_error");
  const agentUpstreamMessages = agentMessages(upstreamMessages, tools, body.tool_choice);
  const think = thinkingLevel(body, selected);
  const chatId = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const imageUrls = body.messages.flatMap((message) => Array.isArray(message.content) ? message.content.map((part) => part?.image_url?.url || part?.image_url).filter((url) => typeof url === "string" && /^https?:\/\//i.test(url)).slice(0, 3) : []);
  if (!tools.length && selected.darkPsModel && body.stream !== true) {
    try {
      const content = await requestDarkPsWs(agentUpstreamMessages, selected.darkPsModel, imageUrls, env);
      if (content) return withCors(json({ id: chatId, object: "chat.completion", created, model: selected.id, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
    } catch { /* Use the HTTP DarkPs provider when the WebSocket provider is unavailable. */ }
  }
  if (env.DARKPS_ENABLED !== "false") {
    try {
      const darkResponse = await requestDarkPs(agentUpstreamMessages, env);
      if (body.stream === true && !tools.length) {
        const stream = streamDarkPs(
          darkResponse,
          (text) => `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
          () => `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
        return withCors(new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" } }));
      }
      const content = await collectDarkPs(darkResponse);
      if (content) {
        const toolCalls = parseToolCalls(content, tools);
        const message = toolCalls.length ? { role: "assistant", content: cleanToolText(content, toolCalls), tool_calls: toolCalls } : { role: "assistant", content };
        if (body.stream === true) {
          const delta = toolCalls.length ? { role: "assistant", tool_calls: toolCalls.map((call, index) => ({ index, id: call.id, type: "function", function: call.function })) } : { content };
          const chunk = { id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta, finish_reason: toolCalls.length ? "tool_calls" : "stop" }] };
          return withCors(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" } }));
        }
        return withCors(json({ id: chatId, object: "chat.completion", created, model: selected.id, choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
      }
    } catch { /* Fall back to Ollama if the fast provider is unavailable. */ }
  }
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: selected.source, messages: agentUpstreamMessages, stream: body.stream === true, ...(think ? { think } : {}), keep_alive: "15m", options: { num_predict: numPredict, temperature } }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return openAIError("The selected upstream model is unavailable right now.", 502, "upstream_unavailable");
  }
  if (!upstream.ok) return openAIError("The upstream model rejected the request or is unavailable.", 502, "upstream_error");
  if (body.stream === true) return streamResponse(upstream, selected.id);

  let result;
  try { result = await upstream.json(); } catch { return openAIError("The upstream model returned an invalid response.", 502, "upstream_error"); }
  const content = result.message?.content;
  if (typeof content !== "string") return openAIError("The upstream model returned an empty response.", 502, "upstream_error");
  const toolCalls = parseToolCalls(content, tools);
  const message = toolCalls.length ? { role: "assistant", content: cleanToolText(content, toolCalls), tool_calls: toolCalls } : { role: "assistant", content };
  return withCors(json({
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: selected.id,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: result.prompt_eval_count || 0, completion_tokens: result.eval_count || 0, total_tokens: (result.prompt_eval_count || 0) + (result.eval_count || 0) },
  }));
}
