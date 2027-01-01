import { MODELS, UPSTREAMS } from "../../_shared/models.js";
import { apiError, corsHeaders, json, readJson, withCors } from "../../_shared/http.js";
import { authorizedApiKey } from "../../_shared/auth.js";
import { collectDarkPs, requestDarkPs, streamDarkPsSmart } from "../../_shared/darkps.js";
import {
  agentMessages,
  cleanToolText,
  clipToolOutput,
  hasIdentityOverride,
  normalizeTools,
  parseToolCalls,
  resolveMaxTokens,
  thinkingLevel,
  withSystemContext,
} from "../../_shared/agent.js";
import { requestDarkPsWsStream } from "../../_shared/darkps-ws.js";
import { callOllamaNative } from "../../_shared/ollama.js";
import { generateIdentityRefusal } from "../../_shared/refusal.js";

function validMessages(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.length <= 400 && messages.every((item) => {
    if (!item || !["system", "developer", "user", "assistant", "tool"].includes(item.role)) return false;
    if ((item.content === null || item.content === undefined) && item.role === "assistant" && Array.isArray(item.tool_calls)) {
      return item.tool_calls.length <= 64;
    }
    if (typeof item.content === "string") return item.content.length <= 800_000;
    if (!Array.isArray(item.content) || item.content.length > 64) return false;
    return item.content.every((part) => part && typeof part === "object" && (
      typeof part.text === "string" || ["image_url", "input_image", "text", "input_text", "output_text"].includes(part.type)
    ));
  });
}

