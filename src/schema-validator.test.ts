import { describe, expect, it } from "vitest";
import {
  buildJsonSchemaFromOutputSchema,
  parseJson,
  stripCodeFences,
  validateOutputAgainstSchema,
} from "./schema-validator.js";

describe("stripCodeFences", () => {
  it("strips json code fences", () => {
    expect(stripCodeFences('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it("strips plain code fences", () => {
    expect(stripCodeFences('```\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it("returns plain text unchanged", () => {
    expect(stripCodeFences('{"a":1}')).toBe('{"a":1}');
  });

  it("trims surrounding whitespace", () => {
    expect(stripCodeFences('  {"a":1}  ')).toBe('{"a":1}');
  });
});

describe("parseJson", () => {
  it("parses valid JSON", () => {
    expect(parseJson('{"name":"test","value":42}')).toEqual({ name: "test", value: 42 });
  });

  it("strips code fences before parsing", () => {
    expect(parseJson('```json\n{"ok":true}\n```')).toEqual({ ok: true });
  });

  it("throws on invalid JSON with a preview", () => {
    expect(() => parseJson("not json at all")).toThrow("Sub-agent returned invalid JSON");
  });
});

describe("buildJsonSchemaFromOutputSchema", () => {
  it("converts OutputSchema to JSON Schema", () => {
    const schema = buildJsonSchemaFromOutputSchema({
      fields: [
        { name: "name", type: "string", description: "Company name" },
        { name: "revenue", type: "number", description: "Annual revenue" },
        { name: "public", type: "boolean", required: false },
      ],
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        name: { type: "string", description: "Company name" },
        revenue: { type: "number", description: "Annual revenue" },
        public: { type: "boolean" },
      },
      required: ["name", "revenue"],
      additionalProperties: false,
    });
  });

  it("omits required array when all fields are optional", () => {
    const schema = buildJsonSchemaFromOutputSchema({
      fields: [
        { name: "maybe", type: "string", required: false },
      ],
    });

    expect(schema.required).toBeUndefined();
  });
});

describe("validateOutputAgainstSchema", () => {
  const schema = buildJsonSchemaFromOutputSchema({
    fields: [
      { name: "name", type: "string" },
      { name: "count", type: "number" },
    ],
  });

  it("passes valid data", () => {
    expect(() => validateOutputAgainstSchema({ name: "test", count: 5 }, schema)).not.toThrow();
  });

  it("rejects missing required fields", () => {
    expect(() => validateOutputAgainstSchema({ name: "test" }, schema)).toThrow(
      "Output does not match schema",
    );
  });

  it("rejects extra fields", () => {
    expect(() =>
      validateOutputAgainstSchema({ name: "test", count: 5, extra: true }, schema),
    ).toThrow("Output does not match schema");
  });

  it("rejects wrong types", () => {
    expect(() => validateOutputAgainstSchema({ name: 123, count: 5 }, schema)).toThrow(
      "Output does not match schema",
    );
  });
});
