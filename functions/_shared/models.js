export const MODELS = [
  { id: "arix-nova-v1", label: "Arix Nova", source: "smollm2:135m", host: "second" },
  { id: "arix-forge-v1", label: "Arix Forge", source: "qwen2.5:7b", host: "second" },
  { id: "arix-orbit-v1", label: "Arix Orbit", source: "qwen2.5:14b", host: "second" },
  { id: "arix-halo-v1", label: "Arix Halo", source: "gemma4:e4b", host: "second" },
  { id: "arix-pulse-v1", label: "Arix Pulse", source: "pool-qwen3:latest", host: "second" },
  { id: "arix-vertex-v1", label: "Arix Vertex", source: "pool-qwen4:latest", host: "second" },
];

export const UPSTREAMS = {
  second: "http://193.237.205.200.sslip.io:11434",
};
