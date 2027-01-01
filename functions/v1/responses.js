import { DEFAULT_SYSTEM_CONTEXT, MODELS, UPSTREAMS } from "../_shared/models.js";
import { sha256 } from "../_shared/auth.js";
import { apiError, corsHeaders, json, readJson, withCors } from "../_shared/http.js";
import { collectDarkPs, requestDarkPs, streamDarkPs } from "../_shared/darkps.js";
import { agentMessages, cleanToolText, normalizeTools, parseToolCalls } from "../_shared/agent.js";
import { requestDarkPsWs } from "../_shared/darkps-ws.js";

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
      if (item.type === "function_call_output") {
        messages.push({ role: "tool", content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "") });
        continue;
      }
      if (item.type === "function_call") {
        messages.push({ role: "assistant", content: `<tool_call>${JSON.stringify({ name: item.name, arguments: item.arguments || {} })}</tool_call>` });
        continue;
      }
      const role = ["system", "user", "assistant"].includes(item.role) ? item.role : "user";
      const content = textFromContent(item.content ?? item.text);
      if (content) messages.push({ role, content });
    }
  }
  return messages;
}

function thinkingLevel(body, selected) {
  if (!selected.supportsThinking) return undefined;
  const requested = body.reasoning_effort || body.reasoning?.effort;
  if (requested === "low" || requested === "medium" || requested === "high" || requested === "max") return requested;
  if (requested === "xhigh") return "max";
  return body.think === true ? "high" : undefined;
}

function withSystemContext(messages, env) {
  const context = typeof env.ARIX_SYSTEM_CONTEXT === "string" && env.ARIX_SYSTEM_CONTEXT.trim() ? env.ARIX_SYSTEM_CONTEXT.trim() : DEFAULT_SYSTEM_CONTEXT;
  return context ? [{ role: "system", content: context }, ...messages] : messages;
}

function inputImageUrls(input) {
  if (!Array.isArray(input)) return [];
  return input.flatMap((item) => Array.isArray(item?.content) ? item.content.map((part) => part?.image_url?.url || part?.image_url).filter(Boolean) : []);
}

function responseEvent(type, data) {
  return `data: ${JSON.stringify({ type, ...data })}\n\n`;
}

