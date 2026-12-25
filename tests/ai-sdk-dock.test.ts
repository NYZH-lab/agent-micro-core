import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AgentEvent,
  AgentRegistry,
  defineTool,
  dockAiSdk,
  InMemoryStore,
  JsonFileStore,
} from "../src/index.js";

const usage = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

function streamOf(parts: any[]) {
  return {
    stream: simulateReadableStream({
      chunks: [{ type: "stream-start", warnings: [] }, ...parts],
    }),
  };
}

function textTurn(text: string) {
  return streamOf([
    { type: "text-start", id: "txt" },
    { type: "text-delta", id: "txt", delta: text },
    { type: "text-end", id: "txt" },
    { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
  ]);
}

function toolCallTurn(toolCallId: string, toolName: string, args: Record<string, unknown>) {
  return streamOf([
    { type: "tool-call", toolCallId, toolName, input: JSON.stringify(args) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage },
  ]);
}

describe("dockAiSdk", () => {
  it("streams events, records usage, and persists multi-turn thread memory", async () => {
    const store = new InMemoryStore();
    const seenPrompts: unknown[] = [];

    const model = new MockLanguageModelV3({
      doStream: async (opts) => {
        seenPrompts.push(opts.prompt);
        return textTurn(seenPrompts.length === 1 ? "First answer." : "Remembered context.");
      },
    });

    const agent = dockAiSdk({
      def: {
        id: "helper",
        name: "Helper",
        description: "General helper",
        instructions: "Help the user.",
      },
      model,
      store,
    });

    const events: AgentEvent[] = [];
    const gen = agent.stream({ input: "My car is a Honda Civic", threadId: "thr_civic" });
    let step = await gen.next();
    while (!step.done) {
      events.push(step.value);
      step = await gen.next();
    }

    expect(step.value.status).toBe("completed");
    expect(step.value.output).toBe("First answer.");
    expect(step.value.usage.totalTokens).toBe(30);
    expect(events.some((e) => e.type === "text-delta")).toBe(true);
    expect(events.some((e) => e.type === "completed")).toBe(true);

    // Second turn on the same thread includes prior user + assistant history
    const turn2 = await agent.run({ input: "What car do I drive?", threadId: "thr_civic" });
    expect(turn2.output).toBe("Remembered context.");
    const messages = await store.getMessages("thr_civic");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("enforces allowedTools allowlist", async () => {
    let seenTools: string[] = [];
    const model = new MockLanguageModelV3({
      doStream: async (opts) => {
        seenTools = (opts.tools ?? []).map((t) => t.name);
        return textTurn("Done.");
      },
    });

    const agent = dockAiSdk({
      def: {
        id: "restricted",
        name: "Restricted",
        description: "Only allowed safeTool",
        instructions: "Use safe tools only.",
        allowedTools: ["safeTool"],
      },
      model,
      tools: {
        safeTool: defineTool({
          description: "Safe read-only tool",
          inputSchema: z.object({}),
          execute: async () => "ok",
        }),
        dangerousTool: defineTool({
          description: "Must not be exposed",
          inputSchema: z.object({}),
          execute: async () => "boom",
        }),
      },
    });

    await agent.run({ input: "Check tools" });
    expect(seenTools).toEqual(["safeTool"]);
  });

  it("auto-generates delegation tools, propagates context, rolls up usage, and enforces depth limit", async () => {
    const store = new InMemoryStore();
    const registry = new AgentRegistry();

    const childModel = new MockLanguageModelV3({
      doStream: async () => textTurn("Child found 3 open bays."),
    });
    const child = dockAiSdk({
      def: {
        id: "booking-agent",
        name: "Booking Agent",
        description: "Checks daily bay capacity",
        instructions: "Report bay capacity.",
      },
      model: childModel,
      store,
    });
    registry.register(child);

    let supCall = 0;
    const supModel = new MockLanguageModelV3({
      doStream: async () => {
        supCall++;
        if (supCall === 1) {
          return toolCallTurn("tc_del", "delegate_to_booking_agent", {
            input: "Check bays for tomorrow",
          });
        }
        return textTurn("Tomorrow has 3 open bays.");
      },
    });

    const supervisor = dockAiSdk({
      def: {
        id: "supervisor",
        name: "Supervisor",
        description: "Coordinates specialists",
        instructions: "Delegate capacity questions.",
        delegates: ["booking-agent"],
        maxDelegationDepth: 2,
      },
      model: supModel,
      registry,
      store,
    });
    registry.register(supervisor);

    const task = await supervisor.run({
      input: "Can we fit a brake job tomorrow?",
      threadId: "thr_shop",
      resourceId: "shop:main",
    });

    expect(task.status).toBe("completed");
    expect(task.output).toBe("Tomorrow has 3 open bays.");
    // 2 supervisor steps (60) + 1 child step (30) = 90 total tokens
    expect(task.usage.totalTokens).toBe(90);

    const childTasks = await store.listTasks({ parentTaskId: task.id });
    expect(childTasks).toHaveLength(1);
    expect(childTasks[0]?.agentId).toBe("booking-agent");
    expect(childTasks[0]?.resourceId).toBe("shop:main");
    expect(childTasks[0]?.depth).toBe(1);

    // Test delegation depth limit (depth === maxDelegationDepth blocks delegation)
    supCall = 0;
    const blockedTask = await supervisor.run({
      input: "Attempt deep delegation",
      depth: 2,
    });
    expect(blockedTask.trace.some((t) => t.summary?.includes("Delegation depth limit"))).toBe(true);
    const deeperChildren = await store.listTasks({ parentTaskId: blockedTask.id });
    expect(deeperChildren).toHaveLength(0);
  });

  it("pauses at requiresApproval gate and resumes cleanly after approval (even across restart)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "micro-core-hitl-"));
    const stateFile = path.join(tmpDir, "tasks.json");

    try {
      const executeSpy = vi.fn(async (args: { amount: number }) => ({
        charged: true,
        amount: args.amount,
      }));

      const makeAgent = (store: JsonFileStore, turnMode: "request" | "after-approval") => {
        const model = new MockLanguageModelV3({
          doStream: async () =>
            turnMode === "request"
              ? toolCallTurn("tc_pay", "chargeCard", { amount: 250 })
              : textTurn("Payment of $250 has been processed after approval."),
        });

        return dockAiSdk({
          def: {
            id: "billing-agent",
            name: "Billing Agent",
            description: "Handles customer billing",
            instructions: "Charge cards only with approval.",
          },
          model,
          store,
          tools: {
            chargeCard: defineTool({
              description: "Charge a customer card",
              inputSchema: z.object({ amount: z.number().positive() }),
              requiresApproval: (args) =>
                args.amount >= 100 ? `Manager approval required for $${args.amount}` : false,
              execute: executeSpy,
            }),
          },
        });
      };

      const agentBeforeRestart = makeAgent(new JsonFileStore(stateFile), "request");
      const paused = await agentBeforeRestart.run({
        input: "Charge $250 for RO-99",
        threadId: "thr_pay",
      });

      expect(paused.status).toBe("input-required");
      expect(paused.pendingApprovals).toHaveLength(1);
      expect(paused.pendingApprovals[0]?.reason).toBe("Manager approval required for $250");
      expect(executeSpy).not.toHaveBeenCalled();

      // Simulate full server restart with a brand new store + docked agent instance
      const agentAfterRestart = makeAgent(new JsonFileStore(stateFile), "after-approval");
      const resumed = await agentAfterRestart.resumeTask(paused.id, {
        approved: true,
        decidedBy: "manager-jane",
        feedback: "Customer signed invoice",
      });

      expect(resumed.status).toBe("completed");
      expect(resumed.pendingApprovals).toHaveLength(0);
      expect(resumed.output).toContain("processed after approval");
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy).toHaveBeenCalledWith(
        { amount: 250 },
        expect.objectContaining({ taskId: paused.id, threadId: "thr_pay" }),
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles approval rejection without executing the gated tool, and supports cancelTask", async () => {
    const store = new InMemoryStore();
    const executeSpy = vi.fn(async () => ({ sent: true }));

    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step++;
        if (step === 1) {
          return toolCallTurn("tc_sms", "sendSms", { body: "Pay now" });
        }
        return textTurn("Understood — SMS was NOT sent.");
      },
    });

    const agent = dockAiSdk({
      def: {
        id: "sms-agent",
        name: "SMS Agent",
        description: "Sends SMS",
        instructions: "Send SMS carefully.",
      },
      model,
      store,
      tools: {
        sendSms: defineTool({
          description: "Send SMS to customer",
          inputSchema: z.object({ body: z.string() }),
          requiresApproval: true,
          execute: executeSpy,
        }),
      },
    });

    const paused = await agent.run({ input: "Send payment SMS" });
    expect(paused.status).toBe("input-required");

    const rejected = await agent.resumeTask(paused.id, {
      approved: false,
      feedback: "Work is still on the lift",
      decidedBy: "advisor",
    });

    expect(rejected.status).toBe("completed");
    expect(rejected.output).toContain("NOT sent");
    expect(executeSpy).not.toHaveBeenCalled();

    // Also test cancelTask on a fresh paused task
    step = 0;
    const paused2 = await agent.run({ input: "Send another SMS" });
    const canceled = await agent.cancelTask(paused2.id);
    expect(canceled?.status).toBe("canceled");
    expect(canceled?.pendingApprovals).toEqual([]);
  });

  it("exposes A2A-compatible agent cards and registry search", () => {
    const registry = new AgentRegistry();
    const dummyModel = new MockLanguageModelV3({ doStream: async () => textTurn("ok") });

    registry.register(
      dockAiSdk({
        def: {
          id: "analytics-agent",
          name: "Shop Analytics",
          description: "Answers revenue and bay utilization questions",
          instructions: "Compute metrics.",
          tags: ["analytics", "revenue"],
        },
        model: dummyModel,
      }),
    );

    const cards = registry.search("revenue");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.id).toBe("analytics-agent");
    expect(cards[0]?.capabilities.streaming).toBe(true);
  });
});
