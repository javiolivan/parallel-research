# Parallel Research Extension for OpenClaw — Specification

## Context

Manus AI's most powerful feature is its "Wide Research" capability: the ability to fan out a research task across many parallel sub-agents, each processing one slice of the work, then consolidate all results into a structured output. This enables tasks like "research the top 50 AI companies" to run 50 agents simultaneously, each investigating one company, then merge everything into a single table.

This spec captures the architecture, prompt engineering, orchestration patterns, and implementation details from Manus's production code and adapts them to OpenClaw's plugin architecture. It is designed to be self-contained — an AI agent should be able to implement the entire extension by following this spec alone.

---

## Architecture Overview: What Makes Manus's Version Work

### Two Execution Models

Manus has two parallel systems that this spec combines into one OpenClaw extension:

1. **MapReduce / "Wide Research"** — Homogeneous fan-out. Same prompt template applied to N different inputs, each returning structured JSON matching a shared schema. Think `Pool.map()` in Python. Up to 2,000 parallel sub-agents.

2. **Coordinator / Subtask Delegation** — Heterogeneous delegation. Different prompts for different sub-agents, each doing independent complex work. Think "hire 3 specialists: one researches markets, one writes code, one makes slides."

### Key Insights from Manus's Source Code

These are the patterns that make it work well in practice:

1. **Headless sub-agents**: MapReduce sub-agents run with NO user interaction tools. They get a prompt, execute, and call `submit` with structured JSON. No `message`, no `plan`, no conversation. This is critical for speed and reliability.

2. **Schema-driven output**: The parent defines an `output_schema` (typed fields with format specs). Sub-agents MUST return data matching this schema. This enables automatic validation and structured consolidation.

3. **Template-based prompting**: The `{{input}}` substitution pattern means the parent agent writes ONE prompt template and the system handles per-item rendering. Simple but powerful.

4. **Auto-retry with backoff**: Exactly 1 automatic retry per failed task. Not zero (too brittle for LLM work), not unlimited (prevents runaway costs).

5. **Concurrency-limited execution**: Dynamic per-user concurrency limits fetched via RPC. Prevents overwhelming the system while maximizing throughput.

6. **Entity extraction from context**: When the user says "research all 50 companies" but only names 12, the `WideResearchExtractor` mines the conversation history to find the remaining 38. It chunks history into 8KB pieces, runs LLM extraction on each chunk in parallel, scores/deduplicates, and returns the expanded list.

7. **Result consolidation as files**: Results are written as CSV + JSON to the sandbox filesystem, not returned inline. The main agent then reads these files to synthesize. (We adapt this for OpenClaw — see below.)

8. **Verbatim forwarding**: The coordinator MUST pass the user's original wording to subtasks without adding assumptions, speculative methods, or implementation details. Three explicit "incorrect" examples in the prompt reinforce this.

9. **One tool call per turn**: Strict single-tool-call discipline prevents race conditions and makes the event stream deterministic.

---

## Extension Structure

```
extensions/parallel-research/
├── openclaw.plugin.json       # Plugin manifest
├── package.json               # Package metadata + deps
├── tsconfig.json              # TS config
├── api.ts                     # SDK re-exports (boundary compliance)
├── index.ts                   # Plugin entry point
└── src/
    ├── types.ts               # All type definitions
    ├── parallel-research-tool.ts  # MapReduce tool registration
    ├── parallel-delegate-tool.ts  # Delegation tool registration
    ├── orchestrator.ts         # Core fan-out/collect engine
    ├── concurrency.ts          # Semaphore-based concurrency pool
    ├── prompt-templates.ts     # Sub-agent prompt builders
    ├── schema-validator.ts     # JSON Schema validation + parsing
    └── progress.ts             # Progress reporting helpers
```

---

## Plugin Manifest (`openclaw.plugin.json`)

