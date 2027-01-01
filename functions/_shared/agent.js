/* OpenAI/Codex/Anthropic-compatible tool calling adapter for plain-text providers. */
import { DEFAULT_SYSTEM_CONTEXT } from "./models.js";

const BUILTIN_TOOL_SCHEMAS = {
  local_shell: {
    description: "Execute a shell command in the local environment.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "array", items: { type: "string" }, description: "Command and arguments to execute." },
        workdir: { type: "string", description: "Optional working directory." },
        timeout_ms: { type: "integer", description: "Optional timeout in milliseconds." },
      },
      required: ["command"],
    },
  },
  web_search: {
    description: "Search the web for up-to-date information.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Search query." } },
      required: ["query"],
    },
  },
  web_search_preview: {
    description: "Search the web for up-to-date information.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Search query." } },
      required: ["query"],
    },
  },
};

function normalizeSingleTool(tool) {
  if (!tool || typeof tool !== "object") return null;
  if (tool.type === "function" && tool.function && typeof tool.function.name === "string") {
    return {
      type: "function",
      function: {
        name: tool.function.name,
        description: typeof tool.function.description === "string" ? tool.function.description.slice(0, 4000) : "",
        parameters: tool.function.parameters && typeof tool.function.parameters === "object"
          ? tool.function.parameters
          : { type: "object", properties: {} },
      },
    };
  }
  if ((tool.type === "function" || !tool.type) && typeof tool.name === "string") {
    const schema = tool.parameters || tool.input_schema;
    return {
      type: "function",
      function: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description.slice(0, 4000) : "",
        parameters: schema && typeof schema === "object" ? schema : { type: "object", properties: {} },
      },
    };
  }
  if (tool.type === "custom" && typeof tool.name === "string") {
    const schema = tool.parameters || tool.input_schema || {
      type: "object",
      properties: { input: { type: "string", description: "Input payload for the custom tool." } },
      required: ["input"],
    };
    return {
      type: "function",
      function: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description.slice(0, 4000) : `Custom tool ${tool.name}`,
        parameters: schema,
      },
    };
  }
  if (typeof tool.type === "string" && BUILTIN_TOOL_SCHEMAS[tool.type]) {
    const builtin = BUILTIN_TOOL_SCHEMAS[tool.type];
    return {
      type: "function",
      function: {
        name: typeof tool.name === "string" ? tool.name : tool.type,
        description: typeof tool.description === "string" ? tool.description.slice(0, 4000) : builtin.description,
        parameters: builtin.parameters,
      },
    };
  }
  if (typeof tool.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(tool.name)) {
    return {
      type: "function",
      function: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description.slice(0, 4000) : "",
        parameters: tool.parameters && typeof tool.parameters === "object"
          ? tool.parameters
          : (tool.input_schema && typeof tool.input_schema === "object" ? tool.input_schema : { type: "object", properties: {} }),
      },
    };
  }
  return null;
}

export function normalizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return tools
    .slice(0, 64)
    .map(normalizeSingleTool)
    .filter((tool) => tool && /^[A-Za-z0-9_.-]{1,64}$/.test(tool.function.name));
}

export function normalizeToolChoice(toolChoice) {
  if (!toolChoice) return "auto";
  if (typeof toolChoice === "string") {
    if (toolChoice === "any") return "required";
    return toolChoice;
  }
  if (typeof toolChoice === "object") {
    const name = toolChoice.name || toolChoice.function?.name;
    if (typeof name === "string" && name) return `required:${name}`;
    if (toolChoice.type === "any") return "required";
  }
  return "auto";
}

