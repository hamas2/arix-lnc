/* Anthropic Messages API (/v1/messages) compatibility for Claude Code, OpenCode, and Anthropic SDKs. */
import { MODELS, UPSTREAMS } from "../_shared/models.js";
import { authorizedApiKey } from "../_shared/auth.js";
import { corsHeaders, json, readJson, withCors } from "../_shared/http.js";
import { collectDarkPs, requestDarkPs, streamDarkPsSmart } from "../_shared/darkps.js";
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
} from "../_shared/agent.js";
import { requestDarkPsWsStream } from "../_shared/darkps-ws.js";
import { callOllamaNative } from "../_shared/ollama.js";
import { generateIdentityRefusal } from "../_shared/refusal.js";

function anthropicError(message, status, type = "invalid_request_error") {
  return withCors(json({ type: "error", error: { type, message } }, status));
}

function anthropicEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function textFromAnthropicSystem(system) {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system.filter((part) => part && typeof part.text === "string").map((part) => part.text).join("\n");
}

function toInternalMessages(body) {
  const messages = [];
  const systemText = textFromAnthropicSystem(body.system);
  if (systemText.trim()) messages.push({ role: "system", content: systemText.trim() });

  if (!Array.isArray(body.messages)) return messages;
  for (const item of body.messages) {
    if (!item || !["user", "assistant"].includes(item.role)) continue;
    if (typeof item.content === "string") {
      messages.push({ role: item.role, content: item.content });
      continue;
    }
    if (!Array.isArray(item.content)) continue;
    const textParts = [];
    for (const part of item.content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" && typeof part.text === "string") {
        textParts.push(part.text);
      } else if (part.type === "tool_use") {
        textParts.push(`<tool_call>${JSON.stringify({ name: part.name, arguments: part.input || {} })}</tool_call>`);
      } else if (part.type === "tool_result") {
        const rawResult = typeof part.content === "string"
          ? part.content
          : (Array.isArray(part.content) ? part.content.map((c) => c?.text || JSON.stringify(c)).join("\n") : JSON.stringify(part.content ?? ""));
        textParts.push(`[tool_result${part.tool_use_id ? ` id=${part.tool_use_id}` : ""}] ${clipToolOutput(rawResult)}`);
      }
    }
    const combined = textParts.join("\n").trim();
    if (combined) messages.push({ role: item.role, content: combined });
  }
  return messages;
}

function buildContentBlocks(text, toolCalls) {
  const blocks = [];
  const cleaned = toolCalls.length ? cleanToolText(text, toolCalls) : text;
  if (cleaned) blocks.push({ type: "text", text: cleaned });
  for (const call of toolCalls) {
    let input = {};
    try { input = JSON.parse(call.function.arguments); } catch { input = {}; }
    blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input });
  }
  if (!blocks.length) blocks.push({ type: "text", text: "" });
  return blocks;
}

function emitAnthropicSse({ messageId, model, content, toolCalls, usage }) {
  const safeUsage = usage || { input_tokens: 0, output_tokens: 0 };
  const blocks = buildContentBlocks(content, toolCalls);
  const stopReason = toolCalls.length ? "tool_use" : "end_turn";
  const events = [
    anthropicEvent("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: safeUsage.input_tokens, output_tokens: 0 },
      },
    }),
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(anthropicEvent("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }));
      if (block.text) {
        events.push(anthropicEvent("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }));
      }
      events.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index }));
    } else if (block.type === "tool_use") {
      events.push(anthropicEvent("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      }));
      events.push(anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      }));
      events.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index }));
    }
  });
  events.push(
    anthropicEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: safeUsage.output_tokens },
    }),
    anthropicEvent("message_stop", { type: "message_stop" }),
  );
  return withCors(new Response(events.join(""), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  }));
}

function streamOllamaAnthropic(upstream, model, messageId) {
  const reader = upstream.body.pipeThrough(new TextDecoderStream()).getReader();
  const encoder = new TextEncoder();
  let buffer = "";
  let finished = false;
  const start = [
    anthropicEvent("message_start", {
      type: "message_start",
      message: { id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    }),
    anthropicEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  ].join("");

  const body = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(start)); },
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
              controller.enqueue(encoder.encode(anthropicEvent("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: item.message.content },
              })));
            }
            if (item.done) {
              controller.enqueue(encoder.encode([
                anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
                anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: item.eval_count || 0 } }),
                anthropicEvent("message_stop", { type: "message_stop" }),
              ].join("")));
              finished = true;
              controller.close();
            }
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            if (!finished) {
              controller.enqueue(encoder.encode([
                anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
                anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
                anthropicEvent("message_stop", { type: "message_stop" }),
              ].join("")));
            }
            controller.close();
            return;
          }
          buffer += value;
        }
      } catch {
        controller.enqueue(encoder.encode(anthropicEvent("error", { type: "error", error: { type: "api_error", message: "Upstream stream failed." } })));
        controller.close();
      }
    },
    async cancel() { await reader.cancel(); },
  });
  return withCors(new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
  }));
}

