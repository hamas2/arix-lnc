/* DarkPs agent WebSocket adapter. The wire format mirrors the supplied client. */
const WS_URL = "https://bus-ie.aibotplatform.com/ws/assistant/agent/call";
const APP_ID = "jwouyypn";
const CLIENT_VERSION = "5.4.2.067";
const SKILL_VERSION = "14.4.0";

const MODEL_MAP = {
  deepseek: "deepseek_r1",
  "deepseek-r1": "deepseek_r1",
  "deepseek-v3": "deepseek/deepseek-v3",
  gemini: "google/gemini-2.5-flash-lite",
  "gemini-2.5-flash-lite": "google/gemini-2.5-flash-lite",
  grok: "x-ai/grok-4-fast",
  "grok-4-fast": "x-ai/grok-4-fast",
  gpt: "openai/gpt-5-nano",
  "gpt-5-nano": "openai/gpt-5-nano",
};

function resolveWsModel(model) {
  const key = String(model || "").toLowerCase();
  return MODEL_MAP[key] || model;
}

const varint = (value) => { let n = Number(value) >>> 0; const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return new Uint8Array(out); };
const join = (...parts) => { const size = parts.reduce((n, p) => n + p.length, 0); const out = new Uint8Array(size); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const key = (field, wire) => varint((field << 3) | wire);
const intField = (field, value) => join(key(field, 0), varint(value));
const bytesField = (field, value) => join(key(field, 2), varint(value.length), value);
const textField = (field, value) => bytesField(field, new TextEncoder().encode(String(value)));

function valueWire(value) {
  if (value === null || value === undefined) return intField(1, 0);
  if (typeof value === "boolean") return intField(4, value ? 1 : 0);
  if (typeof value === "number") { const b = new ArrayBuffer(8); new DataView(b).setFloat64(0, value, true); return join(key(2, 1), new Uint8Array(b)); }
  if (typeof value === "string") return textField(3, value);
  if (Array.isArray(value)) return bytesField(6, join(...value.map((item) => bytesField(1, valueWire(item)))));
  if (typeof value === "object") return bytesField(5, join(...Object.entries(value).map(([k, v]) => bytesField(1, join(textField(1, k), bytesField(2, valueWire(v)))))));
  return intField(1, 0);
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function meta(text, model, language, imageUrls) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const fileParts = imageUrls.slice(0, 3).map((image) => ({
    kind: "PART_KIND_FILE",
    file: {
      fileBytes: {
        bytes: bytesToBase64(image.bytes),
        mimeType: image.mime,
        name: image.name,
      },
    },
  }));
  const dmMeta = { appSkillVersion: SKILL_VERSION, dialogueID: id, assistantName: "sex", localTime: now, requestFrom: "VA_INPUT", modelName: model, agentCode: "", scenes: [] };
  const header = join(textField(1, "Dialog"), textField(2, "DMMultimodal"), textField(3, id), textField(98, id), textField(99, crypto.randomUUID()));
  return {
    id,
    wire: bytesField(1, join(bytesField(1, header), bytesField(3, valueWire({
      dm: {
        dmMeta,
        clientEventType: "CLIENT_EVENT_TYPE_MULTIMODAL",
        multimodalEvent: {
          parts: [{ kind: "PART_KIND_TEXT", text: { text, language } }, ...fileParts],
          multimodalStatus: "MULTIMODAL_STATUS_FULL",
        },
      },
    })))),
  };
}

function readVarint(bytes, at) { let value = 0; let shift = 0; while (at < bytes.length) { const b = bytes[at++]; value += (b & 127) * 2 ** shift; if (!(b & 128)) return [value, at]; shift += 7; } return [value, at]; }
function fields(bytes) { const result = []; let at = 0; while (at < bytes.length) { const [tag, next] = readVarint(bytes, at); at = next; const field = tag >>> 3; const wire = tag & 7; let value; if (wire === 0) [value, at] = readVarint(bytes, at); else if (wire === 1) { value = bytes.slice(at, at + 8); at += 8; } else if (wire === 2) { let size; [size, at] = readVarint(bytes, at); value = bytes.slice(at, at + size); at += size; } else if (wire === 5) { value = bytes.slice(at, at + 4); at += 4; } else break; result.push({ field, wire, value }); } return result; }
function first(bytes, field, wire) { return fields(bytes).find((item) => item.field === field && (wire === undefined || item.wire === wire))?.value; }
function decode(bytes) { const text = first(bytes, 3, 2); if (text) return new TextDecoder().decode(text); const bool = first(bytes, 4, 0); if (bool !== undefined) return Boolean(bool); const number = first(bytes, 2, 1); if (number) return new DataView(number.buffer, number.byteOffset, 8).getFloat64(0, true); const obj = first(bytes, 5, 2); if (obj) { const out = {}; for (const entry of fields(obj).filter((x) => x.field === 1 && x.wire === 2)) { const k = first(entry.value, 1, 2); const v = first(entry.value, 2, 2); if (k && v) out[new TextDecoder().decode(k)] = decode(v); } return out; } const list = first(bytes, 6, 2); if (list) return fields(list).filter((x) => x.field === 1 && x.wire === 2).map((x) => decode(x.value)); return null; }
function extractText(bytes) { const directive = first(bytes, 1, 2); if (!directive) return ""; const payload = first(directive, 4, 2); if (!payload) return ""; const root = decode(payload); const parts = root?.dm?.multimodalEvent?.parts || []; return parts.map((part) => part?.text?.text || "").join(""); }
function containsMarker(bytes, marker) { outer: for (let i = 0; i <= bytes.length - marker.length; i++) { for (let j = 0; j < marker.length; j++) if (bytes[i + j] !== marker[j]) continue outer; return true; } return false; }

function decodeDataUrl(url, index) {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]+)$/i.exec(url);
  if (!match) return null;
  const mime = match[1] || "image/png";
  const isBase64 = Boolean(match[2]);
  try {
    let bytes;
    if (isBase64) {
      const bin = atob(match[3].replace(/\s+/g, ""));
      if (bin.length > 5_000_000) return null;
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(match[3]));
    }
    const ext = (mime.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "") || "png";
    return { bytes, mime, name: `image-${index}.${ext}` };
  } catch {
    return null;
  }
}