```json
{
  "id": "parallel-research",
  "activation": { "onStartup": true },
  "name": "Parallel Research",
  "description": "MapReduce-style parallel research and heterogeneous delegation. Spawns multiple sub-agents to process tasks concurrently, then consolidates results.",
  "contracts": {
    "tools": ["parallel_research", "parallel_delegate"]
  },
  "toolMetadata": {
    "parallel_research": { "optional": true },
    "parallel_delegate": { "optional": true }
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "maxConcurrency": {
        "type": "number",
        "description": "Max parallel sub-agents per tool invocation. Default 5.",
        "minimum": 1,
        "maximum": 20
      },
      "defaultTimeoutSeconds": {
        "type": "number",
        "description": "Default per-task timeout in seconds. Default 120.",
        "minimum": 10,
        "maximum": 600
      },
      "maxInputs": {
        "type": "number",
        "description": "Max inputs per parallel_research call. Default 50.",
        "minimum": 1,
        "maximum": 200
      },
      "maxRetries": {
        "type": "number",
        "description": "Max retries per failed task. Default 1.",
        "minimum": 0,
        "maximum": 3
      },
      "defaultModel": {
        "type": "string",
        "description": "Model override for sub-agent tasks. Uses parent model if unset."
      },
      "defaultThinking": {
        "type": "string",
        "description": "Thinking level for sub-agent tasks."
      }
    }
  }
}
```

---

## Type Definitions (`src/types.ts`)

```typescript
// ── Output Schema (what the parent agent defines) ──
export type OutputSchemaField = {
  name: string;                                       // snake_case field name
  type: "string" | "number" | "boolean" | "array" | "object";
  description?: string;                               // what this field contains
  format?: string;                                    // exact format spec, e.g. "USD", "YYYY-MM-DD"
  required?: boolean;                                 // default true
};

export type OutputSchema = {
  fields: OutputSchemaField[];
};

// ── Task Tracking ──
export type TaskState = "queued" | "running" | "completed" | "failed" | "retrying";

export type TaskItem = {
  id: string;
  index: number;
  input: unknown;                                     // the {{input}} value for this task
  state: TaskState;
  result?: unknown;                                   // parsed JSON output
  error?: string;
  attempts: number;                                   // how many times this task has been attempted
  startedAt?: number;
  endedAt?: number;
};

// ── Consolidated Results ──
export type ResearchResult = {
  status: "ok" | "partial" | "failed";                // ok=all succeeded, partial=some failed, failed=all failed
  completed: number;
  failed: number;
  total: number;
  results: Array<{
    index: number;
    input: unknown;
    output: unknown;
    status: "ok" | "error";
    error?: string;
  }>;
  elapsedMs: number;
};

// ── Delegate Results ──
export type DelegateResult = {
  status: "ok" | "partial" | "failed";
  completed: number;
  failed: number;
  total: number;
  subtasks: Array<{
    index: number;
    label?: string;
    task: string;
    result?: string;                                  // the sub-agent's final text output
    status: "ok" | "error";
    error?: string;
  }>;
  elapsedMs: number;
};

// ── Plugin Config ──
export type ParallelResearchConfig = {
  maxConcurrency?: number;
  defaultTimeoutSeconds?: number;
  maxInputs?: number;
  maxRetries?: number;
  defaultModel?: string;
  defaultThinking?: string;
};
```

---

## Tool #1: `parallel_research` (MapReduce Fan-Out)

### What the Agent Sees

The parent agent calls this tool when it needs to apply the same research template to many inputs in parallel:

```
parallel_research({
  inputs: ["Apple Inc", "Google", "Microsoft", "Meta", "Amazon"],
  prompt: "Research the company {{input}}. Return its founding year, headquarters city, current CEO, and annual revenue in USD.",
  outputSchema: {
    fields: [
      { name: "founded", type: "number", description: "Year the company was founded" },
      { name: "hq_city", type: "string", description: "Headquarters city" },
      { name: "ceo", type: "string", description: "Current CEO name" },
      { name: "revenue_usd", type: "number", description: "Most recent annual revenue", format: "billions USD, 1 decimal" }
    ]
  },
  maxConcurrency: 5,
  timeoutSeconds: 60
})
```

### Tool Schema (TypeBox)

