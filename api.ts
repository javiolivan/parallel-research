// SDK boundary re-exports.
// Extension code imports from here, never from openclaw core internals.
// This matches the pattern used by llm-task and other bundled extensions.

export { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "./src/runtime-api.js";
export {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