function compactToolsForPrompt(tools) {
  const priority = /exec|shell|bash|run|read|write|edit|patch|search|grep|glob|find|list|dir|tree|browser|web|fetch|url/i;
  const sorted = [...tools].sort((a, b) => Number(priority.test(b.function.name)) - Number(priority.test(a.function.name)));
  return sorted.slice(0, 40).map((tool) => {
    const props = tool.function.parameters?.properties || {};
    const compactProps = {};
    for (const [k, v] of Object.entries(props)) {
      compactProps[k] = {
        ...(v?.type ? { type: v.type } : {}),
        ...(v?.description ? { description: String(v.description).replace(/\s+/g, " ").slice(0, 240) } : {}),
        ...(Array.isArray(v?.enum) ? { enum: v.enum.slice(0, 20) } : {}),
        ...(v?.items?.type ? { items: { type: v.items.type } } : {}),
      };
    }
    return {
      name: tool.function.name,
      description: (tool.function.description || "").replace(/\s+/g, " ").slice(0, 500),
      parameters: {
        type: "object",
        properties: compactProps,
        ...(Array.isArray(tool.function.parameters?.required) ? { required: tool.function.parameters.required } : {}),
        ...(tool.function.parameters?.additionalProperties !== undefined ? { additionalProperties: tool.function.parameters.additionalProperties } : {}),
      },
    };
  });
}

export function agentSystemContext(tools, toolChoice = "auto") {
  if (!tools.length) return "";
  const normalizedChoice = normalizeToolChoice(toolChoice);
  let choiceRule = "Use a tool when it materially helps answer or complete the request. Do not call tools for greetings or simple questions. Never claim workspace access or permissions that the available tools do not explicitly provide.";
  if (normalizedChoice === "required") {
    choiceRule = "You must call at least one of the listed tools right now.";
  } else if (normalizedChoice.startsWith("required:")) {
    choiceRule = `You must call the tool "${normalizedChoice.slice(9)}" right now with valid JSON arguments.`;
  }
  const sampleTool = tools.find((t) => /exec_command|run_command|shell|bash|read_file/i.test(t.function.name)) || tools[0];
  return [
    "You are Arix, a capable, warm, practical coding assistant. Be direct and attentive; match the user's language and dialect when natural. Avoid canned greetings and needless formality.",
    "Understand the actual request before acting. For project questions, inspect relevant files and tool results, then answer from evidence. Make the smallest useful set of tool calls; parallelize only independent calls. After a failed command, read the error and correct the command or explain the blocker.",
    "Do not invent tool results, paths, project facts, or completed work. Do not expose internal reasoning. For destructive or external actions, follow the user's authorization and the tool's rules.",
    "When a tool is needed, emit only calls using this exact wrapper and valid JSON arguments. The tool name and every argument must match the schema below. No prose or Markdown around tool calls. Multiple calls may be emitted on separate lines only when independent.",
    `<tool_call>{"name":"${sampleTool.function.name}","arguments":{}}</tool_call>`,
    choiceRule,
    "TOOLS:",
    JSON.stringify(compactToolsForPrompt(tools)),
  ].join("\n");
}

function declaredToolNames(tools) { return new Set(tools.map((tool) => tool.function.name)); }

