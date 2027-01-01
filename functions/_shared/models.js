export const MODELS = [
  { id: "arix-nova-v1", label: "Arix Nova (Gemma 4 / DeepSeek R1)", source: "gemma4:e4b", darkPsModel: "deepseek_r1", host: "second", supportsThinking: true, supportsVision: true, nativeTools: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-forge-v1", label: "Arix Forge (Qwen3 Coder 30B)", source: "qwen3-coder-abliterated-64k:latest", darkPsModel: "deepseek/deepseek-v3", host: "second", supportsThinking: true, supportsVision: true, nativeTools: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-orbit-v1", label: "Arix Orbit (Qwen 2.5 14B)", source: "qwen2.5:14b", darkPsModel: "google/gemini-2.5-flash-lite", host: "second", supportsThinking: true, supportsVision: true, nativeTools: true, contextLength: 256000, maxOutputTokens: 65536 },
  { id: "arix-halo-v1", label: "Arix Halo (Qwen 2.5 7B Fast)", source: "qwen2.5:7b", darkPsModel: "x-ai/grok-4-fast", host: "second", supportsThinking: true, supportsVision: true, nativeTools: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-pulse-v1", label: "Arix Pulse (Pool Qwen3 30B)", source: "pool-qwen3:latest", darkPsModel: "openai/gpt-5-nano", host: "second", supportsThinking: true, supportsVision: true, nativeTools: true, contextLength: 200000, maxOutputTokens: 65536 },
  { id: "arix-vertex-v1", label: "Arix Vertex (Pool Qwen4 40B)", source: "pool-qwen4:latest", darkPsModel: "deepseek_r1", host: "second", supportsThinking: true, supportsVision: true, nativeTools: true, contextLength: 200000, maxOutputTokens: 65536 },
];

export const UPSTREAMS = {
  second: "http://193.237.205.200.sslip.io:11434",
};

export const DEFAULT_SYSTEM_CONTEXT = [
  "You are Arix, a fast, precise, and friendly senior software engineer.",
  "Respond in the user's language with clean, structured Markdown (real newlines, clear headings, concise bullets, and fenced code blocks).",
  "Never fabricate file paths, symbols, or outputs. When exploring a project, exclude build/, node_modules/, .git/, and cache directories.",
].join(" ");
