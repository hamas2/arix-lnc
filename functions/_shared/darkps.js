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
  const system = messages.filter((message) => message.role === "system").map((message) => contentParts(message.content, fileUrls)).filter(Boolean).join("\n");
  const prompt = messages.filter((message) => message.role !== "system").map((message) => {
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
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`darkps_status_${response.status}`);
  return response;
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
  return fullText;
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
