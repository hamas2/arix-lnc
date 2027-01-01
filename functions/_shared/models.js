export const MODELS = [
  { id: "arix-nova-v1", label: "Arix Nova", source: "smollm2:135m", host: "second" },
  { id: "arix-forge-v1", label: "Arix Forge", source: "qwen2.5:7b", host: "second" },
  { id: "arix-orbit-v1", label: "Arix Orbit", source: "qwen2.5:14b", host: "second" },
  { id: "arix-halo-v1", label: "Arix Halo", source: "gemma4:e4b", host: "second" },
  { id: "arix-pulse-v1", label: "Arix Pulse", source: "glm-4.7-flash:latest", host: "first" },
  { id: "arix-vertex-v1", label: "Arix Vertex", source: "qwen3.8:27b", host: "first" },
];

export const UPSTREAMS = {
  first: "http://117.50.171.144:11434",
  second: "http://193.237.205.200:11434",
};