function normalizeChatMessages(messages) {
  return messages.map((item) => {
    const role = item.role === "developer" ? "system" : item.role;
    if (role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length) {
      const baseText = typeof item.content === "string" ? item.content : "";
      const callsText = item.tool_calls.map((call) => {
        const name = call?.function?.name || call?.name || "";
        let args = call?.function?.arguments ?? call?.arguments ?? {};
        if (typeof args === "string") {
          try { args = JSON.parse(args); } catch { /* keep raw string */ }
        }
        return `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
      }).join("\n");
      return { role: "assistant", content: [baseText, callsText].filter(Boolean).join("\n") };
    }
    if (role === "tool") {
      const prefix = `[tool_result${item.tool_call_id ? ` id=${item.tool_call_id}` : ""}${item.name ? ` name=${item.name}` : ""}] `;
      const body = clipToolOutput(typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? ""));
      return { role: "tool", content: `${prefix}${body}` };
    }
    return { ...item, role };
  });
}

function openAIError(message, status, code) { return withCors(apiError(message, status, code)); }

function progressiveSse(events) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      let index = 0;
      const pump = () => {
        if (index >= events.length) { controller.close(); return; }
        controller.enqueue(encoder.encode(events[index++]));
        setTimeout(pump, 18);
      };
      pump();
    },
  });
  return withCors(new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } }));
}

function buildCompletionSse({ chatId, created, model, content, toolCalls, includeUsage, usage }) {
  const events = [];
  if (toolCalls.length) {
    events.push(`data: ${JSON.stringify({
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: toolCalls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: call.function,
          })),
        },
        finish_reason: null,
      }],
    })}\n\n`);
    events.push(`data: ${JSON.stringify({
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`);
  } else {
    const chunks = String(content || "").match(/.{1,32}(?:\s|$)|.{1,32}/gs) || [String(content || "")];
    chunks.forEach((chunk, index) => events.push(`data: ${JSON.stringify({
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { ...(index === 0 ? { role: "assistant" } : {}), content: chunk }, finish_reason: null }],
    })}\n\n`));
    events.push(`data: ${JSON.stringify({
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`);
  }
  if (includeUsage) {
    events.push(`data: ${JSON.stringify({
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })}\n\n`);
  }
  events.push("data: [DONE]\n\n");
  return progressiveSse(events);
}

function streamResponse(upstream, model, includeUsage = false) {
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
            if (item.message?.content) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: { content: item.message.content }, finish_reason: null }],
              })}\n\n`));
            }
            if (item.done) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              })}\n\n`));
              if (includeUsage) {
                const promptTokens = item.prompt_eval_count || 0;
                const completionTokens = item.eval_count || 0;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                  id,
                  object: "chat.completion.chunk",
                  created,
                  model,
                  choices: [],
                  usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: promptTokens + completionTokens,
                  },
                })}\n\n`));
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              finished = true;
              controller.close();
            }
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            if (buffer.trim()) {
              const item = JSON.parse(buffer);
              if (item.message?.content) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                  id,
                  object: "chat.completion.chunk",
                  created,
                  model,
                  choices: [{ index: 0, delta: { content: item.message.content }, finish_reason: null }],
                })}\n\n`));
              }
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
  return withCors(new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  }));
}

export async function onRequestOptions() { return new Response(null, { status: 204, headers: corsHeaders }); }

export async function onRequestPost({ request, env }) {
  if (!await authorizedApiKey(request, env)) return openAIError("A valid API key is required.", 401, "invalid_api_key");
  let body;
  try { body = await readJson(request); } catch (error) {
    return openAIError(
      error.message === "body_too_large" ? "Request body is too large." : "Request body must be valid JSON.",
      error.message === "body_too_large" ? 413 : 400,
      "invalid_request_error",
    );
  }
  if (!validMessages(body.messages)) return openAIError("messages must contain 1–400 supported messages.", 400, "invalid_request_error");
  const selected = MODELS.find((model) => model.id === body.model);
  if (!selected) return openAIError("Unknown model. Use GET /v1/models to list available models.", 400, "model_not_found");
  if (body.stream !== undefined && typeof body.stream !== "boolean") return openAIError("stream must be a boolean.", 400, "invalid_request_error");

  const numPredict = resolveMaxTokens(body.max_tokens ?? body.max_completion_tokens, 8192);
  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) return openAIError("temperature must be between 0 and 2.", 400, "invalid_request_error");

  const upstreamUrl = `${UPSTREAMS[selected.host]}/api/chat`;
  const tools = body.tool_choice === "none" ? [] : normalizeTools(body.tools);
  const normalizedMessages = normalizeChatMessages(body.messages);
  if (hasIdentityOverride(normalizedMessages)) {
    const refusal = await generateIdentityRefusal(selected, env, normalizedMessages);
    const chatId = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    if (body.stream === true) {
      return buildCompletionSse({ chatId, created, model: selected.id, content: refusal, toolCalls: [], includeUsage: body.stream_options?.include_usage === true, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
    }
    return withCors(json({
      id: chatId,
      object: "chat.completion",
      created,
      model: selected.id,
      choices: [{ index: 0, message: { role: "assistant", content: refusal }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
  }
  const upstreamMessages = withSystemContext(normalizedMessages, env, tools.length > 0, selected);
  const agentUpstreamMessages = agentMessages(upstreamMessages, tools, body.tool_choice);
  const think = thinkingLevel(body, selected);
  const includeUsage = body.stream_options?.include_usage === true;
  const chatId = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const imageUrls = body.messages.flatMap((message) => Array.isArray(message.content)
    ? message.content
      .map((part) => part?.image_url?.url || part?.image_url)
      .filter((url) => typeof url === "string" && (/^https?:\/\//i.test(url) || /^data:image\//i.test(url)))
    : []).slice(0, 3);

  if (tools.length && selected.nativeTools && env.OLLAMA_TOOLS_FIRST === "true") {
    try {
      const nativeRes = await callOllamaNative({
        upstreamUrl,
        model: selected.source,
        messages: upstreamMessages,
        tools,
        think,
        numPredict,
        temperature,
        keepAlive: -1,
        timeoutMs: 15_000,
      });
      const resolvedCalls = nativeRes.toolCalls.length ? nativeRes.toolCalls : parseToolCalls(nativeRes.content, tools);
      const cleaned = resolvedCalls.length ? cleanToolText(nativeRes.content, resolvedCalls) : nativeRes.content;
      const usage = { prompt_tokens: nativeRes.promptTokens, completion_tokens: nativeRes.outputTokens, total_tokens: nativeRes.totalTokens };
      if (resolvedCalls.length || nativeRes.content) {
        if (body.stream === true) {
          return buildCompletionSse({ chatId, created, model: selected.id, content: cleaned || "", toolCalls: resolvedCalls, includeUsage, usage });
        }
        const message = resolvedCalls.length ? { role: "assistant", content: cleaned, tool_calls: resolvedCalls } : { role: "assistant", content: nativeRes.content };
        return withCors(json({
          id: chatId,
          object: "chat.completion",
          created,
          model: selected.id,
          choices: [{ index: 0, message, finish_reason: resolvedCalls.length ? "tool_calls" : "stop" }],
          usage,
        }));
      }
    } catch { /* Fall back to DarkPs if Ollama is unavailable or busy */ }
  }

  if (env.DARKPS_ENABLED !== "false") {
    try {
      let darkResponse;
      if (selected.darkPsModel && env.DARKPS_WS_ENABLED !== "false") {
        try {
          darkResponse = await requestDarkPsWsStream(agentUpstreamMessages, selected.darkPsModel, imageUrls, env);
        } catch { /* Fall back to HTTP DarkPs */ }
      }
      if (!darkResponse) darkResponse = await requestDarkPs(agentUpstreamMessages, env, imageUrls);
      if (body.stream === true) {
        let sentRole = false;
        let toolIndex = 0;
        let hasTools = false;
        const stream = streamDarkPsSmart(darkResponse, {
          tools,
          parseToolCalls,
          onThinking: (text) => {
            const delta = sentRole ? { reasoning_content: text } : { role: "assistant", reasoning_content: text };
            sentRole = true;
            return `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
          },
          onText: (text) => {
            const delta = sentRole ? { content: text } : { role: "assistant", content: text };
            sentRole = true;
            return `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
          },
          onToolCalls: (calls) => {
            hasTools = true;
            const mapped = calls.map((call) => ({ index: toolIndex++, id: call.id, type: "function", function: call.function }));
            const delta = sentRole ? { tool_calls: mapped } : { role: "assistant", tool_calls: mapped };
            sentRole = true;
            return `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
          },
          onDone: () => {
            const chunks = [
              `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [{ index: 0, delta: {}, finish_reason: hasTools ? "tool_calls" : "stop" }] })}\n\n`,
            ];
            if (includeUsage) {
              chunks.push(`data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created, model: selected.id, choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
            }
            chunks.push("data: [DONE]\n\n");
            return chunks.join("");
          },
        });
        return withCors(new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } }));
      }
      const content = await collectDarkPs(darkResponse);
      if (content) {
        const toolCalls = parseToolCalls(content, tools);
        const cleaned = toolCalls.length ? cleanToolText(content, toolCalls) : content;
        const message = toolCalls.length ? { role: "assistant", content: cleaned, tool_calls: toolCalls } : { role: "assistant", content };
        return withCors(json({
          id: chatId,
          object: "chat.completion",
          created,
          model: selected.id,
          choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }));
      }
    } catch { /* Fall back to Ollama if the fast provider is unavailable. */ }
  }

  let upstream;
  const shouldStreamUpstream = body.stream === true && tools.length === 0;
  try {
    upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: selected.source,
        messages: tools.length ? upstreamMessages : agentUpstreamMessages,
        stream: shouldStreamUpstream,
        ...(tools.length ? { tools } : {}),
        ...(think ? { think } : {}),
        keep_alive: -1,
        options: { num_predict: numPredict, temperature },
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    return openAIError("The selected upstream model is unavailable right now.", 502, "upstream_unavailable");
  }
  if (!upstream.ok) return openAIError("The upstream model rejected the request or is unavailable.", 502, "upstream_error");
  if (shouldStreamUpstream) return streamResponse(upstream, selected.id, includeUsage);

  let result;
  try { result = await upstream.json(); } catch { return openAIError("The upstream model returned an invalid response.", 502, "upstream_error"); }
  const content = result.message?.content;
  if (typeof content !== "string") return openAIError("The upstream model returned an empty response.", 502, "upstream_error");
  const toolCalls = parseToolCalls(content, tools);
  const cleaned = toolCalls.length ? cleanToolText(content, toolCalls) : content;
  const usage = {
    prompt_tokens: result.prompt_eval_count || 0,
    completion_tokens: result.eval_count || 0,
    total_tokens: (result.prompt_eval_count || 0) + (result.eval_count || 0),
  };
  if (body.stream === true) {
    return buildCompletionSse({ chatId, created, model: selected.id, content: cleaned || "", toolCalls, includeUsage, usage });
  }
  const message = toolCalls.length ? { role: "assistant", content: cleaned, tool_calls: toolCalls } : { role: "assistant", content };
  return withCors(json({
    id: chatId,
    object: "chat.completion",
    created,
    model: selected.id,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
    usage,
  }));
}
