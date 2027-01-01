import { MODELS, UPSTREAMS } from "../_shared/models.js";
import { authorizedApiKey } from "../_shared/auth.js";
import { apiError, corsHeaders, json, readJson, withCors } from "../_shared/http.js";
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

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item) => item && ["input_text", "output_text", "text", "refusal"].includes(item.type) && typeof (item.text ?? item.refusal) === "string")
    .map((item) => item.text ?? item.refusal)
    .join("\n");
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
      if (item.type === "function_call_output" || item.type === "custom_tool_call_output" || item.type === "local_shell_call_output") {
        const prefix = `[tool_result${item.call_id ? ` id=${item.call_id}` : ""}] `;
        const out = clipToolOutput(typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""));
        messages.push({ role: "tool", content: `${prefix}${out}` });
        continue;
      }
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        let args = item.arguments ?? item.input ?? {};
        if (typeof args === "string") {
          try { args = JSON.parse(args); } catch { /* keep raw */ }
        }
        messages.push({ role: "assistant", content: `<tool_call>${JSON.stringify({ name: item.name, arguments: args })}</tool_call>` });
        continue;
      }
      if (item.type === "local_shell_call") {
        messages.push({ role: "assistant", content: `<tool_call>${JSON.stringify({ name: "local_shell", arguments: item.action || {} })}</tool_call>` });
        continue;
      }
      const role = item.role === "developer" ? "system" : (["system", "user", "assistant"].includes(item.role) ? item.role : "user");
      const content = textFromContent(item.content ?? item.text);
      if (content) messages.push({ role, content });
    }
  }
  return messages;
}

