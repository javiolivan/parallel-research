// ── Output Schema ──
// Defines the structure each sub-agent must return.
// The parent agent provides this when calling parallel_research,
// and each sub-agent's JSON output is validated against it.

export type OutputSchemaField = {
  name: string; // snake_case field name, e.g. "revenue_usd"
  type: "string" | "number" | "boolean" | "array" | "object";
  description?: string; // what this field contains
  format?: string; // exact format spec, e.g. "USD", "YYYY-MM-DD", "2 decimal places"
  required?: boolean; // defaults to true if omitted
};

export type OutputSchema = {
  fields: OutputSchemaField[];
};

// ── Task State Machine ──
// Each task moves through: queued → running → completed|failed
// Failed tasks may go: failed → retrying → running → completed|failed

export type TaskState = "queued" | "running" | "completed" | "failed" | "retrying";

export type TaskItem = {
  id: string;
  index: number;
  input: unknown; // the value substituted into {{input}}
  state: TaskState;
  result?: unknown; // parsed JSON output on success
  error?: string; // error message on failure
  attempts: number; // how many times this task has been attempted
  startedAt?: number;
  endedAt?: number;
};

// ── MapReduce Results ──
// Returned by the parallel_research tool to the parent agent.

export type ResearchResult = {
  status: "ok" | "partial" | "failed"; // ok = all succeeded, partial = some failed, failed = all failed
  completed: number;
  failed: number;
  total: number;
  results: Array<{
    index: number;
    input: unknown;
    output: unknown; // parsed JSON from the sub-agent
    status: "ok" | "error";
    error?: string;
  }>;
  elapsedMs: number;
};

// ── Delegate Results ──
// Returned by the parallel_delegate tool.

export type DelegateResult = {
  status: "ok" | "partial" | "failed";
  completed: number;
  failed: number;
  total: number;
  subtasks: Array<{
    index: number;
    label?: string;
    task: string;
    result?: string; // the sub-agent's final text output
    status: "ok" | "error";
    error?: string;
  }>;
  elapsedMs: number;
};

// ── Plugin Config ──
// Configurable under `plugins.parallel-research` in OpenClaw config.

export type ParallelResearchConfig = {
  maxConcurrency?: number; // max parallel sub-agents (default 5)
  defaultTimeoutSeconds?: number; // per-task timeout (default 120)
  maxInputs?: number; // max inputs per call (default 50)
  maxRetries?: number; // retries per failed task (default 1)
  defaultModel?: string; // model override for sub-agents
  defaultThinking?: string; // thinking level for sub-agents
};
