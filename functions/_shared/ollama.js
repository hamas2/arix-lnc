/* Native Ollama /api/chat adapter with tool_calls, thinking, and keep_alive support. */

export function normalizeOllamaToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls) || !rawCalls.length) return [];
  const calls = [];
  for (const item of rawCalls) {
    if (calls.length >= 16) break;
    const fn = item?.function || item;
    const name = fn?.name;
    if (typeof name !== "string" || !name) continue;
    let args = fn.arguments ?? {};
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
    calls.push({
      id: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return calls;
}

export function buildOllamaBody({
  model,
  messages,
  tools = [],
  stream = false,
  think,
  numPredict = 8192,
  temperature = 0.7,
  keepAlive = -1,
  numCtx,
}) {
  const options = { num_predict: numPredict, temperature };
  if (Number.isFinite(numCtx) && numCtx >= 1024) options.num_ctx = Math.floor(numCtx);
  return {
    model,
    messages,
    stream,
    ...(tools.length ? { tools } : {}),
    ...(think ? { think } : {}),
    keep_alive: keepAlive,
    options,
  };
}

export async function callOllamaNative({
  upstreamUrl,
  model,
  messages,
  tools = [],
  think,
  numPredict = 8192,
  temperature = 0.7,
  timeoutMs = 60_000,
  keepAlive = -1,
  numCtx,
}) {
  const response = await fetch(upstreamUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(buildOllamaBody({
      model,
      messages,
      tools,
      stream: false,
      think,
      numPredict,
      temperature,
      keepAlive,
      numCtx,
    })),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`ollama_status_${response.status}`);
  const result = await response.json();
  const content = typeof result.message?.content === "string" ? result.message.content : "";
  const thinking = typeof result.message?.thinking === "string" ? result.message.thinking : "";
  const nativeToolCalls = normalizeOllamaToolCalls(result.message?.tool_calls);
  const promptTokens = result.prompt_eval_count || 0;
  const outputTokens = result.eval_count || 0;
  return {
    content,
    thinking,
    toolCalls: nativeToolCalls,
    promptTokens,
    outputTokens,
    totalTokens: promptTokens + outputTokens,
  };
}