```typescript
const ParallelResearchSchema = Type.Object({
  inputs: Type.Array(Type.Unknown(), {
    description:
      "Array of inputs to process in parallel. Each is substituted into the prompt via {{input}}. " +
      "Can be strings, numbers, objects, or any JSON-serializable value.",
    minItems: 1,
  }),
  prompt: Type.String({
    description:
      "Prompt template for each sub-agent. Use {{input}} for the current item, {{index}} for its 0-based position. " +
      'Example: "Research {{input}} and return {name, founded, industry, hq_city}."',
  }),
  outputSchema: Type.Optional(
    Type.Object({
      fields: Type.Array(
        Type.Object({
          name: Type.String({ description: "Field name in snake_case" }),
          type: Type.Union([
            Type.Literal("string"),
            Type.Literal("number"),
            Type.Literal("boolean"),
            Type.Literal("array"),
            Type.Literal("object"),
          ]),
          description: Type.Optional(Type.String()),
          format: Type.Optional(Type.String({
            description: 'Exact format requirement, e.g. "USD", "YYYY-MM-DD", "2 decimal places"',
          })),
          required: Type.Optional(Type.Boolean()),
        }),
      ),
    }, { description: "Schema for each sub-agent's JSON output. If provided, results are validated." }),
  ),
  label: Type.Optional(Type.String({ description: "Human-readable label for this batch." })),
  maxConcurrency: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 10, maximum: 600 })),
  model: Type.Optional(Type.String({ description: "Model override for sub-agents." })),
  thinking: Type.Optional(Type.String({ description: "Thinking level for sub-agents." })),
});
```

### What the Agent Gets Back

```json
{
  "status": "ok",
  "completed": 5,
  "failed": 0,
  "total": 5,
  "results": [
    {
      "index": 0,
      "input": "Apple Inc",
      "output": { "founded": 1976, "hq_city": "Cupertino", "ceo": "Tim Cook", "revenue_usd": 383.3 },
      "status": "ok"
    },
    {
      "index": 1,
      "input": "Google",
      "output": { "founded": 1998, "hq_city": "Mountain View", "ceo": "Sundar Pichai", "revenue_usd": 307.4 },
      "status": "ok"
    }
  ],
  "elapsedMs": 12450
}
```

---

## Tool #2: `parallel_delegate` (Heterogeneous Delegation)

### What the Agent Sees

The parent agent calls this when it has distinct, independent subtasks:

```
parallel_delegate({
  subtasks: [
    { task: "Research the current state of quantum computing. Focus on recent breakthroughs in error correction and practical applications.", label: "quantum-research" },
    { task: "Analyze the competitive landscape of AI code assistants. Compare features, pricing, and market share.", label: "ai-assistants" },
    { task: "Write a technical summary of WebAssembly's evolution and its impact on server-side computing.", label: "wasm-analysis" }
  ],
  timeoutSeconds: 180
})
```

### Tool Schema

```typescript
const ParallelDelegateSchema = Type.Object({
  subtasks: Type.Array(
    Type.Object({
      task: Type.String({ description: "Full task description for this sub-agent." }),
      label: Type.Optional(Type.String({ description: "Short label for tracking." })),
    }),
    { description: "Array of distinct subtasks to delegate in parallel.", minItems: 1, maxItems: 20 },
  ),
  label: Type.Optional(Type.String({ description: "Batch label." })),
  maxConcurrency: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 10, maximum: 600 })),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
});
```

### What the Agent Gets Back

```json
{
  "status": "ok",
  "completed": 3,
  "failed": 0,
  "total": 3,
  "subtasks": [
    {
      "index": 0,
      "label": "quantum-research",
      "task": "Research the current state of quantum computing...",
      "result": "## Quantum Computing State of the Art (2026)\n\nThe field has seen...",
      "status": "ok"
    },
    {
      "index": 1,
      "label": "ai-assistants",
      "task": "Analyze the competitive landscape...",
      "result": "## AI Code Assistant Market Analysis\n\n...",
      "status": "ok"
    }
  ],
  "elapsedMs": 45000
}
```

---

## Prompt Engineering (Critical Section)

### MapReduce Sub-Agent Prompt

This is the most important design element. Each sub-agent receives this prompt:

