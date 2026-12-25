import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AgentDefSchema, loadAgentsFromDir, parseAgentMarkdown } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("AgentDefSchema & agent.md loader", () => {
  it("applies sensible defaults and validates identifiers", () => {
    const def = AgentDefSchema.parse({
      id: "comms-agent",
      name: "Comms Agent",
      description: "Handles customer messaging",
      instructions: "Be concise.",
    });

    expect(def.version).toBe("0.1.0");
    expect(def.delegates).toEqual([]);
    expect(def.maxSteps).toBe(8);
    expect(def.maxDelegationDepth).toBe(3);

    expect(() =>
      AgentDefSchema.parse({
        id: "invalid id with spaces",
        name: "Bad",
        description: "Bad",
        instructions: "Bad",
      }),
    ).toThrow();
  });

  it("parses YAML frontmatter arrays, scalars, and markdown body instructions", () => {
    const md = `---
name: Reviewer Lens
description: Reviews diffs for security regressions
version: "1.2.0"
maxSteps: 4
allowedTools:
  - readDiff
  - runLint
tags: [review, security]
---
You review git diffs strictly against the spec.
Report concrete file and line references.
`;

    const def = parseAgentMarkdown(md, "security-reviewer");
    expect(def.id).toBe("security-reviewer");
    expect(def.name).toBe("Reviewer Lens");
    expect(def.version).toBe("1.2.0");
    expect(def.maxSteps).toBe(4);
    expect(def.allowedTools).toEqual(["readDiff", "runLint"]);
    expect(def.tags).toEqual(["review", "security"]);
    expect(def.instructions).toContain("You review git diffs strictly");
  });

  it("rejects markdown without YAML frontmatter", () => {
    expect(() => parseAgentMarkdown("# Just markdown")).toThrow(/YAML frontmatter/i);
  });

  it("loads all example agent.md definitions from disk", async () => {
    const dir = path.resolve(__dirname, "../examples/agents");
    const defs = await loadAgentsFromDir(dir);
    expect(defs.map((d) => d.id)).toEqual(["booking-agent", "comms-agent"]);
    expect(defs[0]?.allowedTools).toEqual(["getRepairOrderStatus"]);
    expect(defs[1]?.allowedTools).toEqual(["getCustomerTranscript"]);
  });
});
