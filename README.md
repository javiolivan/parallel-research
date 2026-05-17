# Parallel Research — OpenClaw Extension

MapReduce-style parallel research and heterogeneous delegation for [OpenClaw](https://github.com/openclaw/openclaw).

## What It Does

This extension adds two tools to your OpenClaw agent:

- **`parallel_research`** — Fan-out: apply the same prompt template to many inputs in parallel. Each sub-agent returns structured JSON, validated against an optional schema. Think `Pool.map()` in Python.

- **`parallel_delegate`** — Delegation: give each sub-agent a different task. Each runs independently with full tool access and returns free-form text.

## Architecture

Reverse-engineered from [Manus AI](https://manus.im)'s production parallel research system (MapReduceExecutor, CoordHandler, WideResearchExtractor). See [SPEC.md](./SPEC.md) for the full specification with architectural decisions, Manus source analysis, and implementation details.

### Key Patterns from Manus

1. **Headless sub-agents** — MapReduce sub-agents run with `disableTools: true`. No conversation, no planning — just structured JSON output. This is critical for speed and reliability.

2. **Schema-driven output** — The parent defines typed output fields with format specs. Sub-agents MUST return matching data, enabling automatic validation.

3. **XML-tagged prompts** — `<task>`, `<input>`, `<output_schema>`, `<format_requirements>` tags are boundary markers that models reliably parse across Claude, GPT, and Gemini.

4. **Auto-retry** — Exactly 1 retry per failed task. Not zero (too brittle for LLM work), not unlimited (prevents runaway costs).

5. **Concurrency control** — Semaphore-based pool limits parallel sub-agents. Default 5, configurable up to 20.

## Installation

Copy this directory into your OpenClaw extensions folder:

```bash
cp -r parallel-research /path/to/openclaw/extensions/parallel-research
cd /path/to/openclaw
pnpm install
pnpm build
```

## Configuration

In your OpenClaw config:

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

## Examples

### parallel_research

Research 5 companies in parallel, returning structured data:

```
parallel_research({
  inputs: ["Apple Inc", "Google", "Microsoft", "Meta", "Amazon"],
  prompt: "Research {{input}}. Return its founding year, HQ city, CEO, and annual revenue.",
  outputSchema: {
    fields: [
      { name: "founded", type: "number", description: "Year founded" },
      { name: "hq_city", type: "string", description: "Headquarters city" },
      { name: "ceo", type: "string", description: "Current CEO" },
      { name: "revenue_usd", type: "number", format: "billions USD, 1 decimal" }
    ]
  }
})
```

Returns:
```json
{
  "status": "ok",
  "completed": 5,
  "total": 5,
  "results": [
    { "index": 0, "input": "Apple Inc", "output": { "founded": 1976, "hq_city": "Cupertino", "ceo": "Tim Cook", "revenue_usd": 383.3 }, "status": "ok" },
    ...
  ]
}
```

### parallel_delegate

Delegate three different research tasks:

```
parallel_delegate({
  subtasks: [
    { task: "Research the current state of quantum computing error correction.", label: "quantum" },
    { task: "Analyze the AI code assistant competitive landscape.", label: "ai-tools" },
    { task: "Summarize WebAssembly's impact on server-side computing.", label: "wasm" }
  ]
})
```

## File Structure

```
parallel-research/
├── openclaw.plugin.json          # Plugin manifest
├── package.json                  # Dependencies (ajv, typebox)
├── api.ts                        # SDK boundary re-exports
├── index.ts                      # Plugin entry point
├── SPEC.md                       # Full specification (give to AI agents)
└── src/
    ├── types.ts                  # All type definitions
    ├── orchestrator.ts           # Core fan-out/collect engine
    ├── concurrency.ts            # Semaphore-based pool
    ├── prompt-templates.ts       # Sub-agent prompt builders
    ├── schema-validator.ts       # JSON Schema validation + parsing
    ├── parallel-research-tool.ts # MapReduce tool registration
    ├── parallel-delegate-tool.ts # Delegation tool registration
    └── *.test.ts                 # Tests for each module
```

## How It Works Under the Hood

Both tools use OpenClaw's `runEmbeddedPiAgent()` API (the same mechanism as the built-in `llm-task` extension). Each sub-agent runs in-process with its own temp workspace — no gateway sessions, no ACP overhead.

```
parallel_research call
  → Build task queue
  → ConcurrencyPool dispatches up to N tasks
  → Each task:
      → withTempWorkspace() for isolation
      → runEmbeddedPiAgent(prompt, disableTools=true)
      → Parse JSON → Validate against schema
      → On failure: retry once, then mark failed
  → Collect all results, sort by index
  → Return consolidated ResearchResult
```

## License

MIT