```typescript
export function buildMapReducePrompt(params: {
  promptTemplate: string;
  input: unknown;
  index: number;
  outputSchema?: OutputSchema;
}): string {
  const inputStr = typeof params.input === "string"
    ? params.input
    : JSON.stringify(params.input, null, 2);

  // Substitute {{input}} and {{index}} in the template
  const taskPrompt = params.promptTemplate
    .replace(/\{\{input\}\}/g, inputStr)
    .replace(/\{\{index\}\}/g, String(params.index));

  const lines = [
    "You are a focused research worker processing a single item from a larger parallel research batch.",
    "",
    "## Rules",
    "1. Return ONLY valid JSON. No markdown fences, no commentary, no preamble.",
    "2. Follow the output schema exactly if one is provided.",
    "3. If you cannot find the requested information, return the schema with null/empty values rather than making up data.",
    "4. Do not call any tools. Do not ask questions. Do not write files.",
    "5. Be thorough but concise. Focus on factual accuracy.",
    "",
    "<task>",
    taskPrompt,
    "</task>",
    "",
    "<input>",
    inputStr,
    "</input>",
  ];

  if (params.outputSchema) {
    lines.push("", buildOutputSchemaSection(params.outputSchema));
  }

  lines.push(
    "",
    "<format_requirements>",
    "Return a single JSON object matching the output schema.",
    "Do not wrap in markdown code fences.",
    "Do not include any text before or after the JSON.",
    "When a field requires a specific format:",
    '- Perform conversions to match (e.g., convert EUR to USD if format says "USD")',
    '- Apply specified precision (e.g., round to 2 decimals if format says "2 decimal places")',
    "- Do NOT return raw data in its original format — always transform to match the requirement",
    "</format_requirements>",
  );

  return lines.join("\n");
}

function buildOutputSchemaSection(schema: OutputSchema): string {
  const formatted = schema.fields.map((field, i) => {
    const parts = [
      `${i + 1}. Name: ${field.name}`,
      `   Type: ${field.type}`,
      `   Description: ${field.description ?? field.name}`,
    ];
    if (field.format) {
      parts.push(`   Required Format: ${field.format}`);
    }
    return parts.join("\n");
  }).join("\n\n");

  return `<output_schema>\n${formatted}\n</output_schema>`;
}
```

**Why this prompt structure works:**
- The XML tags (`<task>`, `<input>`, `<output_schema>`, `<format_requirements>`) are boundary markers that models reliably parse across Claude, GPT, and Gemini.
- "Do not wrap in markdown fences" prevents the most common LLM failure mode for JSON output.
- The format requirements section (from Manus) handles unit conversions and precision — without this, sub-agents return raw data in whatever format the source provides.
- "Return null/empty rather than making up data" prevents hallucination in research tasks.

### Delegate Sub-Agent Prompt