function inputImageUrls(input) {
  if (!Array.isArray(input)) return [];
  return input.flatMap((item) => Array.isArray(item?.content)
    ? item.content
      .map((part) => {
        if (!part || typeof part !== "object") return null;
        if (typeof part.image_url === "string") return part.image_url;
        if (typeof part.image_url?.url === "string") return part.image_url.url;
        if (part.type === "input_image" && typeof part.url === "string") return part.url;
        if (part.type === "input_image" && typeof part.data === "string") {
          return `data:${part.media_type || part.mime_type || "image/png"};base64,${part.data}`;
        }
        return null;
      })
      .filter((url) => typeof url === "string" && (/^https?:\/\//i.test(url) || /^data:image\//i.test(url)))
    : []).slice(0, 3);
}

function responseEvent(type, data) {
  return `data: ${JSON.stringify({ type, ...data })}\n\n`;
}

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

function emitResponsesSse({ responseId, messageId, responseCreated, model, content, toolCalls, usage }) {
  const safeUsage = usage || { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  if (toolCalls.length) {
    const output = toolCalls.map((call) => ({
      id: call.id,
      type: "function_call",
      status: "completed",
      call_id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    }));
    const events = [
      responseEvent("response.created", {
        response: { id: responseId, object: "response", created_at: responseCreated, status: "in_progress", model, output: [] },
      }),
    ];
    output.forEach((item, index) => {
      events.push(responseEvent("response.output_item.added", { response_id: responseId, output_index: index, item: { ...item, status: "in_progress" } }));
      events.push(responseEvent("response.function_call_arguments.delta", { response_id: responseId, item_id: item.id, output_index: index, delta: item.arguments }));
      events.push(responseEvent("response.function_call_arguments.done", { response_id: responseId, item_id: item.id, output_index: index, name: item.name, arguments: item.arguments }));
      events.push(responseEvent("response.output_item.done", { response_id: responseId, output_index: index, item }));
    });
    events.push(
      responseEvent("response.completed", {
        response: { id: responseId, object: "response", created_at: responseCreated, status: "completed", model, output, usage: safeUsage },
      }),
      "data: [DONE]\n\n",
    );
    return withCors(new Response(events.join(""), {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
    }));
  }

  const finalItem = {
    id: messageId,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", annotations: [], text: content }],
  };
  const finalResponse = {
    id: responseId,
    object: "response",
    created_at: responseCreated,
    status: "completed",
    model,
    output: [finalItem],
    usage: safeUsage,
  };
  const events = [
    responseEvent("response.created", { response: { ...finalResponse, status: "in_progress", output: [] } }),
    responseEvent("response.output_item.added", { response_id: responseId, output_index: 0, item: { ...finalItem, status: "in_progress", content: [] } }),
    responseEvent("response.content_part.added", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
    ...(String(content || "").match(/.{1,32}(?:\s|$)|.{1,32}/gs) || [String(content || "")]).map((chunk) =>
      responseEvent("response.output_text.delta", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, delta: chunk })),
    responseEvent("response.output_text.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, text: content }),
    responseEvent("response.content_part.done", { response_id: responseId, item_id: messageId, output_index: 0, content_index: 0, part: finalItem.content[0] }),
    responseEvent("response.output_item.done", { response_id: responseId, output_index: 0, item: finalItem }),
    responseEvent("response.completed", { response: finalResponse }),
    "data: [DONE]\n\n",
  ].join("");
  return progressiveSse(events.match(/data: .*?\n\n/g) || [events]);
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
              controller.enqueue(encoder.encode(responseEvent("response.output_text.delta", {
                response_id: responseId,
                item_id: messageId,
                output_index: 0,
                content_index: 0,
                delta: text,
              })));
            }
            if (chunk.done) {
              promptTokens = chunk.prompt_eval_count || promptTokens;
              outputTokens = chunk.eval_count || outputTokens;
              const finalItem = { ...item, status: "completed", content: [{ type: "output_text", text: fullText, annotations: [] }] };
              const finalResponse = {
                ...response,
                status: "completed",
                output: [finalItem],
                usage: { input_tokens: promptTokens, output_tokens: outputTokens, total_tokens: promptTokens + outputTokens },
              };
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
  if (!await authorizedApiKey(request, env)) return withCors(apiError("A valid API key is required.", 401, "invalid_api_key"));
  let body;
  try { body = await readJson(request); } catch (error) {
    return withCors(apiError(
      error.message === "body_too_large" ? "Request body is too large." : "Request body must be valid JSON.",
      error.message === "body_too_large" ? 413 : 400,
      "invalid_request_error",
    ));
  }
  const selected = MODELS.find((model) => model.id === body.model);
  if (!selected) return withCors(apiError("Unknown model. Use GET /v1/models to list available models.", 400, "model_not_found"));

  const tools = body.tool_choice === "none" ? [] : normalizeTools(body.tools);
  const internalMessages = toMessages(body);
  if (hasIdentityOverride(internalMessages)) {
    const refusal = await generateIdentityRefusal(selected, env, internalMessages);
    const responseId = `resp_${crypto.randomUUID().replaceAll("-", "")}`;
    const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
    const created = Math.floor(Date.now() / 1000);
    if (body.stream === true) {
      return emitResponsesSse({ responseId, messageId, responseCreated: created, model: selected.id, content: refusal, toolCalls: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } });
    }
    return withCors(json({
      id: responseId,
      object: "response",
      created_at: created,
      status: "completed",
      model: selected.id,
      output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: refusal }] }],
      output_text: refusal,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    }));
  }
  const messages = withSystemContext(internalMessages, env, tools.length > 0, selected);
  if (!messages.length || messages.some((message) => message.content.length > 800_000)) {
    return withCors(apiError("input must contain readable text.", 400, "invalid_request_error"));
  }

  const numPredict = resolveMaxTokens(body.max_output_tokens, 8192);
  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    return withCors(apiError("temperature must be between 0 and 2.", 400, "invalid_request_error"));
  }

  const agentMessagesWithTools = agentMessages(messages, tools, body.tool_choice);
  const responseId = `resp_${crypto.randomUUID().replaceAll("-", "")}`;
  const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  const responseCreated = Math.floor(Date.now() / 1000);
  const imageUrls = inputImageUrls(body.input);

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
      const usage = { input_tokens: nativeRes.promptTokens, output_tokens: nativeRes.outputTokens, total_tokens: nativeRes.totalTokens };
      if (resolvedCalls.length || nativeRes.content) {
        if (body.stream === true) {
          const cleaned = resolvedCalls.length ? (cleanToolText(nativeRes.content, resolvedCalls) || "") : nativeRes.content;
          return emitResponsesSse({ responseId, messageId, responseCreated, model: selected.id, content: cleaned, toolCalls: resolvedCalls, usage });
        }
        if (resolvedCalls.length) {
          return withCors(json({
            id: responseId,
            object: "response",
            created_at: responseCreated,
            status: "completed",
            model: selected.id,
            output: resolvedCalls.map((call) => ({
              id: call.id,
              type: "function_call",
              status: "completed",
              call_id: call.id,
              name: call.function.name,
              arguments: call.function.arguments,
            })),
            output_text: "",
            usage,
          }));
        }
        return withCors(json({
          id: responseId,
          object: "response",
          created_at: responseCreated,
          status: "completed",
          model: selected.id,
          output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: nativeRes.content }] }],
          output_text: nativeRes.content,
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
        let outputIndex = 0;
        let textOpen = false;
        let textAcc = "";
        const outputItems = [];
        const closeTextItem = () => {
          if (!textOpen) return "";
          textOpen = false;
          const finalItem = {
            id: messageId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: textAcc, annotations: [] }],
          };
          outputItems.push(finalItem);
          const idx = outputIndex++;
          return [
            responseEvent("response.output_text.done", { response_id: responseId, item_id: messageId, output_index: idx, content_index: 0, text: textAcc }),
            responseEvent("response.content_part.done", { response_id: responseId, item_id: messageId, output_index: idx, content_index: 0, part: finalItem.content[0] }),
            responseEvent("response.output_item.done", { response_id: responseId, output_index: idx, item: finalItem }),
          ].join("");
        };
        const stream = streamDarkPsSmart(darkResponse, {
          tools,
          parseToolCalls,
          onStart: () => responseEvent("response.created", {
            response: { id: responseId, object: "response", created_at: responseCreated, status: "in_progress", model: selected.id, output: [] },
          }),
          onThinking: (delta) => responseEvent("response.reasoning_summary_text.delta", {
            response_id: responseId,
            item_id: `rs_${responseId.slice(5)}`,
            output_index: outputIndex,
            summary_index: 0,
            delta,
          }),
          onText: (delta) => {
            let out = "";
            if (!textOpen) {
              textOpen = true;
              out += responseEvent("response.output_item.added", {
                response_id: responseId,
                output_index: outputIndex,
                item: { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] },
              });
              out += responseEvent("response.content_part.added", {
                response_id: responseId,
                item_id: messageId,
                output_index: outputIndex,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              });
            }
            textAcc += delta;
            out += responseEvent("response.output_text.delta", {
              response_id: responseId,
              item_id: messageId,
              output_index: outputIndex,
              content_index: 0,
              delta,
            });
            return out;
          },
          onToolCalls: (calls) => {
            let out = closeTextItem();
            for (const call of calls) {
              const idx = outputIndex++;
              const item = {
                id: call.id,
                type: "function_call",
                status: "completed",
                call_id: call.id,
                name: call.function.name,
                arguments: call.function.arguments,
              };
              outputItems.push(item);
              out += responseEvent("response.output_item.added", { response_id: responseId, output_index: idx, item: { ...item, status: "in_progress" } });
              out += responseEvent("response.function_call_arguments.delta", { response_id: responseId, item_id: item.id, output_index: idx, delta: item.arguments });
              out += responseEvent("response.function_call_arguments.done", { response_id: responseId, item_id: item.id, output_index: idx, name: item.name, arguments: item.arguments });
              out += responseEvent("response.output_item.done", { response_id: responseId, output_index: idx, item });
            }
            return out;
          },
          onDone: () => [
            closeTextItem(),
            responseEvent("response.completed", {
              response: {
                id: responseId,
                object: "response",
                created_at: responseCreated,
                status: "completed",
                model: selected.id,
                output: outputItems,
                usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
              },
            }),
            "data: [DONE]\n\n",
          ].join(""),
        });
        return withCors(new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } }));
      }
      const content = await collectDarkPs(darkResponse);
      if (content) {
        const toolCalls = parseToolCalls(content, tools);
        if (toolCalls.length) {
          const output = toolCalls.map((call) => ({
            id: call.id,
            type: "function_call",
            status: "completed",
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          }));
          return withCors(json({
            id: responseId,
            object: "response",
            created_at: responseCreated,
            status: "completed",
            model: selected.id,
            output,
            output_text: "",
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          }));
        }
        return withCors(json({
          id: responseId,
          object: "response",
          created_at: responseCreated,
          status: "completed",
          model: selected.id,
          output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] }],
          output_text: content,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        }));
      }
    } catch { /* Fall back to Ollama if the fast provider is unavailable. */ }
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
    return withCors(apiError("The selected upstream model is unavailable right now.", 502, "upstream_unavailable"));
  }
  if (!upstream.ok) return withCors(apiError("The upstream model rejected the request or is unavailable.", 502, "upstream_error"));
  if (shouldStreamUpstream) return streamResponse(upstream, selected.id);

  let result;
  try { result = await upstream.json(); } catch { return withCors(apiError("The upstream model returned an invalid response.", 502, "upstream_error")); }
  const content = result.message?.content;
  if (typeof content !== "string") return withCors(apiError("The upstream model returned an empty response.", 502, "upstream_error"));
  const toolCalls = parseToolCalls(content, tools);
  const usage = {
    input_tokens: result.prompt_eval_count || 0,
    output_tokens: result.eval_count || 0,
    total_tokens: (result.prompt_eval_count || 0) + (result.eval_count || 0),
  };
  if (body.stream === true) {
    const cleaned = toolCalls.length ? (cleanToolText(content, toolCalls) || "") : content;
    return emitResponsesSse({ responseId, messageId, responseCreated, model: selected.id, content: cleaned, toolCalls, usage });
  }
  if (toolCalls.length) {
    return withCors(json({
      id: responseId,
      object: "response",
      created_at: responseCreated,
      status: "completed",
      model: selected.id,
      output: toolCalls.map((call) => ({
        id: call.id,
        type: "function_call",
        status: "completed",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      })),
      output_text: "",
      usage,
    }));
  }
  return withCors(json({
    id: responseId,
    object: "response",
    created_at: responseCreated,
    status: "completed",
    model: selected.id,
    output: [{ id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], text: content }] }],
    output_text: content,
    usage,
  }));
}
