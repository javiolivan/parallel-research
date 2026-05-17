import { Type } from "typebox";
import type { OpenClawPluginApi } from "../api.js";
import { runParallelDelegate } from "./orchestrator.js";

// ── parallel_delegate Tool ──
//
// Heterogeneous delegation: spawns multiple sub-agents with different tasks,
// each running independently with full tool access. Results are collected
// as free-form text.
//
// Modeled after Manus AI's Coordinator/CoordHandler pattern, but simplified:
// - No coordinator agent layer — the tool itself is the coordinator
// - No coordSignal protocol — uses synchronous embedded agent runs
// - No subtask lifecycle (create/send/inspect/archive) — one-shot delegation
//
// Trade-off: simpler and faster for batch delegation, but no mid-flight
// interaction with sub-agents. Use parallel_research for structured data;
// use this for open-ended research or complex multi-step tasks.

export function createParallelDelegateTool(api: OpenClawPluginApi) {
  return {
    name: "parallel_delegate",
    label: "Parallel Delegate",
    description:
      "Delegate multiple distinct tasks to independent sub-agents running in parallel. " +
      "Each sub-agent gets full tool access and returns a free-form text result.\n\n" +
      "Use cases: researching different topics simultaneously, performing independent analyses, " +
      "gathering information from multiple domains — any set of tasks that don't depend on each other.\n\n" +
      "Unlike parallel_research (same template, many inputs), this tool gives each " +
      "sub-agent a completely different task.",
    parameters: Type.Object({
      subtasks: Type.Array(
        Type.Object({
          task: Type.String({
            description:
              "Full task description for this sub-agent. Be specific and self-contained — " +
              "sub-agents cannot see other subtasks or communicate with the parent.",
          }),
          label: Type.Optional(
            Type.String({
              description: "Short label for tracking, e.g. 'market-analysis' or 'competitor-review'.",
            }),
          ),
        }),
        {
          description: "Array of distinct subtasks to delegate in parallel.",
          minItems: 1,
          maxItems: 20,
        },
      ),
      label: Type.Optional(Type.String({ description: "Batch label for the whole delegation." })),
      maxConcurrency: Type.Optional(
        Type.Number({
          description: "Override max parallel sub-agents (1-20).",
          minimum: 1,
          maximum: 20,
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          description: "Per-subtask timeout in seconds (10-600).",
          minimum: 10,
          maximum: 600,
        }),
      ),
      model: Type.Optional(
        Type.String({ description: 'Model override, e.g. "anthropic/claude-sonnet-4-6".' }),
      ),
      thinking: Type.Optional(Type.String({ description: "Thinking level for sub-agents." })),
    }),

    async execute(
      _toolCallId: string,
      params: {
        subtasks?: unknown;
        label?: unknown;
        maxConcurrency?: unknown;
        timeoutSeconds?: unknown;
        model?: unknown;
        thinking?: unknown;
      },
    ) {
      const subtasks = Array.isArray(params.subtasks)
        ? params.subtasks.filter(
            (s): s is { task: string; label?: string } =>
              typeof s === "object" && s !== null && typeof (s as { task?: unknown }).task === "string",
          )
        : [];

      if (subtasks.length === 0) {
        throw new Error("subtasks array is required and must contain at least one task.");
      }

      const result = await runParallelDelegate(api, {
        subtasks,
        label: typeof params.label === "string" ? params.label : undefined,
        maxConcurrency: typeof params.maxConcurrency === "number" ? params.maxConcurrency : undefined,
        timeoutSeconds: typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : undefined,
        model: typeof params.model === "string" ? params.model : undefined,
        thinking: typeof params.thinking === "string" ? params.thinking : undefined,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  };
}
