const DEFAULT_DARKPS_URL = "https://api.dark.ps/llm/vl";

function addImageUrl(url, fileUrls) {
  if (typeof url === "string" && /^https?:\/\//i.test(url) && url.length <= 2048 && fileUrls.length < 4) fileUrls.push(url);
}

function contentParts(content, fileUrls) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (!part || typeof part !== "object") return "";
    if (typeof part.text === "string") return part.text;
    if (part.type === "image_url") addImageUrl(part.image_url?.url, fileUrls);
    if (part.type === "input_image") addImageUrl(part.image_url?.url || part.image_url, fileUrls);
    return "";
  }).filter(Boolean).join("\n");
}

export function darkPsPayload(messages, extraFileUrls = []) {
  const fileUrls = [];
  for (const url of extraFileUrls) addImageUrl(url, fileUrls);
  const splitAt = messages[0]?.role === "system" ? 1 : 0;
  const system = messages.slice(0, splitAt).map((message) => contentParts(message.content, fileUrls)).filter(Boolean).join("\n");
  const prompt = messages.slice(splitAt).map((message) => {
    const text = contentParts(message.content, fileUrls);
    return text ? `[${message.role || "user"}] ${text}` : "";
  }).filter(Boolean).join("\n\n");
  return { prompt, system, file_urls: fileUrls };
}

export async function requestDarkPs(messages, env, extraFileUrls = []) {
  const response = await fetch(env.DARKPS_URL || DEFAULT_DARKPS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(darkPsPayload(messages, extraFileUrls)),
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`darkps_status_${response.status}`);
  return response;
}

function normalizeEscapedNewlines(text) {
  if (typeof text !== "string" || !text.includes("\\n")) return text;
  if (text.includes("\n")) return text;
  return text.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

async function readSseText(response, onText) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let fullText = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        const event = JSON.parse(raw);
        if (typeof event.text === "string") { fullText += event.text; if (onText) await onText(event.text); }
      } catch { /* Ignore malformed keep-alive events. */ }
    }
  }
  return normalizeEscapedNewlines(fullText);
}

export const collectDarkPs = (response) => readSseText(response);

export function streamDarkPs(response, formatText, formatDone, initial = "") {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const encoder = new TextEncoder();
  let buffer = "";
  let fullText = "";
  const body = new ReadableStream({
    start(controller) { if (initial) controller.enqueue(encoder.encode(initial)); },
    async pull(controller) {
      try {
        while (true) {
          const newline = buffer.indexOf("\n");
          if (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line || !line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === "[DONE]") continue;
            let event;
            try { event = JSON.parse(raw); } catch { continue; }
            if (typeof event.text === "string" && event.text) { fullText += event.text; controller.enqueue(encoder.encode(formatText(event.text))); }
            if (event.done) { controller.enqueue(encoder.encode(formatDone(fullText))); controller.close(); }
            return;
          }
          const { value, done } = await reader.read();
          if (done) { controller.enqueue(encoder.encode(formatDone(fullText))); controller.close(); return; }
          buffer += value;
        }
      } catch { controller.error(new Error("DarkPs stream failed")); }
    },
    async cancel() { await reader.cancel(); },
  });
  return body;
}

const TOOL_OPEN = "<tool_call>";
const TOOL_CLOSE = "</tool_call>";
const TOOL_OPEN_RE = /<\s*tool_call\s*>/i;
const TOOL_CLOSE_RE = /<\s*\/\s*tool_call\s*>/i;
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

function partialTagLength(text, tag) {
  const lower = text.toLowerCase();
  for (let len = Math.min(tag.length - 1, lower.length); len >= 1; len--) {
    if (tag.startsWith(lower.slice(-len))) return len;
  }
  return 0;
}

