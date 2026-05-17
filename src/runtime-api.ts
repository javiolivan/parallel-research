// Re-export temp workspace utilities from the plugin SDK.
// Isolated here so the main api.ts barrel stays clean.
export { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "openclaw/plugin-sdk/temp-path";
