import type { OutputSchema } from "./types.js";

// ── MapReduce Sub-Agent Prompt ──
//
// This is the most critical piece of the system. Each sub-agent receives
// this prompt and must return pure JSON matching the output schema.
//
// The prompt structure is derived from Manus AI's production prompts:
// - XML tags (<task>, <input>, <output_schema>, <format_requirements>) are
//   boundary markers that models reliably parse across Claude, GPT, and Gemini
// - "Do not wrap in markdown fences" prevents the #1 LLM failure mode for JSON
// - The format_requirements section handles unit conversions and precision —
//   without it, sub-agents return raw data in whatever format the source provides
// - "Return null/empty rather than making up data" prevents hallucination

export function buildMapReducePrompt(params: {
  promptTemplate: string;
  input: unknown;
  index: number;
  outputSchema?: OutputSchema;
}): string {
  const inputStr =
    typeof params.input === "string"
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
    lines.push("", formatOutputSchemaSection(params.outputSchema));
  }

  lines.push(
    "",
    "<format_requirements>",
    "Return a single JSON object matching the output schema.",
    "Do not wrap in markdown code fences.",
    "Do not include any text before or after the JSON.",
    "When a field requires a specific format:",
    '- Perform conversions to match (e.g., convert EUR to USD if format says "USD")',
    '- Transform data to match the exact pattern (e.g., convert "2025-09-25" to "Sep/25" if format says "MMM/YY")',
    '- Apply specified precision (e.g., round to 2 decimals if format says "2 decimal places")',
    "- Do NOT return raw data in its original format — always transform to match the requirement",
    "</format_requirements>",
  );

  return lines.join("\n");
}

// ── Output Schema Formatting ──
// Renders the output schema in a numbered, human-readable format
// that LLMs parse more reliably than raw JSON Schema.
// This matches Manus's MapReduceHelpers.formatOutputSchema pattern.

function formatOutputSchemaSection(schema: OutputSchema): string {
  const formatted = schema.fields
    .map((field, i) => {
      const parts = [
        `${i + 1}. Name: ${field.name}`,
        `   Type: ${field.type}`,
        `   Description: ${field.description ?? field.name}`,
      ];
      if (field.format) {
        parts.push(`   Required Format: ${field.format}`);
      }
      return parts.join("\n");
    })
    .join("\n\n");

  return `<output_schema>\n${formatted}\n</output_schema>`;
}

// ── Delegate Sub-Agent Prompt ──
//
// Used for parallel_delegate, where each sub-agent gets a different task
// and returns free-form text (not structured JSON).
// Sub-agents get full tool access (shell, file, search, browser).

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
    "",
    "## Output",
    "When complete, write your final answer as a clear, structured response.",
    "Include:",
    "- What you found or accomplished",
    "- Key data, evidence, or results",
    "- Any caveats or limitations",
  ].join("\n");
}
