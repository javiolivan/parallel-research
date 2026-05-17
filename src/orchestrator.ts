import path from "node:path";
import { resolvePreferredOpenClawTmpDir, withTempWorkspace, type OpenClawPluginApi } from "../api.js";
import { ConcurrencyPool } from "./concurrency.js";
import { buildDelegatePrompt, buildMapReducePrompt } from "./prompt-templates.js";
import {
  buildJsonSchemaFromOutputSchema,
  parseJson,
  stripCodeFences,
  validateOutputAgainstSchema,
} from "./schema-validator.js";
import type {
  DelegateResult,
  OutputSchema,
  ParallelResearchConfig,
  ResearchResult,
  TaskItem,
} from "./types.js";

const DEFAULT_MAX_CONCURRENCY = 5;
const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_MAX_RETRIES = 1;

// ── Model/Provider Resolution ──
// Follows the exact same pattern as llm-task (extensions/llm-task/src/llm-task-tool.ts:111-144).
// Resolution order: per-call override → plugin config → agents.defaults.model.

function resolveModelConfig(
  api: OpenClawPluginApi,
  overrideModel?: string,
): { provider: string | undefined; model: string | undefined } {
  const config = (api.pluginConfig ?? {}) as ParallelResearchConfig;

  // Read the global default model from OpenClaw config
  const defaultsModel = api.config?.agents?.defaults?.model;
  const primary =
    typeof defaultsModel === "string"
      ? defaultsModel
      : typeof defaultsModel === "object" && defaultsModel !== null
        ? (defaultsModel as { primary?: string }).primary
        : undefined;

  const primaryProvider = typeof primary === "string" ? primary.split("/")[0] : undefined;
  const primaryModel = typeof primary === "string" ? primary.split("/").slice(1).join("/") : undefined;

  // Resolve provider: override → plugin config → global default
  const provider =
    (overrideModel?.includes("/") ? overrideModel.split("/")[0] : undefined) ??
    (config.defaultModel?.includes("/") ? config.defaultModel.split("/")[0] : undefined) ??
    primaryProvider;

  // Resolve model: override → plugin config → global default
  const rawModel =
    (overrideModel?.includes("/") ? overrideModel.split("/").slice(1).join("/") : overrideModel) ??
    (config.defaultModel?.includes("/")
      ? config.defaultModel.split("/").slice(1).join("/")
      : config.defaultModel) ??
    primaryModel;

  // Strip duplicate provider prefix (e.g. "anthropic/anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
  const model =
    provider && rawModel?.startsWith(`${provider}/`) ? rawModel.slice(provider.length + 1) : rawModel;

  return { provider, model };
}

// ── Thinking Level Resolution ──
// Validates the thinking level against the model's supported levels.

function resolveThinkingLevel(
  api: OpenClawPluginApi,
  thinkingRaw: string | undefined,
  provider: string | undefined,
  model: string | undefined,
): ReturnType<OpenClawPluginApi["runtime"]["agent"]["normalizeThinkingLevel"]> {
  if (!thinkingRaw) return undefined;
  if (!provider || !model) return undefined;

  const thinkingPolicy = api.runtime.agent.resolveThinkingPolicy({ provider, model });
  const thinkLevel = api.runtime.agent.normalizeThinkingLevel(thinkingRaw);

  if (!thinkLevel) {
    const levels = thinkingPolicy.levels.map((l) => l.label).join(", ");
    throw new Error(`Invalid thinking level "${thinkingRaw}". Use one of: ${levels}.`);
  }

  if (!thinkingPolicy.levels.some((entry) => entry.id === thinkLevel)) {
    const levels = thinkingPolicy.levels.map((l) => l.label).join(", ");
    throw new Error(
      `Thinking level "${thinkLevel}" is not supported for ${provider}/${model}. Use one of: ${levels}.`,
    );
  }

  return thinkLevel;
}

// ── Text Extraction ──
// Extracts non-error text from runEmbeddedPiAgent payloads.
// Same helper as llm-task.

function collectText(payloads: Array<{ text?: string; isError?: boolean }> | undefined): string {
  const texts = (payloads ?? [])
    .filter((p) => !p.isError && typeof p.text === "string")
    .map((p) => p.text ?? "");
  return texts.join("\n").trim();
}