async function loadImage(url, index) {
  if (typeof url !== "string") return null;
  if (/^data:image\//i.test(url)) return decodeDataUrl(url, index);
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const image = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!image.ok) return null;
    const contentLength = Number(image.headers.get("content-length") || 0);
    if (contentLength > 5_000_000) return null;
    const bytes = new Uint8Array(await image.arrayBuffer());
    if (bytes.length > 5_000_000) return null;
    return {
      bytes,
      mime: image.headers.get("content-type")?.split(";")[0] || "application/octet-stream",
      name: `image-${index}`,
    };
  } catch {
    return null;
  }
}

async function connectDarkPsWs(messages, model, imageUrls = [], env = {}) {
  if (env.DARKPS_WS_ENABLED === "false") throw new Error("darkps_ws_disabled");
  const resolvedModel = resolveWsModel(model);
  const splitAt = messages[0]?.role === "system" ? 1 : 0;
  const system = messages.slice(0, splitAt).map((m) => typeof m.content === "string" ? m.content : "").filter(Boolean).join("\n");
  const text = messages.slice(splitAt).map((m) => {
    const content = typeof m.content === "string" ? m.content : "";
    return content ? `[${m.role || "user"}] ${content}` : "";
  }).filter(Boolean).join("\n\n");
  const prompt = system ? `${system}\n\n${text}` : text;
  const images = [];
  for (const url of imageUrls.slice(0, 3)) {
    const loaded = await loadImage(url, images.length + 1);
    if (loaded) images.push(loaded);
  }
  const packed = meta(prompt, resolvedModel, "Learn the language from his message", images);
  const requestId = crypto.randomUUID();
  const response = await fetch(env.DARKPS_WS_URL || WS_URL, {
    headers: {
      Upgrade: "websocket",
      "T-Request-ID": requestId,
      "T-name-Name": "sex",
      "T-App-ID": APP_ID,
      "T-Client-ID": crypto.randomUUID(),
      "T-Client-Region": "No information is currently available.",
      "T-Client-Language": "Learn the language from his message",
      "T-Client-Version": CLIENT_VERSION,
      "O-ENV-NAME": "Ps Agent",
      "T-Time-Zone": "No information is currently available.",
      "T-OS-Language": "Learn the language from his message",
      "Content-Type": "application/grpc+proto",
      "T-Product-Brand": "DarkPs",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const ws = response.webSocket;
  if (!ws) throw new Error("darkps_ws_handshake_failed");
  ws.accept();
  ws.send(packed.wire);
  return ws;
}

export async function requestDarkPsWs(messages, model, imageUrls = [], env = {}) {
  const ws = await connectDarkPsWs(messages, model, imageUrls, env);
  const marker = new TextEncoder().encode("DMDialogueStatus");
  return await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => { try { ws.close(); } catch {} if (output) resolve(output); else reject(new Error("darkps_ws_timeout")); }, 24_000);
    ws.addEventListener("message", (event) => {
      try {
        if (!(event.data instanceof ArrayBuffer)) return;
        const bytes = new Uint8Array(event.data);
        const textPart = extractText(bytes);
        if (textPart) output += textPart;
        if (containsMarker(bytes, marker) && output) {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve(output);
        }
      } catch {}
    });
    ws.addEventListener("close", () => { clearTimeout(timer); if (output) resolve(output); else reject(new Error("darkps_ws_closed")); });
    ws.addEventListener("error", () => { clearTimeout(timer); if (output) resolve(output); else reject(new Error("darkps_ws_error")); });
  });
}

function toBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/**
 * Opens the DarkPs WebSocket for the given model and waits for the FIRST text chunk
 * before resolving as a standard SSE Response. If the WS closes, errors, or times out
 * before producing text, this rejects so callers cleanly fall back to HTTP DarkPs/Ollama.
 */
export async function requestDarkPsWsStream(messages, model, imageUrls = [], env = {}) {
  const ws = await connectDarkPsWs(messages, model, imageUrls, env);
  const encoder = new TextEncoder();
  const marker = new TextEncoder().encode("DMDialogueStatus");

  return await new Promise((resolve, reject) => {
    let started = false;
    let closed = false;
    let controllerRef = null;

    const closeAll = () => {
      if (closed) return;
      closed = true;
      clearTimeout(firstTimer);
      clearTimeout(totalTimer);
      try { ws.close(); } catch {}
      if (controllerRef) {
        try {
          controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
          controllerRef.close();
        } catch {}
      }
    };

    const failBeforeStart = (reason) => {
      if (started || closed) return;
      closed = true;
      clearTimeout(firstTimer);
      clearTimeout(totalTimer);
      try { ws.close(); } catch {}
      reject(new Error(reason));
    };

    const firstTimer = setTimeout(() => failBeforeStart("darkps_ws_first_token_timeout"), 4_500);
    const totalTimer = setTimeout(closeAll, 60_000);

    const startStream = (firstText) => {
      started = true;
      clearTimeout(firstTimer);
      const body = new ReadableStream({
        start(controller) {
          controllerRef = controller;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: firstText })}\n\n`));
          if (closed) {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
              controller.close();
            } catch {}
          }
        },
        cancel() {
          closeAll();
        },
      });
      resolve(new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    };

    ws.addEventListener("message", (event) => {
      try {
        if (closed) return;
        const bytes = toBytes(event.data);
        if (!bytes) return;
        const textPart = extractText(bytes);
        if (textPart) {
          if (!started) startStream(textPart);
          else if (controllerRef) controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify({ text: textPart })}\n\n`));
        }
        if (containsMarker(bytes, marker) && started) closeAll();
      } catch {}
    });
    ws.addEventListener("close", () => {
      if (!started) failBeforeStart("darkps_ws_closed");
      else closeAll();
    });
    ws.addEventListener("error", () => {
      if (!started) failBeforeStart("darkps_ws_error");
      else closeAll();
    });
  });
}
