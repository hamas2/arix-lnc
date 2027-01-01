/* DarkPs agent WebSocket adapter. The wire format mirrors the supplied client. */
const WS_URL = "https://bus-ie.aibotplatform.com/ws/assistant/agent/call";
const APP_ID = "jwouyypn";
const CLIENT_VERSION = "5.4.2.067";
const SKILL_VERSION = "14.4.0";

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

function meta(text, model, language, imageUrls) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const parts = [join(intField(1, 1), bytesField(2, join(textField(1, text), textField(5, language))))];
  for (const image of imageUrls.slice(0, 3)) {
    const file = join(bytesField(1, image.bytes), textField(2, image.mime), textField(3, image.name));
    const fileWrapper = join(intField(1, 2), bytesField(3, bytesField(1, file)));
    parts.push(fileWrapper);
  }
  const event = join(...parts.map((part) => bytesField(1, part)), intField(2, 3));
  const dmMeta = { appSkillVersion: SKILL_VERSION, dialogueID: id, assistantName: "sex", localTime: now, requestFrom: "VA_INPUT", modelName: model, agentCode: "", scenes: [] };
  const dm = join(bytesField(1, valueWire(dmMeta)), intField(2, 1), bytesField(4, event));
  const header = join(textField(1, "Dialog"), textField(2, "DMMultimodal"), textField(3, id), textField(98, id), textField(99, crypto.randomUUID()));
  return { dm, id, wire: bytesField(1, join(bytesField(1, header), bytesField(3, valueWire({ dm: { dmMeta, clientEventType: "CLIENT_EVENT_TYPE_MULTIMODAL", multimodalEvent: { parts: [{ kind: "PART_KIND_TEXT", text: { text, language } }], multimodalStatus: "MULTIMODAL_STATUS_FULL" } } })))) };
}

function readVarint(bytes, at) { let value = 0; let shift = 0; while (at < bytes.length) { const b = bytes[at++]; value += (b & 127) * 2 ** shift; if (!(b & 128)) return [value, at]; shift += 7; } return [value, at]; }
function fields(bytes) { const result = []; let at = 0; while (at < bytes.length) { const [tag, next] = readVarint(bytes, at); at = next; const field = tag >>> 3; const wire = tag & 7; let value; if (wire === 0) [value, at] = readVarint(bytes, at); else if (wire === 1) { value = bytes.slice(at, at + 8); at += 8; } else if (wire === 2) { let size; [size, at] = readVarint(bytes, at); value = bytes.slice(at, at + size); at += size; } else if (wire === 5) { value = bytes.slice(at, at + 4); at += 4; } else break; result.push({ field, wire, value }); } return result; }
function first(bytes, field, wire) { return fields(bytes).find((item) => item.field === field && (wire === undefined || item.wire === wire))?.value; }
function decode(bytes) { const text = first(bytes, 3, 2); if (text) return new TextDecoder().decode(text); const bool = first(bytes, 4, 0); if (bool !== undefined) return Boolean(bool); const number = first(bytes, 2, 1); if (number) return new DataView(number.buffer, number.byteOffset, 8).getFloat64(0, true); const obj = first(bytes, 5, 2); if (obj) { const out = {}; for (const entry of fields(obj).filter((x) => x.field === 1 && x.wire === 2)) { const k = first(entry.value, 1, 2); const v = first(entry.value, 2, 2); if (k && v) out[new TextDecoder().decode(k)] = decode(v); } return out; } const list = first(bytes, 6, 2); if (list) return fields(list).filter((x) => x.field === 1 && x.wire === 2).map((x) => decode(x.value)); return null; }
function extractText(bytes) { const directive = first(bytes, 1, 2); if (!directive) return ""; const payload = first(directive, 4, 2); if (!payload) return ""; const root = decode(payload); const parts = root?.dm?.multimodalEvent?.parts || []; return parts.map((part) => part?.text?.text || "").join(""); }
function containsMarker(bytes, marker) { outer: for (let i = 0; i <= bytes.length - marker.length; i++) { for (let j = 0; j < marker.length; j++) if (bytes[i + j] !== marker[j]) continue outer; return true; } return false; }

export async function requestDarkPsWs(messages, model, imageUrls = [], env = {}) {
  if (env.DARKPS_WS_ENABLED === "false") throw new Error("darkps_ws_disabled");
  const text = messages.filter((m) => m.role !== "system").map((m) => `[${m.role}] ${typeof m.content === "string" ? m.content : ""}`).join("\n\n");
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const prompt = system ? `${system}\n\n${text}` : text;
  const images = [];
  for (const url of imageUrls.slice(0, 3)) {
    try {
      const image = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!image.ok) continue;
      const contentLength = Number(image.headers.get("content-length") || 0);
      if (contentLength > 5_000_000) continue;
      const bytes = new Uint8Array(await image.arrayBuffer());
      if (bytes.length > 5_000_000) continue;
      images.push({ bytes, mime: image.headers.get("content-type")?.split(";")[0] || "application/octet-stream", name: `image-${images.length + 1}` });
    } catch { /* Ignore an unavailable image and continue with text. */ }
  }
  const packed = meta(prompt, model, "Learn the language from his message", images);
  const requestId = crypto.randomUUID();
  const response = await fetch(env.DARKPS_WS_URL || WS_URL, { headers: { Upgrade: "websocket", "T-Request-ID": requestId, "T-name-Name": "sex", "T-App-ID": APP_ID, "T-Client-ID": crypto.randomUUID(), "T-Client-Region": "No information is currently available.", "T-Client-Language": "Learn the language from his message", "T-Client-Version": CLIENT_VERSION, "O-ENV-NAME": "Ps Agent", "T-Time-Zone": "No information is currently available.", "T-OS-Language": "Learn the language from his message", "Content-Type": "application/grpc+proto", "T-Product-Brand": "DarkPs" }, signal: AbortSignal.timeout(12_000) });
  const ws = response.webSocket;
  if (!ws) throw new Error("darkps_ws_handshake_failed");
  ws.accept();
  ws.send(packed.wire);
  return await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("darkps_ws_timeout")); }, 12_000);
    ws.addEventListener("message", (event) => { try { const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : new Uint8Array(event.data); const textPart = extractText(bytes); if (textPart) output += textPart; if (containsMarker(bytes, new TextEncoder().encode("DMDialogueStatus")) && output) { clearTimeout(timer); try { ws.close(); } catch {} resolve(output); } } catch {} });
    ws.addEventListener("close", () => { clearTimeout(timer); if (output) resolve(output); else reject(new Error("darkps_ws_closed")); });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("darkps_ws_error")); });
  });
}