// ── MapReduce Orchestrator ──
//
// Fan-out: same prompt template applied to N inputs in parallel.
// Each sub-agent runs in headless mode (disableTools: true) and returns JSON.
//
// Key design decisions (from studying Manus's MapReduceExecutor):
// - Each task gets its own temp workspace via withTempWorkspace() to avoid file conflicts
// - Auto-retry exactly once per failed task (not zero = too brittle, not unlimited = runaway costs)
// - Concurrency is limited by a semaphore pool, not by OpenClaw's subagent depth limits
// - Results are collected inline, not written to files (OpenClaw has no sandbox filesystem)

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
  const timeoutMs =
    (params.timeoutSeconds ?? config.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;

  const { provider, model } = resolveModelConfig(api, params.model);
  if (!provider || !model) {
    throw new Error(
      `provider/model could not be resolved (provider=${provider ?? ""}, model=${model ?? ""}). ` +
        "Set a default model in OpenClaw config or pass model= to the tool.",
    );
  }

  const thinkLevel = resolveThinkingLevel(api, params.thinking, provider, model);

  // Build JSON Schema for validation (if outputSchema provided)
  const jsonSchema = params.outputSchema
    ? buildJsonSchemaFromOutputSchema(params.outputSchema)
    : undefined;

  // Build task queue — all start as "queued"
  const tasks: TaskItem[] = params.inputs.map((input, index) => ({
    id: `pr-${index}`,
    index,
    input,
    state: "queued" as const,
    attempts: 0,
  }));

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
      const agentResult = await withTempWorkspace(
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
            disableTools: true, // headless JSON-only mode — matches Manus's <headless_mode>
          });
        },
      );

      // Extract text from the agent's response payloads
      const text = collectText(
        typeof agentResult === "object" && agentResult !== null && "payloads" in agentResult
          ? (agentResult as { payloads?: Array<{ text?: string; isError?: boolean }> }).payloads
          : undefined,
      );

      if (!text) throw new Error("Sub-agent returned empty output");

      const parsed = parseJson(text);
      if (jsonSchema) validateOutputAgainstSchema(parsed, jsonSchema);

      task.state = "completed";
      task.result = parsed;
      task.endedAt = Date.now();
      results.push({ index: task.index, input: task.input, output: parsed, status: "ok" });
    } catch (err) {
      task.endedAt = Date.now();
      const error = err instanceof Error ? err.message : String(err);

      // Auto-retry: exactly 1 retry per failed task (Manus pattern)
      // Retries go back into the pool queue — they don't bypass concurrency limits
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

  // Submit all tasks to the concurrency pool.
  // Promise.all waits for all tasks (including retries) to settle.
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

// ── Delegate Orchestrator ──
//
// Heterogeneous delegation: each sub-agent gets a different task description
// and returns free-form text. Sub-agents get full tool access.
//
// This maps to Manus's Coordinator/CoordHandler pattern, but simplified:
// instead of creating visible sessions with signals and expectations,
// we use in-process embedded agents that block until completion.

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
  onProgress?: (completed: number, total: number, latest?: { index: number; status: string }) => void,
): Promise<DelegateResult> {
  const config = (api.pluginConfig ?? {}) as ParallelResearchConfig;
  const startedAt = Date.now();
  const concurrency = params.maxConcurrency ?? config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const timeoutMs =
    (params.timeoutSeconds ?? config.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;

  const { provider, model } = resolveModelConfig(api, params.model);
  if (!provider || !model) {
    throw new Error(
      `provider/model could not be resolved (provider=${provider ?? ""}, model=${model ?? ""}). ` +
        "Set a default model in OpenClaw config or pass model= to the tool.",
    );
  }

  const thinkLevel = resolveThinkingLevel(api, params.thinking, provider, model);
  const total = params.subtasks.length;
  const pool = new ConcurrencyPool(concurrency);
  const results: DelegateResult["subtasks"] = [];
  let completedCount = 0;

  async function executeSubtask(
    subtask: { task: string; label?: string },
    index: number,
    attempts: number,
  ): Promise<void> {
    const prompt = buildDelegatePrompt({
      task: subtask.task,
      label: subtask.label,
      index,
      total,
    });

    try {
      const agentResult = await withTempWorkspace(
        { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "parallel-delegate-" },
        async ({ dir: tmpDir }) => {
          return api.runtime.agent.runEmbeddedPiAgent({
            sessionId: `pd-${Date.now()}-${index}`,
            sessionFile: path.join(tmpDir, "session.json"),
            workspaceDir: api.config?.agents?.defaults?.workspace ?? process.cwd(),
            config: api.config,
            prompt,
            timeoutMs,
            runId: `pd-${Date.now()}-${index}`,
            provider,
            model,
            thinkLevel,
            disableTools: false, // delegate sub-agents get full tool access
          });
        },
      );

      const text = collectText(
        typeof agentResult === "object" && agentResult !== null && "payloads" in agentResult
          ? (agentResult as { payloads?: Array<{ text?: string; isError?: boolean }> }).payloads
          : undefined,
      );

      if (!text) throw new Error("Sub-agent returned empty output");

      results.push({
        index,
        label: subtask.label,
        task: subtask.task,
        result: text,
        status: "ok",
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);

      if (attempts < maxRetries) {
        await pool.submit(() => executeSubtask(subtask, index, attempts + 1));
        return;
      }

      results.push({
        index,
        label: subtask.label,
        task: subtask.task,
        status: "error",
        error,
      });
    }

    completedCount += 1;
    onProgress?.(completedCount, total, { index, status: "completed" });
  }

  await Promise.all(
    params.subtasks.map((subtask, index) =>
      pool.submit(() => executeSubtask(subtask, index, 0)),
    ),
  );

  const failedCount = results.filter((r) => r.status === "error").length;

  return {
    status: failedCount === 0 ? "ok" : failedCount === total ? "failed" : "partial",
    completed: results.filter((r) => r.status === "ok").length,
    failed: failedCount,
    total,
    subtasks: results.sort((a, b) => a.index - b.index),
    elapsedMs: Date.now() - startedAt,
  };
}