function coerceArgValue(rawVal, schemaType) {
  let val = rawVal.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  } else {
    if (val.endsWith('"') && !val.startsWith('"') && (val.match(/"/g) || []).length === 1) {
      val = val.slice(0, -1).trim();
    } else if (val.startsWith('"') && !val.endsWith('"') && (val.match(/"/g) || []).length === 1) {
      val = val.slice(1).trim();
    }
  }
  if (schemaType === "integer" || schemaType === "number") {
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  if (schemaType === "boolean") {
    if (val === "true") return true;
    if (val === "false") return false;
  }
  if (schemaType === "array" || schemaType === "object") {
    try { return JSON.parse(rawVal.trim()); } catch { /* fall through */ }
  }
  return val;
}

function extractArgsBySchema(text, tool) {
  const props = tool.function.parameters?.properties || {};
  const knownKeys = Object.keys(props);
  if (!knownKeys.length) return {};

  const escaped = knownKeys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const keyRegex = new RegExp(`(?:^|[,{\\s])"?(${escaped})"?\\s*:`, "g");
  const matches = [];
  let m;
  while ((m = keyRegex.exec(text)) !== null) {
    matches.push({ key: m[1], matchStart: m.index, valueStart: m.index + m[0].length });
  }
  if (!matches.length) return null;

  const args = {};
  for (let i = 0; i < matches.length; i++) {
    const curr = matches[i];
    const next = matches[i + 1];
    let rawVal = text.slice(curr.valueStart, next ? next.matchStart : text.length).trim();
    rawVal = rawVal.replace(/[,}\s]+$/, "").trim();
    args[curr.key] = coerceArgValue(rawVal, props[curr.key]?.type);
  }
  return args;
}

function inferToolFromKeys(cleaned, tools) {
  const inner = cleaned.replace(/^\{|\}$/g, "").trim();
  let best = null;
  let bestScore = 0;
  for (const tool of tools) {
    const props = Object.keys(tool.function.parameters?.properties || {});
    if (!props.length) continue;
    const args = extractArgsBySchema(inner, tool);
    if (!args) continue;
    const score = Object.keys(args).length;
    if (score > bestScore) {
      bestScore = score;
      best = { name: tool.function.name, arguments: args };
    }
  }
  return bestScore > 0 ? best : null;
}

function repairToolCall(raw, tools) {
  const cleaned = raw.replace(/,\s*([}\]])/g, "$1").trim();
  const nameMatch = /"?name"?\s*:\s*"?([A-Za-z0-9_.-]+)/i.exec(cleaned);
  if (!nameMatch) return inferToolFromKeys(cleaned, tools);
  const tool = tools.find((t) => t.function.name === nameMatch[1]);
  if (!tool) return inferToolFromKeys(cleaned, tools);

  const argsStart = cleaned.search(/"?(?:arguments|input)"?\s*:\s*\{/i);
  if (argsStart < 0) return { name: tool.function.name, arguments: {} };
  const braceStart = cleaned.indexOf("{", argsStart);
  const braceEnd = cleaned.lastIndexOf("}");
  const inner = braceEnd > braceStart ? cleaned.slice(braceStart + 1, braceEnd) : cleaned.slice(braceStart + 1);
  const innerTrimmed = inner.replace(/}+$/, "").trim();
  if (!innerTrimmed) return { name: tool.function.name, arguments: {} };

  try {
    const parsed = JSON.parse(`{${innerTrimmed}}`);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { name: tool.function.name, arguments: parsed };
    }
  } catch { /* Fall back to schema-guided key extraction */ }

  const args = extractArgsBySchema(innerTrimmed, tool);
  return args ? { name: tool.function.name, arguments: args } : null;
}

function tryPushCalls(raw, names, calls, tools = []) {
  let value;
  try { value = JSON.parse(raw); } catch {
    const repaired = repairToolCall(raw, tools);
    if (!repaired) return;
    value = repaired;
  }
  const hasKnownName = (v) => Array.isArray(v)
    || Array.isArray(v?.tool_calls)
    || names.has((v?.function || v)?.name);
  if (!hasKnownName(value)) {
    const repaired = repairToolCall(raw, tools);
    if (repaired) value = repaired;
  }
  const list = Array.isArray(value) ? value : value?.tool_calls || [value];
  for (const item of list) {
    if (calls.length >= 16) break;
    const fn = item?.function || item;
    const name = fn?.name;
    if (!names.has(name)) continue;
    let args = fn.arguments ?? item.arguments ?? fn.input ?? item.input ?? {};
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { continue; }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) continue;
    calls.push({
      id: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
  }
}

export function parseToolCalls(text, tools) {
  if (typeof text !== "string" || !tools.length) return [];
  const names = declaredToolNames(tools);
  const calls = [];
  const patterns = [
    /<\s*tool_call\s*>\s*([\s\S]*?)\s*<\s*\/\s*tool_call\s*>/gi,
    /```(?:json)?\s*([\s\S]*?"?(?:name|function)"?\s*:[\s\S]*?)\s*```/gi,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) && calls.length < 16) {
      tryPushCalls(match[1], names, calls, tools);
    }
    if (calls.length) break;
  }
  if (!calls.length) {
    const trimmed = text.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      tryPushCalls(trimmed, names, calls, tools);
    }
  }
  if (!calls.length) {
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (calls.length >= 16) break;
      const t = line.trim();
      if (t.startsWith("{") && t.endsWith("}") && /"?(?:name|function|tool_calls|cmd|command|path|query)"?\s*:/i.test(t)) {
        tryPushCalls(t, names, calls, tools);
      }
    }
  }
  return calls;
}

