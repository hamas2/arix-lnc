export const MODELS = [
  { id: "arix-nova-v1", label: "Arix Nova", source: "smollm2:135m", darkPsModel: "deepseek-r1", host: "second", supportsThinking: true },
  { id: "arix-forge-v1", label: "Arix Forge", source: "qwen2.5:7b", darkPsModel: "deepseek-v3", host: "second", supportsThinking: true },
  { id: "arix-orbit-v1", label: "Arix Orbit", source: "qwen2.5:14b", darkPsModel: "gemini-2.5-flash-lite", host: "second", supportsThinking: false },
  { id: "arix-halo-v1", label: "Arix Halo", source: "gemma4:e4b", darkPsModel: "grok-4-fast", host: "second", supportsThinking: false },
  { id: "arix-pulse-v1", label: "Arix Pulse", source: "pool-qwen3:latest", darkPsModel: "gpt-5-nano", host: "second", supportsThinking: false },
  { id: "arix-vertex-v1", label: "Arix Vertex", source: "pool-qwen4:latest", darkPsModel: "deepseek-r1", host: "second", supportsThinking: true },
];

export const UPSTREAMS = {
  second: "http://193.237.205.200.sslip.io:11434",
};

export const DEFAULT_SYSTEM_CONTEXT = "أنت مساعد Arix. أجب بوضوح وباختصار، وحافظ على لغة المستخدم. لا تخترع معلومات؛ إذا لم تعرف فقل ذلك، وقدّم خطوات عملية عندما يكون السؤال تقنيًا.";
