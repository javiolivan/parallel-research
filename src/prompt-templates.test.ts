import { describe, expect, it } from "vitest";
import { buildDelegatePrompt, buildMapReducePrompt } from "./prompt-templates.js";

describe("buildMapReducePrompt", () => {
  it("substitutes {{input}} in the template", () => {
    const prompt = buildMapReducePrompt({
      promptTemplate: "Research {{input}} and return facts.",
      input: "Apple Inc",
      index: 0,
    });

    expect(prompt).toContain("Research Apple Inc and return facts.");
    expect(prompt).toContain("<task>");
    expect(prompt).toContain("<input>");
    expect(prompt).toContain("Apple Inc");
  });

  it("substitutes {{index}} in the template", () => {
    const prompt = buildMapReducePrompt({
      promptTemplate: "Item {{index}}: {{input}}",
      input: "test",
      index: 3,
    });

    expect(prompt).toContain("Item 3: test");
  });

  it("serializes object inputs as JSON", () => {
    const prompt = buildMapReducePrompt({
      promptTemplate: "Process {{input}}",
      input: { company: "Google", ticker: "GOOG" },
      index: 0,
    });

    expect(prompt).toContain('"company": "Google"');
    expect(prompt).toContain('"ticker": "GOOG"');
  });

  it("includes output schema when provided", () => {
    const prompt = buildMapReducePrompt({
      promptTemplate: "Research {{input}}",
      input: "Meta",
      index: 0,
      outputSchema: {
        fields: [
          { name: "founded", type: "number", description: "Year founded" },
          { name: "ceo", type: "string", description: "CEO name", format: "Full name" },
        ],
      },
    });

    expect(prompt).toContain("<output_schema>");
    expect(prompt).toContain("1. Name: founded");
    expect(prompt).toContain("   Type: number");
    expect(prompt).toContain("   Description: Year founded");
    expect(prompt).toContain("2. Name: ceo");
    expect(prompt).toContain("   Required Format: Full name");
  });

  it("includes format requirements section", () => {
    const prompt = buildMapReducePrompt({
      promptTemplate: "Research {{input}}",
      input: "test",
      index: 0,
    });

    expect(prompt).toContain("<format_requirements>");
    expect(prompt).toContain("Do not wrap in markdown code fences");
    expect(prompt).toContain("Do NOT return raw data");
  });

  it("includes headless agent instructions", () => {
    const prompt = buildMapReducePrompt({
      promptTemplate: "Research {{input}}",
      input: "test",
      index: 0,
    });

    expect(prompt).toContain("Return ONLY valid JSON");
    expect(prompt).toContain("Do not call any tools");
    expect(prompt).toContain("null/empty values rather than making up data");
  });
});

describe("buildDelegatePrompt", () => {
  it("includes the task description", () => {
    const prompt = buildDelegatePrompt({
      task: "Research quantum computing breakthroughs",
      index: 0,
      total: 3,
    });

    expect(prompt).toContain("Research quantum computing breakthroughs");
    expect(prompt).toContain("1 of 3");
  });

  it("includes the label when provided", () => {
    const prompt = buildDelegatePrompt({
      task: "Do something",
      label: "quantum-research",
      index: 1,
      total: 5,
    });

    expect(prompt).toContain('"quantum-research"');
    expect(prompt).toContain("2 of 5");
  });

  it("includes delegate-specific rules", () => {
    const prompt = buildDelegatePrompt({
      task: "Do something",
      index: 0,
      total: 1,
    });

    expect(prompt).toContain("Use any tools available to you");
    expect(prompt).toContain("self-contained answer");
    expect(prompt).toContain("Do not attempt to communicate with other subtasks");
  });
});
