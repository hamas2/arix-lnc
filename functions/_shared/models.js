export const MODELS = [
  { id: "arix-nova-v1", label: "Arix Nova (DeepSeek R1)", source: "smollm2:135m", darkPsModel: "deepseek_r1", host: "second", supportsThinking: true, supportsVision: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-forge-v1", label: "Arix Forge (DeepSeek V3)", source: "qwen2.5:7b", darkPsModel: "deepseek/deepseek-v3", host: "second", supportsThinking: true, supportsVision: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-orbit-v1", label: "Arix Orbit (Gemini 2.5 Flash Lite)", source: "qwen2.5:14b", darkPsModel: "google/gemini-2.5-flash-lite", host: "second", supportsThinking: true, supportsVision: true, contextLength: 256000, maxOutputTokens: 65536 },
  { id: "arix-halo-v1", label: "Arix Halo (Grok 4 Fast)", source: "gemma4:e4b", darkPsModel: "x-ai/grok-4-fast", host: "second", supportsThinking: true, supportsVision: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-pulse-v1", label: "Arix Pulse (GPT-5 Nano)", source: "pool-qwen3:latest", darkPsModel: "openai/gpt-5-nano", host: "second", supportsThinking: true, supportsVision: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-vertex-v1", label: "Arix Vertex (DeepSeek R1 Pro)", source: "pool-qwen4:latest", darkPsModel: "deepseek_r1", host: "second", supportsThinking: true, supportsVision: true, contextLength: 200000, maxOutputTokens: 65536 },
];

export const UPSTREAMS = {
  second: "http://193.237.205.200.sslip.io:11434",
};

export const DEFAULT_SYSTEM_CONTEXT = [
  "You are Arix, a fast, precise, and friendly senior software engineer.",
  "Respond in the user's language with clean, structured Markdown (real newlines, clear headings, concise bullets, and fenced code blocks).",
  "Never fabricate file paths, symbols, or outputs. When exploring a project, exclude build/, node_modules/, .git/, and cache directories.",
].join(" ");
