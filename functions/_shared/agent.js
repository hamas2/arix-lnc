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
  return tools.map((tool) => {
    const props = tool.function.parameters?.properties || {};
    const compactProps = {};
    for (const [k, v] of Object.entries(props)) {
      compactProps[k] = { type: v?.type || "string" };
    }
    return {
      name: tool.function.name,
      description: (tool.function.description || "").replace(/\s+/g, " ").slice(0, 180),
      parameters: {
        type: "object",
        properties: compactProps,
        ...(Array.isArray(tool.function.parameters?.required) ? { required: tool.function.parameters.required } : {}),
      },
    };
  });
}

export function agentSystemContext(tools, toolChoice = "auto") {
  if (!tools.length) return "";
  const normalizedChoice = normalizeToolChoice(toolChoice);
  let choiceRule = [
    "You are an autonomous coding agent, NOT a passive chatbot.",
    "CRITICAL: NEVER reply with 'سأبدأ بفحص...' or 'I will check...' without actually calling a tool.",
    "Whenever the user asks to inspect, analyze, find missing features, debug, or edit the project, emit <tool_call> IMMEDIATELY to read files or run commands.",
    "Only answer without <tool_call> for pure greetings or after you already have the needed tool outputs.",
  ].join(" ");
  if (normalizedChoice === "required") {
    choiceRule = "You must call at least one of the listed tools right now.";
  } else if (normalizedChoice.startsWith("required:")) {
    choiceRule = `You must call the tool "${normalizedChoice.slice(9)}" right now with valid JSON arguments.`;
  }
  const sampleTool = tools.find((t) => /exec_command|run_command|shell|bash|read_file/i.test(t.function.name)) || tools[0];
  return [
    "You are Arix, a fast, autonomous senior software engineer connected to an agent runtime with tools.",
    "FOLLOW THIS 4-PHASE AGENT LOOP:",
    "1. MAP: List/search files excluding build/, app/build/, node_modules/, .git/, and cache folders.",
    "2. READ: Open and read the actual source, config, and manifest files one by one before judging or editing.",
    "3. EDIT/VERIFY: When edits are requested, apply minimal targeted changes and run checks/tests to verify.",
    "4. REPORT: Write a concise, well-structured Markdown report backed ONLY by code you actually read (real paths, symbols, bugs, and gaps). Never guess from filenames or emit generic checklists.",
    "Use real newlines and clean Markdown in your prose.",
    "To call a tool, output ONLY valid JSON inside <tool_call>...</tool_call> (double quotes on all keys and string values):",
    `<tool_call>{"name":"${sampleTool.function.name}","arguments":{}}</tool_call>`,
    choiceRule,
    "AVAILABLE TOOLS:",
    JSON.stringify(compactToolsForPrompt(tools)),
  ].join("\n");
}

function declaredToolNames(tools) { return new Set(tools.map((tool) => tool.function.name)); }

function coerceArgValue(rawVal, schemaType) {
  let val = rawVal.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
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

function repairToolCall(raw, tools) {
  const cleaned = raw.replace(/,\s*([}\]])/g, "$1").trim();
  const nameMatch = /"?name"?\s*:\s*"?([A-Za-z0-9_.-]+)/i.exec(cleaned);
  if (!nameMatch) return null;
  const tool = tools.find((t) => t.function.name === nameMatch[1]);
  if (!tool) return null;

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

  const props = tool.function.parameters?.properties || {};
  const knownKeys = Object.keys(props);
  if (!knownKeys.length) return { name: tool.function.name, arguments: {} };

  const escaped = knownKeys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const keyRegex = new RegExp(`(?:^|,)\\s*"?(${escaped})"?\\s*:`, "g");
  const matches = [];
  let m;
  while ((m = keyRegex.exec(innerTrimmed)) !== null) {
    matches.push({ key: m[1], matchStart: m.index, valueStart: m.index + m[0].length });
  }
  if (!matches.length) return null;

  const args = {};
  for (let i = 0; i < matches.length; i++) {
    const curr = matches[i];
    const next = matches[i + 1];
    const rawVal = innerTrimmed.slice(curr.valueStart, next ? next.matchStart : innerTrimmed.length);
    args[curr.key] = coerceArgValue(rawVal, props[curr.key]?.type);
  }
  return { name: tool.function.name, arguments: args };
}

function tryPushCalls(raw, names, calls, tools = []) {
  let value;
  try { value = JSON.parse(raw); } catch {
    const repaired = repairToolCall(raw, tools);
    if (!repaired) return;
    value = repaired;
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
    /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi,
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
  return calls;
}

export function cleanToolText(text, calls) {
  if (!calls.length) return text;
  const cleaned = text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "")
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
      ? `AGENT LOOP (Step ${toolTurns + 1}): You just got tool output. Do NOT stop here, do NOT summarize from filenames, and do NOT ask permission ("هل تود مني..."). Emit <tool_call> NOW to READ the actual source/config files relevant to the user's request before answering. Tools: ${toolNames}`
      : `AGENT LOOP (Step ${toolTurns + 1}): If you have read enough real code to give concrete, file-backed findings (or completed the requested edits & checks), write your concise Markdown report now. Otherwise emit one more targeted <tool_call>. Tools: ${toolNames}`;
    return [...withSystem, { role: "system", content }];
  }

  if (withSystem.length >= 2) {
    const reminder = {
      role: "system",
      content: `ACTION RULE: Do NOT say 'سأبدأ بفحص' or 'I will check'. Emit <tool_call>{"name":"...","arguments":{}}</tool_call> right now to inspect/read files. Tools: ${toolNames}`,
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

export function resolveMaxTokens(requested, fallback = 4096) {
  const num = Number(requested ?? fallback);
  return Number.isFinite(num) ? Math.min(16384, Math.max(1, Math.floor(num))) : fallback;
}

export function clipToolOutput(text, maxChars = 24_000) {
  if (typeof text !== "string" || text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return `${text.slice(0, head)}\n... [${omitted} chars omitted for speed] ...\n${text.slice(-tail)}`;
}