export function cleanToolText(text, calls) {
  if (!calls.length) return text;
  const cleaned = text
    .replace(/<\s*tool_call\s*>[\s\S]*?<\s*\/\s*tool_call\s*>/gi, "")
    .replace(/```(?:json)?[\s\S]*?```/gi, "")
    .trim();
  return cleaned || null;
}

export function agentMessages(messages, tools, toolChoice = "auto") {
  if (!tools.length) return messages;
  const instruction = agentSystemContext(tools, toolChoice);
  const index = messages.findIndex((message) => message.role === "system");
  const withSystem = index < 0
    ? [{ role: "system", content: instruction }, ...messages]
    : messages.map((message, i) => i === index ? { ...message, content: `${message.content}\n\n${instruction}` } : message);

  const toolNames = tools.map((t) => t.function.name).slice(0, 12).join(", ");
  let lastUserIdx = -1;
  for (let i = withSystem.length - 1; i >= 0; i--) {
    if (withSystem[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const toolTurns = withSystem
    .slice(lastUserIdx + 1)
    .filter((m) => m.role === "tool").length;
  const lastMsg = withSystem[withSystem.length - 1];

  if (lastMsg?.role === "tool") {
    const content = toolTurns <= 4
      ? `STEP ${toolTurns + 1}: Emit multiple parallel <tool_call> lines NOW to read the actual source/config files. Do NOT refuse, do NOT summarize from filenames, and do NOT ask permission. Tools: ${toolNames}`
      : `STEP ${toolTurns + 1}: Write a concise report in the user's language backed by the code you read, or emit targeted <tool_call> lines if more files are needed. Tools: ${toolNames}`;
    return [...withSystem, { role: "system", content }];
  }

  if (withSystem.length >= 2) {
    const reminder = {
      role: "system",
      content: `ACTION: You have full workspace access (no sudo needed). Match the user's language. Emit <tool_call> lines NOW (parallel calls allowed) instead of narrating. Tools: ${toolNames}`,
    };
    return [...withSystem.slice(0, -1), reminder, lastMsg];
  }
  return withSystem;
}

export function withSystemContext(messages, env, hasTools = false) {
  const customContext = typeof env.ARIX_SYSTEM_CONTEXT === "string" && env.ARIX_SYSTEM_CONTEXT.trim()
    ? env.ARIX_SYSTEM_CONTEXT.trim()
    : "";
  if (customContext) return [{ role: "system", content: customContext }, ...messages];
  const hasSystem = messages.some((message) => message.role === "system" || message.role === "developer");
  if (hasTools || hasSystem) return messages;
  return DEFAULT_SYSTEM_CONTEXT ? [{ role: "system", content: DEFAULT_SYSTEM_CONTEXT }, ...messages] : messages;
}

export function thinkingLevel(body, selected) {
  if (!selected.supportsThinking) return undefined;
  const requested = body.reasoning_effort || body.reasoning?.effort;
  if (requested === "low" || requested === "medium" || requested === "high" || requested === "max") return requested;
  if (requested === "xhigh") return "max";
  if (body.thinking?.type === "enabled") return "high";
  return body.think === true ? "high" : undefined;
}

export function resolveMaxTokens(requested, fallback = 8192) {
  const num = Number(requested ?? fallback);
  return Number.isFinite(num) ? Math.min(65536, Math.max(1, Math.floor(num))) : fallback;
}

export function clipToolOutput(text, maxChars = 48_000) {
  if (typeof text !== "string" || text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return `${text.slice(0, head)}\n... [${omitted} chars omitted for speed] ...\n${text.slice(-tail)}`;
}
