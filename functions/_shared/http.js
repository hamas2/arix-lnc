export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

export const apiError = (message, status, code = "request_error") =>
  json({ error: { message, type: "api_error", code } }, status);

export const corsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": [
    "Authorization",
    "Content-Type",
    "X-API-Key",
    "x-api-key",
    "api-key",
    "anthropic-version",
    "anthropic-beta",
    "openai-beta",
    "x-stainless-os",
    "x-stainless-arch",
    "x-stainless-lang",
    "x-stainless-package-version",
    "x-stainless-runtime",
    "x-stainless-runtime-version",
    "x-stainless-async",
    "x-stainless-retry-count",
    "x-stainless-read-timeout",
    "x-title",
    "http-referer",
    "user-agent",
  ].join(", "),
  "access-control-max-age": "86400",
};

export const withCors = (response) => {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
};

export async function readJson(request, maxBytes = 10_000_000) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > maxBytes) throw new Error("body_too_large");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("body_too_large");
  try { return JSON.parse(text); } catch { throw new Error("invalid_json"); }
}

export const errorResponse = (error) => error.message === "body_too_large"
  ? apiError("Request body is too large.", 413, "request_too_large")
  : apiError("Request body must be valid JSON.", 400, "invalid_json");
