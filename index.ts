import { definePluginEntry, type AnyAgentTool, type OpenClawPluginApi } from "./api.js";
import { createParallelResearchTool } from "./src/parallel-research-tool.js";
import { createParallelDelegateTool } from "./src/parallel-delegate-tool.js";

export default definePluginEntry({
  id: "parallel-research",
  name: "Parallel Research",
  description:
    "MapReduce-style parallel research and heterogeneous delegation tools. " +
    "Spawns sub-agents to process tasks concurrently, then consolidates results.",
  register(api: OpenClawPluginApi) {
    api.registerTool(
      createParallelResearchTool(api) as unknown as AnyAgentTool,
      { optional: true },
    );
    api.registerTool(
      createParallelDelegateTool(api) as unknown as AnyAgentTool,
      { optional: true },
    );
  },
});