function streamResponse(upstream, model) {
  const reader = upstream.body.pipeThrough(new TextDecoderStream()).getReader();
  const encoder = new TextEncoder();
  const responseId = `resp_${crypto.randomUUID().replaceAll("-", "")}`;
  const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  const created = Math.floor(Date.now() / 1000);
  let buffer = "";
  let fullText = "";
  let promptTokens = 0;
  let outputTokens = 0;
  let started = false;
  const response = { id: responseId, object: "response", created_at: created, status: "in_progress", model, output: [] };
  const item = { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] };
  const startEvents = [
    responseEvent("response.created", { response }),
    responseEvent("response.output_item.added", { response_id: responseId, output_index: 0, item }),
    responseEvent("response.content_part.added", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
  ].join("");
  const body = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(startEvents)); },
    async pull(controller) {
      try {
        while (true) {
          const newline = buffer.indexOf("\n");
          if (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const chunk = JSON.parse(line);
            const text = chunk.message?.content;
            if (typeof text === "string" && text) {
              started = true;
              fullText += text;
              promptTokens = chunk.prompt_eval_count || promptTokens;
              outputTokens = chunk.eval_count || outputTokens;
              controller.enqueue(encoder.encode(responseEvent("response.output_text.delta", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, delta: text } )));
            }
            if (chunk.done) {
              promptTokens = chunk.prompt_eval_count || promptTokens;
              outputTokens = chunk.eval_count || outputTokens;
              const finalItem = { ...item, status: "completed", content: [{ type: "output_text", text: fullText, annotations: [] }] };
              const finalResponse = { ...response, status: "completed", output: [finalItem], usage: { input_tokens: promptTokens, output_tokens: outputTokens, total_tokens: promptTokens + outputTokens } };
              const events = [
                responseEvent("response.output_text.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, text: fullText }),
                responseEvent("response.content_part.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: fullText, annotations: [] } }),
                responseEvent("response.output_item.done", { response_id: responseId, output_index: 0, item: finalItem }),
                responseEvent("response.completed", { response: finalResponse }),
                "data: [DONE]\n\n",
              ].join("");
              controller.enqueue(encoder.encode(events));
              controller.close();
            }
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            if (!started && fullText === "") controller.enqueue(encoder.encode(responseEvent("error", { error: { message: "The upstream model returned no text." } })));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          buffer += value;
        }
      } catch {
        controller.enqueue(encoder.encode(responseEvent("error", { error: { message: "The upstream model stream ended unexpectedly." } })));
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
  if (!await authorized(request, env)) return withCors(apiError("A valid API key is required.", 401, "invalid_api_key"));
  let body;
  try { body = await readJson(request); } catch (error) {
    return withCors(apiError(error.message === "body_too_large" ? "Request body is too large." : "Request body must be valid JSON.", error.message === "body_too_large" ? 413 : 400, "invalid_request_error"));
  }
  const selected = MODELS.find((model) => model.id === body.model);
  if (!selected) return withCors(apiError("Unknown model. Use GET /v1/models to list available models.", 400, "model_not_found"));
  const messages = withSystemContext(toMessages(body), env);
  if (!messages.length || messages.some((message) => message.content.length > 40_000)) {
    return withCors(apiError("input must contain readable text.", 400, "invalid_request_error"));
  }
  const requestedTokens = Number(body.max_output_tokens ?? 512);
  const numPredict = Number.isFinite(requestedTokens) ? Math.min(1024, Math.max(1, Math.floor(requestedTokens))) : 512;
  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) return withCors(apiError("temperature must be between 0 and 2.", 400, "invalid_request_error"));
  const responseTools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.type === "function" && !tool.function ? { type: "function", function: tool } : tool) : body.tools;
  const tools = body.tool_choice === "none" ? [] : normalizeTools(responseTools);
  if (Array.isArray(body.tools) && body.tools.length && !tools.length) return withCors(apiError("tools must contain valid function definitions.", 400, "invalid_request_error"));
  const agentMessagesWithTools = agentMessages(messages, tools, body.tool_choice);

  const responseId = `resp_${crypto.randomUUID().replaceAll("-", "")}`;
  const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  const responseCreated = Math.floor(Date.now() / 1000);
  if (!tools.length && selected.darkPsModel && body.stream !== true) {
    try {
      const content = await requestDarkPsWs(agentMessagesWithTools, selected.darkPsModel, inputImageUrls(body.input), env);
      if (content) return withCors(json({ id: responseId, object: "response", created_at: responseCreated, status: "completed", model: selected.id, output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] }], output_text: content, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }));
    } catch { /* Use the HTTP DarkPs provider when the WebSocket provider is unavailable. */ }
  }
  if (env.DARKPS_ENABLED !== "false") {
    try {
      const darkResponse = await requestDarkPs(agentMessagesWithTools, env, inputImageUrls(body.input));
      if (body.stream === true && !tools.length) {
        const initial = [
          responseEvent("response.created", { response: { id: responseId, object: "response", created_at: responseCreated, status: "in_progress", model: selected.id, output: [] } }),
          responseEvent("response.output_item.added", { response_id: responseId, output_index: 0, item: { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] } }),
          responseEvent("response.content_part.added", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
        ].join("");
        const stream = streamDarkPs(
          darkResponse,
          (text) => responseEvent("response.output_text.delta", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, delta: text }),
          (text) => [
            responseEvent("response.output_text.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, text }),
            responseEvent("response.content_part.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } }),
            responseEvent("response.output_item.done", { response_id: responseId, output_index: 0, item: { id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] } }),
            responseEvent("response.completed", { response: { id: responseId, object: "response", created_at: responseCreated, status: "completed", model: selected.id, output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }] } }),
            "data: [DONE]\n\n",
          ].join(""),
          initial,
        );
        return withCors(new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" } }));
      }
      const content = await collectDarkPs(darkResponse);
      if (content) {
        const toolCalls = parseToolCalls(content, tools);
        if (toolCalls.length) {
          const output = toolCalls.map((call) => ({ id: call.id, type: "function_call", status: "completed", call_id: call.id, name: call.function.name, arguments: call.function.arguments }));
          if (body.stream === true) {
            const events = [responseEvent("response.created", { response: { id: responseId, object: "response", created_at: responseCreated, status: "in_progress", model: selected.id, output: [] } })];
            output.forEach((item, index) => {
              events.push(responseEvent("response.output_item.added", { response_id: responseId, output_index: index, item: { ...item, status: "in_progress" } }));
              events.push(responseEvent("response.function_call_arguments.delta", { response_id: responseId, item_id: item.id, output_index: index, delta: item.arguments }));
              events.push(responseEvent("response.function_call_arguments.done", { response_id: responseId, item_id: item.id, output_index: index, name: item.name, arguments: item.arguments }));
              events.push(responseEvent("response.output_item.done", { response_id: responseId, output_index: index, item }));
            });
            events.push(responseEvent("response.completed", { response: { id: responseId, object: "response", created_at: responseCreated, status: "completed", model: selected.id, output } }), "data: [DONE]\n\n");
            return withCors(new Response(events.join(""), { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" } }));
          }
          return withCors(json({ id: responseId, object: "response", created_at: responseCreated, status: "completed", model: selected.id, output, output_text: "", usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }));
        }
        if (body.stream === true) {
          const finalItem = { id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] };
          const finalResponse = { id: responseId, object: "response", created_at: responseCreated, status: "completed", model: selected.id, output: [finalItem] };
          const events = [
            responseEvent("response.created", { response: { ...finalResponse, status: "in_progress", output: [] } }),
            responseEvent("response.output_item.added", { response_id: responseId, output_index: 0, item: { ...finalItem, status: "in_progress", content: [] } }),
            responseEvent("response.content_part.added", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
            responseEvent("response.output_text.delta", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, delta: content }),
            responseEvent("response.output_text.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, text: content }),
            responseEvent("response.content_part.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: finalItem.content[0] }),
            responseEvent("response.output_item.done", { response_id: responseId, output_index: 0, item: finalItem }),
            responseEvent("response.completed", { response: finalResponse }),
            "data: [DONE]\n\n",
          ].join("");
          return withCors(new Response(events, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" } }));
        }
        return withCors(json({ id: responseId, object: "response", created_at: responseCreated, status: "completed", model: selected.id, output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] }], output_text: content, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }));
      }
    } catch { /* Fall back to Ollama if the fast provider is unavailable. */ }
  }

  let upstream;
  const think = thinkingLevel(body, selected);
  try {
    upstream = await fetch(`${UPSTREAMS[selected.host]}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: selected.source, messages: agentMessagesWithTools, stream: body.stream === true, ...(think ? { think } : {}), keep_alive: "15m", options: { num_predict: numPredict, temperature } }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return withCors(apiError("The selected upstream model is unavailable right now.", 502, "upstream_unavailable"));
  }
  if (!upstream.ok) return withCors(apiError("The upstream model rejected the request or is unavailable.", 502, "upstream_error"));
  if (body.stream === true) return streamResponse(upstream, selected.id);
  let result;
  try { result = await upstream.json(); } catch { return withCors(apiError("The upstream model returned an invalid response.", 502, "upstream_error")); }
  const content = result.message?.content;
  if (typeof content !== "string") return withCors(apiError("The upstream model returned an empty response.", 502, "upstream_error"));
  const toolCalls = parseToolCalls(content, tools);
  if (toolCalls.length) {
    return withCors(json({ id: `resp_${crypto.randomUUID().replaceAll("-", "")}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model: selected.id, output: toolCalls.map((call) => ({ id: call.id, type: "function_call", status: "completed", call_id: call.id, name: call.function.name, arguments: call.function.arguments })), output_text: "", usage: { input_tokens: result.prompt_eval_count || 0, output_tokens: result.eval_count || 0, total_tokens: (result.prompt_eval_count || 0) + (result.eval_count || 0) } }));
  }
  const ollamaCreated = Math.floor(Date.now() / 1000);
  return withCors(json({
    id: `resp_${crypto.randomUUID().replaceAll("-", "")}`,
    object: "response",
    created_at: ollamaCreated,
    status: "completed",
    model: selected.id,
    output: [{ id: `msg_${crypto.randomUUID().replaceAll("-", "")}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] }],
    output_text: content,
    usage: { input_tokens: result.prompt_eval_count || 0, output_tokens: result.eval_count || 0, total_tokens: (result.prompt_eval_count || 0) + (result.eval_count || 0) },
  }));
}
