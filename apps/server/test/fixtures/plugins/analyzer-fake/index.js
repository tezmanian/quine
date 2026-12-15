// Fake-AnalyzerProvider: merkt sich die Modi, nach denen gefragt wurde (globalThis.__fakeAnalyzerModes)
export default function factory() {
  globalThis.__fakeAnalyzerModes = [];
  return {
    id: "analyzer-fake",
    mcpServer(mode) {
      globalThis.__fakeAnalyzerModes.push(mode);
      return { command: "analyzer-fake-mcp", args: ["--mode", mode] };
    },
  };
}