export async function onRequestOptions() { return new Response(null, { status: 204, headers: corsHeaders }); }

function anthropicImageUrls(messages) {
  if (!Array.isArray(messages)) return [];
  const urls = [];
  for (const item of messages) {
    if (!Array.isArray(item?.content)) continue;
    for (const part of item.content) {
      if (part?.type !== "image" || !part.source) continue;
      if (part.source.type === "url" && typeof part.source.url === "string" && /^https?:\/\//i.test(part.source.url)) {
        urls.push(part.source.url);
      } else if (part.source.type === "base64" && typeof part.source.data === "string") {
        urls.push(`data:${part.source.media_type || "image/png"};base64,${part.source.data}`);
      }
      if (urls.length >= 3) return urls;
    }
  }
  return urls;
}

  export async function onRequestPost({ request, env }) {
  if (!await authorizedApiKey(request, env)) return anthropicError("A valid API key is required.", 401, "authentication_error");
  let body;
  try { body = await readJson(request); } catch (error) {
    return anthropicError(error.message === "body_too_large" ? "Request body is too large." : "Request body must be valid JSON.", error.message === "body_too_large" ? 413 : 400);
  }
  const selected = MODELS.find((model) => model.id === body.model);
  if (!selected) return anthropicError("Unknown model. Use GET /v1/models to list available models.", 400, "not_found_error");

  const tools = body.tool_choice?.type === "none" ? [] : normalizeTools(body.tools);
  const internalMessages = toInternalMessages(body);
  if (hasIdentityOverride(internalMessages)) {
    const refusal = await generateIdentityRefusal(selected, env, internalMessages);
    const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
    if (body.stream === true) {
      return emitAnthropicSse({ messageId, model: selected.id, content: refusal, toolCalls: [], usage: { input_tokens: 0, output_tokens: 0 } });
    }
    return withCors(json({
      id: messageId,
      type: "message",
      role: "assistant",
      model: selected.id,
      content: [{ type: "text", text: refusal }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    }));
  }
  const messages = withSystemContext(internalMessages, env, tools.length > 0, selected);
  if (!messages.length || messages.some((message) => message.content.length > 800_000)) {
    return anthropicError("messages must contain readable text.", 400);
  }

  const numPredict = resolveMaxTokens(body.max_tokens, 8192);
  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) return anthropicError("temperature must be between 0 and 2.", 400);

  const agentMessagesWithTools = agentMessages(messages, tools, body.tool_choice);
  const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  const imageUrls = anthropicImageUrls(body.messages);

  const think = thinkingLevel(body, selected);
  const ollamaUrl = `${UPSTREAMS[selected.host]}/api/chat`;
  if (tools.length && selected.nativeTools && env.OLLAMA_TOOLS_FIRST === "true") {
    try {
      const nativeRes = await callOllamaNative({
        upstreamUrl: ollamaUrl,
        model: selected.source,
        messages,
        tools,
        think,
        numPredict,
        temperature,
        keepAlive: -1,
        timeoutMs: 15_000,
      });
      const resolvedCalls = nativeRes.toolCalls.length ? nativeRes.toolCalls : parseToolCalls(nativeRes.content, tools);
      const usage = { input_tokens: nativeRes.promptTokens, output_tokens: nativeRes.outputTokens };
      if (resolvedCalls.length || nativeRes.content) {
        if (body.stream === true) {
          return emitAnthropicSse({ messageId, model: selected.id, content: nativeRes.content, toolCalls: resolvedCalls, usage });
        }
        return withCors(json({
          id: messageId,
          type: "message",
          role: "assistant",
          model: selected.id,
          content: buildContentBlocks(nativeRes.content, resolvedCalls),
          stop_reason: resolvedCalls.length ? "tool_use" : "end_turn",
          stop_sequence: null,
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
          darkResponse = await requestDarkPsWsStream(agentMessagesWithTools, selected.darkPsModel, imageUrls, env);
        } catch { /* Fall back to HTTP DarkPs */ }
      }
      if (!darkResponse) darkResponse = await requestDarkPs(agentMessagesWithTools, env, imageUrls);
      if (body.stream === true) {
        let blockIndex = 0;
        let textOpen = false;
        let thinkOpen = false;
        let hasTools = false;
        const closeTextBlock = () => {
          if (!textOpen) return "";
          textOpen = false;
          return anthropicEvent("content_block_stop", { type: "content_block_stop", index: blockIndex++ });
        };
        const closeThinkBlock = () => {
          if (!thinkOpen) return "";
          thinkOpen = false;
          return anthropicEvent("content_block_stop", { type: "content_block_stop", index: blockIndex++ });
        };
        const stream = streamDarkPsSmart(darkResponse, {
          tools,
          parseToolCalls,
          onStart: () => anthropicEvent("message_start", {
            type: "message_start",
            message: { id: messageId, type: "message", role: "assistant", model: selected.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
          }),
          onThinking: (thinking) => {
            let out = closeTextBlock();
            if (!thinkOpen) {
              thinkOpen = true;
              out += anthropicEvent("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "thinking", thinking: "" } });
            }
            out += anthropicEvent("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking } });
            return out;
          },
          onText: (text) => {
            let out = closeThinkBlock();
            if (!textOpen) {
              textOpen = true;
              out += anthropicEvent("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } });
            }
            out += anthropicEvent("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text } });
            return out;
          },
          onToolCalls: (calls) => {
            hasTools = true;
            let out = closeThinkBlock() + closeTextBlock();
            for (const call of calls) {
              const idx = blockIndex++;
              out += anthropicEvent("content_block_start", {
                type: "content_block_start",
                index: idx,
                content_block: { type: "tool_use", id: call.id, name: call.function.name, input: {} },
              });
              out += anthropicEvent("content_block_delta", {
                type: "content_block_delta",
                index: idx,
                delta: { type: "input_json_delta", partial_json: call.function.arguments },
              });
              out += anthropicEvent("content_block_stop", { type: "content_block_stop", index: idx });
            }
            return out;
          },
          onDone: () => [
            closeThinkBlock(),
            closeTextBlock(),
            anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: hasTools ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
            anthropicEvent("message_stop", { type: "message_stop" }),
          ].join(""),
        });
        return withCors(new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } }));
      }
      const content = await collectDarkPs(darkResponse);
      if (content) {
        const toolCalls = parseToolCalls(content, tools);
        return withCors(json({
          id: messageId,
          type: "message",
          role: "assistant",
          model: selected.id,
          content: buildContentBlocks(content, toolCalls),
          stop_reason: toolCalls.length ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }));
      }
    } catch { /* Fall back to Ollama */ }
  }

  let upstream;
  const shouldStreamUpstream = body.stream === true && tools.length === 0;
  try {
    upstream = await fetch(ollamaUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: selected.source,
        messages: tools.length ? messages : agentMessagesWithTools,
        stream: shouldStreamUpstream,
        ...(tools.length ? { tools } : {}),
        ...(think ? { think } : {}),
        keep_alive: -1,
        options: { num_predict: numPredict, temperature },
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    return anthropicError("The selected upstream model is unavailable right now.", 502, "api_error");
  }
  if (!upstream.ok) return anthropicError("The upstream model rejected the request or is unavailable.", 502, "api_error");
  if (shouldStreamUpstream) return streamOllamaAnthropic(upstream, selected.id, messageId);

  let result;
  try { result = await upstream.json(); } catch { return anthropicError("The upstream model returned an invalid response.", 502, "api_error"); }
  const content = result.message?.content;
  if (typeof content !== "string") return anthropicError("The upstream model returned an empty response.", 502, "api_error");
  const toolCalls = parseToolCalls(content, tools);
  const usage = { input_tokens: result.prompt_eval_count || 0, output_tokens: result.eval_count || 0 };
  if (body.stream === true) {
    return emitAnthropicSse({ messageId, model: selected.id, content, toolCalls, usage });
  }
  return withCors(json({
    id: messageId,
    type: "message",
    role: "assistant",
    model: selected.id,
    content: buildContentBlocks(content, toolCalls),
    stop_reason: toolCalls.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage,
  }));
}