```typescript
export function buildDelegatePrompt(params: {
  task: string;
  label?: string;
  index: number;
  total: number;
}): string {
  return [
    "You are an autonomous worker handling one subtask from a parallel delegation batch.",
    "",
    `## Your Assignment (${params.index + 1} of ${params.total}${params.label ? `, "${params.label}"` : ""})`,
    "",
    params.task,
    "",
    "## Rules",
    "1. Complete your assigned task fully. Use any tools available to you.",
    "2. Your final message is your deliverable — make it a complete, self-contained answer.",
    "3. Do not attempt to communicate with other subtasks or the parent agent.",
    "4. Do not start persistent processes, cron jobs, or background tasks.",
    "5. If you encounter an unrecoverable error, explain what failed and why.",
    "6. Be thorough but focused. Do not pursue tangential work.",
  ].join("\n");
}
```

---

## Orchestration Engine (`src/orchestrator.ts`)

### Implementation Strategy

The orchestrator uses OpenClaw's `api.runtime.agent.runEmbeddedPiAgent()` — the same API used by the existing `llm-task` extension. This is the correct approach because:

- **It runs in-process** (no gateway round-trips for spawn/wait/read/delete)
- **Clean isolation**: each run gets a temp workspace via `withTempWorkspace()`
- **Synchronous results**: the call resolves when the sub-agent finishes
- **Boundary compliant**: available from `openclaw/plugin-sdk/*`

Each concurrent sub-agent call is wrapped in a `withTempWorkspace` to avoid file conflicts.

### MapReduce Orchestrator

```typescript
import type { OpenClawPluginApi } from "../api.js";
import type { TaskItem, OutputSchema, ResearchResult, ParallelResearchConfig } from "./types.js";
import { ConcurrencyPool } from "./concurrency.js";
import { buildMapReducePrompt, buildJsonSchemaFromOutputSchema } from "./prompt-templates.js";
import { parseJson, validateOutputAgainstSchema } from "./schema-validator.js";

const DEFAULT_MAX_CONCURRENCY = 5;
const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_MAX_RETRIES = 1;
const MAX_RESULT_PAYLOAD_BYTES = 100_000;  // 100KB cap on total result JSON

export async function runParallelResearch(
  api: OpenClawPluginApi,
  params: {
    inputs: unknown[];
    prompt: string;
    outputSchema?: OutputSchema;
    label?: string;
    maxConcurrency?: number;
    timeoutSeconds?: number;
    model?: string;
    thinking?: string;
  },
  onProgress?: (completed: number, total: number, latest?: { index: number; status: string }) => void,
): Promise<ResearchResult> {
  const config = (api.pluginConfig ?? {}) as ParallelResearchConfig;
  const startedAt = Date.now();
  const concurrency = params.maxConcurrency ?? config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const timeoutMs = (params.timeoutSeconds ?? config.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;

  // Resolve model/provider (same pattern as llm-task)
  const { provider, model } = resolveModelConfig(api, params.model);

  // Resolve thinking level
  const thinkLevel = resolveThinkingLevel(api, params.thinking, provider, model);

  // Build JSON Schema for validation (if outputSchema provided)
  const jsonSchema = params.outputSchema
    ? buildJsonSchemaFromOutputSchema(params.outputSchema)
    : undefined;

  // Build task queue
  const tasks: TaskItem[] = params.inputs.map((input, index) => ({
    id: `pr-${index}`,
    index,
    input,
    state: "queued" as const,
    attempts: 0,
  }));

  // Execute with concurrency control
  const pool = new ConcurrencyPool(concurrency);
  const results: ResearchResult["results"] = [];
  let completedCount = 0;

  async function executeTask(task: TaskItem): Promise<void> {
    task.state = "running";
    task.startedAt = Date.now();
    task.attempts += 1;

    const prompt = buildMapReducePrompt({
      promptTemplate: params.prompt,
      input: task.input,
      index: task.index,
      outputSchema: params.outputSchema,
    });

    try {
      // Each task gets its own temp workspace to avoid file conflicts
      const result = await withTempWorkspace(
        { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "parallel-research-" },
        async ({ dir: tmpDir }) => {
          return api.runtime.agent.runEmbeddedPiAgent({
            sessionId: `pr-${Date.now()}-${task.index}`,
            sessionFile: path.join(tmpDir, "session.json"),
            workspaceDir: api.config?.agents?.defaults?.workspace ?? process.cwd(),
            config: api.config,
            prompt,
            timeoutMs,
            runId: `pr-${Date.now()}-${task.index}`,
            provider,
            model,
            thinkLevel,
            disableTools: true,  // headless JSON-only mode (like Manus's headless_mode)
          });
        },
      );

      // Extract text from payloads
      const text = collectText(
        typeof result === "object" && result !== null && "payloads" in result
          ? (result as { payloads?: Array<{ text?: string; isError?: boolean }> }).payloads
          : undefined,
      );

      if (!text) throw new Error("Sub-agent returned empty output");

      // Parse and validate
      const parsed = parseJson(text);
      if (jsonSchema) validateOutputAgainstSchema(parsed, jsonSchema);

      task.state = "completed";
      task.result = parsed;
      task.endedAt = Date.now();
      results.push({ index: task.index, input: task.input, output: parsed, status: "ok" });

    } catch (err) {
      task.endedAt = Date.now();
      const error = err instanceof Error ? err.message : String(err);

      // Auto-retry (matches Manus's "exactly 1 retry" pattern)
      if (task.attempts <= maxRetries) {
        task.state = "retrying";
        task.error = error;
        await pool.submit(() => executeTask(task));
        return;
      }

      task.state = "failed";
      task.error = error;
      results.push({ index: task.index, input: task.input, output: null, status: "error", error });
    }

    completedCount += 1;
    onProgress?.(completedCount, tasks.length, { index: task.index, status: task.state });
  }

  // Submit all tasks to the concurrency pool
  await Promise.all(tasks.map((task) => pool.submit(() => executeTask(task))));

  const failedCount = results.filter((r) => r.status === "error").length;

  return {
    status: failedCount === 0 ? "ok" : failedCount === tasks.length ? "failed" : "partial",
    completed: results.filter((r) => r.status === "ok").length,
    failed: failedCount,
    total: tasks.length,
    results: results.sort((a, b) => a.index - b.index),
    elapsedMs: Date.now() - startedAt,
  };
}
```

### Delegate Orchestrator

Same pattern but with `disableTools: false` and collecting text output instead of JSON:

```typescript
export async function runParallelDelegate(
  api: OpenClawPluginApi,
  params: {
    subtasks: Array<{ task: string; label?: string }>;
    label?: string;
    maxConcurrency?: number;
    timeoutSeconds?: number;
    model?: string;
    thinking?: string;
  },
  onProgress?: (completed: number, total: number) => void,
): Promise<DelegateResult> {
  // Similar structure to runParallelResearch but:
  // - Uses buildDelegatePrompt() instead of buildMapReducePrompt()
  // - Sets disableTools: false (sub-agents get full tool access)
  // - Collects text output, not JSON
  // - No schema validation
  // - Sub-agents can use shell, file, search, browser tools
}
```

---

## Concurrency Control (`src/concurrency.ts`)

```typescript
// Semaphore-based concurrency pool
// Limits how many sub-agents run simultaneously
export class ConcurrencyPool {
  private active = 0;
  private waiting: Array<{ resolve: () => void }> = [];

  constructor(private readonly limit: number) {}

  async submit<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    // Wait for a slot to open
    await new Promise<void>((resolve) => {
      this.waiting.push({ resolve });
    });
    this.active++;
  }

  private release(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) next.resolve();
  }
}
```

**Concurrency limit resolution order:**
1. Tool-call parameter `maxConcurrency` (per-invocation override)
2. Plugin config `plugins.parallel-research.maxConcurrency`
3. Default: 5

This is independent of OpenClaw's `DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT` (also 5) because embedded agent runs are in-process — they don't count as gateway session spawns.

---

## Schema Validation (`src/schema-validator.ts`)

```typescript
import Ajv from "ajv";

const AjvCtor = Ajv as unknown as typeof import("ajv").default;

// Strip markdown code fences (most common LLM failure mode for JSON output)
export function stripCodeFences(s: string): string {
  const trimmed = s.trim();
  const m = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (m) return (m[1] ?? "").trim();
  return trimmed;
}

export function parseJson(text: string): unknown {
  const raw = stripCodeFences(text);
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Sub-agent returned invalid JSON: ${raw.slice(0, 200)}`);
  }
}

export function validateOutputAgainstSchema(
  data: unknown,
  schema: Record<string, unknown>,
): void {
  const ajv = new AjvCtor({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  if (!validate(data)) {
    const errors = validate.errors
      ?.map((e) => `${e.instancePath || "<root>"} ${e.message || "invalid"}`)
      .join("; ") ?? "validation failed";
    throw new Error(`Output does not match schema: ${errors}`);
  }
}

export function buildJsonSchemaFromOutputSchema(
  schema: OutputSchema,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const field of schema.fields) {
    properties[field.name] = {
      type: field.type,
      ...(field.description ? { description: field.description } : {}),
    };
    if (field.required !== false) required.push(field.name);
  }
  return {
    type: "object",
    properties,
    required: required.length > 0 ? required : undefined,
    additionalProperties: false,
  };
}
```

---

## Model/Provider Resolution

Follows the exact same pattern as `llm-task` (`extensions/llm-task/src/llm-task-tool.ts:111-144`):

```typescript
function resolveModelConfig(api: OpenClawPluginApi, overrideModel?: string) {
  const config = (api.pluginConfig ?? {}) as ParallelResearchConfig;
  const defaultsModel = api.config?.agents?.defaults?.model;
  const primary = typeof defaultsModel === "string"
    ? defaultsModel
    : typeof defaultsModel === "object" && defaultsModel !== null
      ? (defaultsModel as { primary?: string }).primary
      : undefined;

  const primaryProvider = typeof primary === "string" ? primary.split("/")[0] : undefined;
  const primaryModel = typeof primary === "string" ? primary.split("/").slice(1).join("/") : undefined;

  const provider =
    (overrideModel?.includes("/") ? overrideModel.split("/")[0] : undefined) ??
    (config.defaultModel?.includes("/") ? config.defaultModel.split("/")[0] : undefined) ??
    primaryProvider;

  const rawModel =
    (overrideModel?.includes("/") ? overrideModel.split("/").slice(1).join("/") : overrideModel) ??
    (config.defaultModel?.includes("/") ? config.defaultModel.split("/").slice(1).join("/") : config.defaultModel) ??
    primaryModel;

  // Strip duplicate provider prefix
  const model = provider && rawModel?.startsWith(`${provider}/`)
    ? rawModel.slice(provider.length + 1)
    : rawModel;

  return { provider, model };
}
```

---

## Plugin Entry Point (`index.ts`)

```typescript
import { definePluginEntry, type AnyAgentTool, type OpenClawPluginApi } from "./api.js";
import { createParallelResearchTool } from "./src/parallel-research-tool.js";
import { createParallelDelegateTool } from "./src/parallel-delegate-tool.js";

export default definePluginEntry({
  id: "parallel-research",
  name: "Parallel Research",
  description: "MapReduce-style parallel research and heterogeneous delegation tools",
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
```

---

## SDK Boundary (`api.ts`)

```typescript
export {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";

export {
  resolvePreferredOpenClawTmpDir,
  withTempWorkspace,
} from "openclaw/plugin-sdk/temp-path";
```

---

## Error Handling Strategy

| Failure Mode | Handling | Manus Precedent |
|---|---|---|
| Empty LLM output | Retry once, then mark failed | Same |
| Invalid JSON | Strip code fences, retry once | Same |
| Schema validation failure | Retry once (LLM may self-correct) | Same |
| Timeout | Mark failed, no retry | Same |
| All tasks fail | Return `status: "failed"` | Manus sets `status: 'error'` |
| Partial failure | Return `status: "partial"` with both ok and error results | Manus returns all results + counts |
| Too many inputs | Reject before starting | Manus caps at 2000 |

---

## Configuration (in OpenClaw config)

```yaml
plugins:
  parallel-research:
    maxConcurrency: 5            # max parallel sub-agents (1-20)
    defaultTimeoutSeconds: 120   # per-task timeout (10-600)
    maxInputs: 50                # max inputs per parallel_research call (1-200)
    maxRetries: 1                # retries per failed task (0-3)
    defaultModel: null           # uses parent agent's model if unset
    defaultThinking: null        # uses parent agent's thinking if unset
```

---

## Data Flow Diagram

```
User: "Research these 10 companies"
         │
         ▼
    Parent Agent
    decides to use parallel_research
         │
         ▼
parallel_research({
  inputs: ["Apple", "Google", ...],
  prompt: "Research {{input}}...",
  outputSchema: { fields: [...] }
})
         │
         ▼
  ┌─ Orchestrator ─────────────────────────┐
  │                                         │
  │  ConcurrencyPool (limit: 5)            │
  │  ┌──────┐ ┌──────┐ ┌──────┐           │
  │  │Task 0│ │Task 1│ │Task 2│  ...       │
  │  └──┬───┘ └──┬───┘ └──┬───┘           │
  │     │        │        │                │
  │     ▼        ▼        ▼                │
  │  withTempWorkspace() for each          │
  │     │        │        │                │
  │     ▼        ▼        ▼                │
  │  runEmbeddedPiAgent(                   │
  │    prompt: rendered template,          │
  │    disableTools: true                  │
  │  )                                     │
  │     │        │        │                │
  │     ▼        ▼        ▼                │
  │  Parse JSON → Validate Schema          │
  │     │        │        │                │
  │     ▼        ▼        ▼                │
  │  ┌──────────────────────┐              │
  │  │   Result Collector    │              │
  │  │   Sort by index       │              │
  │  │   Compute stats       │              │
  │  └──────────────────────┘              │
  └─────────────┬──────────────────────────┘
                │
                ▼
    Return consolidated ResearchResult
    to parent agent context
                │
                ▼
    Parent Agent synthesizes
    final answer from results
```

---

## Implementation Sequence

1. **Phase 1 — Scaffold**: Create `extensions/parallel-research/` with `package.json`, `tsconfig.json`, `openclaw.plugin.json`, `api.ts`, `index.ts`. Run `pnpm install` and `pnpm build` to verify.

2. **Phase 2 — Core Infrastructure**: Implement `src/types.ts`, `src/concurrency.ts`, `src/schema-validator.ts`, `src/prompt-templates.ts`.

3. **Phase 3 — MapReduce Tool**: Implement `src/orchestrator.ts` (the `runParallelResearch` function), `src/parallel-research-tool.ts`. Write `src/parallel-research-tool.test.ts`.

4. **Phase 4 — Delegate Tool**: Add `runParallelDelegate` to orchestrator, implement `src/parallel-delegate-tool.ts`. Write test.

5. **Phase 5 — Integration Test**: Register both tools in `index.ts`. Run `pnpm build`, `pnpm check:changed`.

---

## Verification Plan

1. **Build**: `pnpm build` — verify no boundary violations, no core imports.
2. **Type check**: `pnpm tsgo` — verify all types resolve.
3. **Unit tests**: `pnpm test extensions/parallel-research` — test concurrency pool, schema validation, prompt rendering, JSON parsing.
4. **Integration test**: Start OpenClaw gateway, send a `parallel_research` tool call via a channel, verify sub-agents spawn and results consolidate.
5. **Edge cases**: Empty inputs (rejected), single input (works), all tasks fail (returns `status: "failed"`), partial failure (returns `status: "partial"`), timeout (individual tasks timeout gracefully).

---

## Key Design Decisions and Trade-offs

### Why `runEmbeddedPiAgent` instead of `spawnAcpDirect`?

**Trade-off: simplicity + speed vs. session persistence + UI visibility.**

`runEmbeddedPiAgent` runs in-process, returns synchronously, needs no gateway round-trips, and provides clean workspace isolation. It's perfect for "fire 50 research tasks and collect results" where you want the tool call to block until everything is done.

`spawnAcpDirect` creates visible gateway sessions that show up in the UI, can be paused/resumed, and support full ACP protocol features. But it requires complex lifecycle management (spawn → wait → read messages → delete) and has built-in depth/child limits that would interfere with high-parallelism research.

We chose `runEmbeddedPiAgent` because the parallel research use case is fundamentally "batch processing" — the parent agent doesn't need to interact with sub-agents mid-flight, and results should flow back as a single consolidated response.

### Why 5 concurrent sub-agents by default?

Memory and API rate limits. Each embedded agent loads a model context. At 5 concurrent, a typical research batch of 20 items completes in 4 rounds of parallel execution. Users on powerful machines with high API rate limits can increase to 10-20 via config.

### Why return results inline instead of writing CSV/JSON files?

Manus writes results to the sandbox filesystem because its sub-agents run in Docker containers with isolated filesystems. OpenClaw runs on the user's machine — there's no sandbox to write to. Returning results as structured JSON in the tool response is more natural for OpenClaw's architecture and keeps everything in the agent's context window for immediate synthesis.

For very large result sets (>100KB of JSON), the tool should write results to a temp file and return the path instead. This is a future enhancement if needed.

---

## Critical Files to Reference During Implementation

| File | Why |
|---|---|
| `extensions/llm-task/src/llm-task-tool.ts` | Reference implementation for `runEmbeddedPiAgent` usage, model resolution, schema validation |
| `extensions/llm-task/openclaw.plugin.json` | Plugin manifest pattern |
| `extensions/llm-task/api.ts` | SDK boundary re-exports pattern |
| `src/plugin-sdk/plugin-entry.ts` | `definePluginEntry` type |
| `src/plugins/runtime/types-core.ts` | `PluginRuntimeCore` type with `agent.runEmbeddedPiAgent` signature |
| `src/agents/subagent-system-prompt.ts` | Existing sub-agent prompt patterns |
