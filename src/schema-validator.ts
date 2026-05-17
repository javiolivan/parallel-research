import Ajv from "ajv";
import type { OutputSchema } from "./types.js";

// Ajv import workaround — same pattern as llm-task
const AjvCtor = Ajv as unknown as typeof import("ajv").default;

// ── Code Fence Stripping ──
// The most common LLM failure mode for JSON output is wrapping it in
// markdown code fences. We strip them before parsing.

export function stripCodeFences(s: string): string {
  const trimmed = s.trim();
  const m = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (m) return (m[1] ?? "").trim();
  return trimmed;
}

// ── JSON Parsing ──
// Strips fences, then parses. Returns the parsed value or throws
// with a truncated preview of the bad output for debugging.

export function parseJson(text: string): unknown {
  const raw = stripCodeFences(text);
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Sub-agent returned invalid JSON: ${raw.slice(0, 200)}`);
  }
}

// ── Schema Validation ──
// Validates parsed JSON against a JSON Schema object using Ajv.
// Throws with all validation errors joined into one message.

export function validateOutputAgainstSchema(
  data: unknown,
  schema: Record<string, unknown>,
): void {
  const ajv = new AjvCtor({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  if (!validate(data)) {
    const errors =
      validate.errors
        ?.map(
          (e: { instancePath?: string; message?: string }) =>
            `${e.instancePath || "<root>"} ${e.message || "invalid"}`,
        )
        .join("; ") ?? "validation failed";
    throw new Error(`Output does not match schema: ${errors}`);
  }
}

// ── OutputSchema → JSON Schema Conversion ──
// Converts our simplified OutputSchema format into a standard JSON Schema
// object that Ajv can validate against.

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
    // Fields are required by default unless explicitly set to false
    if (field.required !== false) {
      required.push(field.name);
    }
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}
