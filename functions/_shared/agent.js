/* OpenAI-compatible tool calling adapter for providers that return plain text. */

export function normalizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return tools.slice(0, 32).filter((tool) => tool?.type === "function" && typeof tool.function?.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(tool.function.name)).map((tool) => ({
    type: "function",
    function: {
      name: tool.function.name,
      description: typeof tool.function.description === "string" ? tool.function.description.slice(0, 2000) : "",
      parameters: tool.function.parameters && typeof tool.function.parameters === "object" ? tool.function.parameters : { type: "object", properties: {} },
    },
  }));
}

export function agentSystemContext(tools, toolChoice = "auto") {
  if (!tools.length) return "";
  return [
    "You are connected to an agent runtime with tools.",
    "When a tool is needed, respond with exactly one line in this format and no markdown:",
    "<tool_call>{\"name\":\"tool_name\",\"arguments\":{}}</tool_call>",
    toolChoice === "required" ? "You must call one of the listed tools before answering." : "Only call a tool listed below. Arguments must be a JSON object matching its schema. If no tool is needed, answer normally.",
    "AVAILABLE TOOLS:",
    JSON.stringify(tools),
  ].join("\n");
}

function declaredToolNames(tools) { return new Set(tools.map((tool) => tool.function.name)); }

export function parseToolCalls(text, tools) {
  if (typeof text !== "string" || !tools.length) return [];
  const names = declaredToolNames(tools);
  const calls = [];
  const patterns = [/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, /```(?:json)?\s*([\s\S]*?"(?:name|function)"[\s\S]*?)\s*```/gi];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) && calls.length < 8) {
      let value;
      try { value = JSON.parse(match[1]); } catch { continue; }
      const list = Array.isArray(value) ? value : value.tool_calls || [value];
      for (const item of list) {
        const fn = item?.function || item;
        const name = fn?.name;
        if (!names.has(name)) continue;
        let args = fn.arguments ?? item.arguments ?? {};
        if (typeof args === "string") { try { args = JSON.parse(args); } catch { continue; } }
        if (!args || typeof args !== "object" || Array.isArray(args)) continue;
        calls.push({ id: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
      }
    }
    if (calls.length) break;
  }
  return calls;
}

export function cleanToolText(text, calls) {
  if (!calls.length) return text;
  return text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "").replace(/```(?:json)?[\s\S]*?```/gi, "").trim() || null;
}

export function agentMessages(messages, tools, toolChoice = "auto") {
  if (!tools.length) return messages;
  const instruction = agentSystemContext(tools, toolChoice);
  const index = messages.findIndex((message) => message.role === "system");
  if (index < 0) return [{ role: "system", content: instruction }, ...messages];
  return messages.map((message, i) => i === index ? { ...message, content: `${message.content}\n\n${instruction}` } : message);
}