const BARE_TOOL_START = /^\s*\{\s*"?(?:name|function|tool_calls|cmd|command|path|query)"?\s*:/i;

function looksLikeBareToolLine(text) {
  return BARE_TOOL_START.test(text);
}

/**
 * Streams DarkPs SSE chunks in real time while holding back only <tool_call>...</tool_call>
 * blocks (or bare single-line JSON tool calls) and routing <think>...</think> blocks to onThinking.
 */
export function streamDarkPsSmart(response, { tools = [], parseToolCalls, onStart, onText, onThinking, onToolCalls, onDone }) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const encoder = new TextEncoder();
  let sseBuffer = "";
  let pending = "";
  let inToolTag = false;
  let inThinkTag = false;
  let inBareJsonLine = false;
  let emittedAnything = false;
  let sawRealNewline = false;

  const enqueue = (controller, str) => {
    if (str) controller.enqueue(encoder.encode(str));
  };

  const formatProse = (text) => {
    if (text.includes("\n")) sawRealNewline = true;
    return sawRealNewline ? text : text.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
  };

  const flushText = (controller, text) => {
    if (!text) return;
    emittedAnything = true;
    enqueue(controller, onText(formatProse(text)));
  };

  const flushThinking = (controller, text) => {
    if (!text) return;
    if (typeof onThinking === "function") {
      emittedAnything = true;
      enqueue(controller, onThinking(formatProse(text)));
    }
  };

  const handleChunkText = (controller, chunk) => {
    pending += chunk;

    while (pending.length) {
      if (inThinkTag) {
        const closeIdx = pending.toLowerCase().indexOf(THINK_CLOSE);
        if (closeIdx < 0) {
          const holdLen = partialTagLength(pending, THINK_CLOSE);
          const safeLen = pending.length - holdLen;
          if (safeLen > 0) {
            flushThinking(controller, pending.slice(0, safeLen));
            pending = pending.slice(safeLen);
          }
          return;
        }
        if (closeIdx > 0) flushThinking(controller, pending.slice(0, closeIdx));
        pending = pending.slice(closeIdx + THINK_CLOSE.length);
        inThinkTag = false;
        continue;
      }

      if (inToolTag) {
        const closeMatch = TOOL_CLOSE_RE.exec(pending);
        if (!closeMatch) return;
        const closeEnd = closeMatch.index + closeMatch[0].length;
        const block = pending.slice(0, closeEnd);
        pending = pending.slice(closeEnd);
        inToolTag = false;
        const calls = parseToolCalls(block, tools);
        if (calls.length) {
          emittedAnything = true;
          enqueue(controller, onToolCalls(calls));
        } else {
          flushText(controller, block);
        }
        continue;
      }

      if (inBareJsonLine) {
        const nlIdx = pending.indexOf("\n");
        if (nlIdx < 0 && pending.length < 4000) return;
        const line = nlIdx >= 0 ? pending.slice(0, nlIdx) : pending;
        pending = nlIdx >= 0 ? pending.slice(nlIdx + 1) : "";
        inBareJsonLine = false;
        const calls = parseToolCalls(line, tools);
        if (calls.length) {
          emittedAnything = true;
          enqueue(controller, onToolCalls(calls));
        } else {
          flushText(controller, nlIdx >= 0 ? `${line}\n` : line);
        }
        continue;
      }

      const lower = pending.toLowerCase();
      const toolMatch = tools.length ? TOOL_OPEN_RE.exec(pending) : null;
      const toolIdx = toolMatch ? toolMatch.index : -1;
      const thinkIdx = lower.indexOf(THINK_OPEN);
      let bareIdx = -1;
      if (tools.length) {
        if (looksLikeBareToolLine(pending)) {
          bareIdx = 0;
        } else {
          const braceAfterNl = pending.search(/\n\s*\{/);
          if (braceAfterNl >= 0 && looksLikeBareToolLine(pending.slice(braceAfterNl + 1))) {
            bareIdx = braceAfterNl + 1;
          }
        }
      }

      let nextIdx = -1;
      let nextKind = "";
      if (toolIdx >= 0) {
        nextIdx = toolIdx;
        nextKind = "tool";
      }
      if (thinkIdx >= 0 && (nextIdx < 0 || thinkIdx < nextIdx)) {
        nextIdx = thinkIdx;
        nextKind = "think";
      }
      if (bareIdx >= 0 && (nextIdx < 0 || bareIdx < nextIdx)) {
        nextIdx = bareIdx;
        nextKind = "bare";
      }

      if (nextIdx >= 0) {
        if (nextIdx > 0) flushText(controller, pending.slice(0, nextIdx));
        if (nextKind === "think") {
          pending = pending.slice(nextIdx + THINK_OPEN.length);
          inThinkTag = true;
        } else if (nextKind === "tool") {
          pending = pending.slice(nextIdx);
          inToolTag = true;
        } else {
          pending = pending.slice(nextIdx);
          inBareJsonLine = true;
        }
        continue;
      }

      // If trailing text looks like the start of a bare JSON line (e.g. `{"na`), wait for more bytes
      let holdBare = 0;
      if (tools.length) {
        const lastNl = pending.lastIndexOf("\n");
        const tail = lastNl >= 0 ? pending.slice(lastNl + 1) : pending;
        if (/^\s*\{[^}\n]{0,24}$/.test(tail)) holdBare = tail.length;
      }
      const holdTool = tools.length ? partialTagLength(pending, TOOL_OPEN) : 0;
      const holdThink = partialTagLength(pending, THINK_OPEN);
      const holdEscape = (!sawRealNewline && pending.endsWith("\\")) ? 1 : 0;
      const holdLen = Math.max(holdTool, holdThink, holdEscape, holdBare);
      const safeLen = pending.length - holdLen;
      if (safeLen > 0) {
        flushText(controller, pending.slice(0, safeLen));
        pending = pending.slice(safeLen);
      }
      return;
    }
  };

  const finalize = (controller) => {
    if (pending) {
      if (inThinkTag) {
        flushThinking(controller, pending);
      } else if (tools.length && (inToolTag || inBareJsonLine || looksLikeBareToolLine(pending))) {
        const calls = parseToolCalls(pending, tools);
        if (calls.length) {
          emittedAnything = true;
          enqueue(controller, onToolCalls(calls));
        } else {
          flushText(controller, pending);
        }
      } else {
        flushText(controller, pending);
      }
      pending = "";
    }
    enqueue(controller, onDone());
    controller.close();
  };

  return new ReadableStream({
    start(controller) {
      if (onStart) enqueue(controller, onStart());
    },
    async pull(controller) {
      try {
        while (true) {
          const newline = sseBuffer.indexOf("\n");
          if (newline >= 0) {
            const line = sseBuffer.slice(0, newline).trim();
            sseBuffer = sseBuffer.slice(newline + 1);
            if (!line || !line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === "[DONE]") continue;
            let event;
            try { event = JSON.parse(raw); } catch { continue; }
            if (typeof event.text === "string" && event.text) handleChunkText(controller, event.text);
            if (event.done) {
              finalize(controller);
              return;
            }
            continue;
          }
          const { value, done } = await reader.read();
          if (done) {
            finalize(controller);
            return;
          }
          sseBuffer += value;
        }
      } catch {
        controller.error(new Error("DarkPs stream failed"));
      }
    },
    async cancel() { await reader.cancel(); },
  });
}
