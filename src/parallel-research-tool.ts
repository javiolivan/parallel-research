import { Type } from "typebox";
import type { OpenClawPluginApi } from "../api.js";
import { runParallelResearch } from "./orchestrator.js";
import type { OutputSchema, ParallelResearchConfig } from "./types.js";

// ── parallel_research Tool ──
//
// MapReduce-style fan-out: applies the same prompt template to N inputs
// in parallel, collects structured JSON results, and validates against
// an optional schema.
//
// Modeled after Manus AI's `map` tool (concordAgent.yaml lines 1126-1206).
// Key differences from Manus:
// - Results returned inline as JSON (no CSV/JSON files — OpenClaw has no sandbox)
// - Concurrency capped at 20 (vs Manus's 2000 — no cloud sandbox fleet)
// - Uses runEmbeddedPiAgent (in-process) instead of session spawning

export function createParallelResearchTool(api: OpenClawPluginApi) {
  return {
    name: "parallel_research",
    label: "Parallel Research",
    description:
      "Run the same research prompt across many inputs in parallel. " +
      "Each input is processed by an independent sub-agent that returns structured JSON. " +
      "Results are collected, validated against an optional schema, and returned as a consolidated array.\n\n" +
      "Use cases: analyzing a list of companies, processing multiple URLs, extracting data " +
      "from a set of documents, comparing features across products — any task that can be " +
      "mapped across an input array.\n\n" +
      "Functions like Pool.map() in Python's multiprocessing.",
    parameters: Type.Object({
      inputs: Type.Array(Type.Unknown(), {
        description:
          "Array of inputs to process in parallel. Each is substituted into the prompt via {{input}}. " +
          "Can be strings, numbers, objects, or any JSON-serializable value.",
        minItems: 1,
      }),
      prompt: Type.String({
        description:
          "Prompt template for each sub-agent. Use {{input}} for the current item, {{index}} for its 0-based position. " +
          'Example: "Research {{input}} and return its founding year, CEO, and revenue."',
      }),
      outputSchema: Type.Optional(
        Type.Object(
          {
            fields: Type.Array(
              Type.Object({
                name: Type.String({ description: "Field name in snake_case." }),
                type: Type.Union([
                  Type.Literal("string"),
                  Type.Literal("number"),
                  Type.Literal("boolean"),
                  Type.Literal("array"),
                  Type.Literal("object"),
                ]),
                description: Type.Optional(Type.String()),
                format: Type.Optional(
                  Type.String({
                    description:
                      'Exact format requirement with example. E.g. "USD", "YYYY-MM-DD", "2 decimal places".',
                  }),
                ),
                required: Type.Optional(Type.Boolean()),
              }),
            ),
          },
          {
            description:
              "Schema for each sub-agent's JSON output. If provided, results are validated. " +
              "Fields are required by default unless required=false.",
          },
        ),
      ),
      label: Type.Optional(Type.String({ description: "Human-readable label for this batch." })),
      maxConcurrency: Type.Optional(
        Type.Number({
          description: "Override max parallel sub-agents for this call (1-20).",
          minimum: 1,
          maximum: 20,
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          description: "Per-task timeout in seconds (10-600).",
          minimum: 10,
          maximum: 600,
        }),
      ),
      model: Type.Optional(
        Type.String({ description: 'Model override for sub-agents, e.g. "anthropic/claude-sonnet-4-6".' }),
      ),
      thinking: Type.Optional(Type.String({ description: "Thinking level for sub-agents." })),
    }),

    async execute(
      _toolCallId: string,
      params: {
        inputs?: unknown;
        prompt?: unknown;
        outputSchema?: unknown;
        label?: unknown;
        maxConcurrency?: unknown;
        timeoutSeconds?: unknown;
        model?: unknown;
        thinking?: unknown;
      },
    ) {
      const inputs = Array.isArray(params.inputs) ? params.inputs : [];
      const prompt = typeof params.prompt === "string" ? params.prompt : "";

      if (inputs.length === 0) {
        throw new Error("inputs array is required and must not be empty.");
      }
      if (!prompt.trim()) {
        throw new Error("prompt is required.");
      }

      // Enforce max inputs limit from config
      const config = (api.pluginConfig ?? {}) as ParallelResearchConfig;
      const maxInputs = config.maxInputs ?? 50;
      if (inputs.length > maxInputs) {
        throw new Error(
          `Too many inputs (${inputs.length}). Maximum is ${maxInputs}. ` +
            "Split into batches or increase plugins.parallel-research.maxInputs in config.",
        );
      }

      const result = await runParallelResearch(api, {
        inputs,
        prompt,
        outputSchema: params.outputSchema as OutputSchema | undefined,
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
