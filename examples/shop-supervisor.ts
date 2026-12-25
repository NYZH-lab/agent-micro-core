import path from "node:path";
import { fileURLToPath } from "node:url";
import { google } from "@ai-sdk/google";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { LanguageModel } from "ai";
import { z } from "zod";
import {
  AgentRegistry,
  defineTool,
  dockAiSdk,
  InMemoryStore,
  loadAgentFile,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeMockStream(parts: any[]) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        ...parts,
      ],
    }),
  };
}

const mockUsage = {
  inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 18, text: 18, reasoning: 0 },
};

function createDemoModels(): {
  comms: LanguageModel;
  booking: LanguageModel;
  supervisor: LanguageModel;
  mode: "live-gemini" | "offline-mock";
} {
  if (process.argv.includes("--live") && process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    const model = google(process.env.GOOGLE_GENERATIVE_AI_MODEL_NAME || "gemini-2.5-flash");
    return { comms: model, booking: model, supervisor: model, mode: "live-gemini" };
  }

  let commsStep = 0;
  const comms = new MockLanguageModelV3({
    doStream: async () => {
      commsStep++;
      if (commsStep === 1) {
        return makeMockStream([
          {
            type: "tool-call",
            toolCallId: "tc_comms_1",
            toolName: "getCustomerTranscript",
            input: JSON.stringify({ customerId: "cust_42" }),
          },
          { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: mockUsage },
        ]);
      }
      return makeMockStream([
        { type: "text-start", id: "t1" },
        {
          type: "text-delta",
          id: "t1",
          delta: "Customer Alex texted asking if RO-1084 (brake pads) is ready and requested a payment link.",
        },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: mockUsage },
      ]);
    },
  });

  let bookingStep = 0;
  const booking = new MockLanguageModelV3({
    doStream: async () => {
      bookingStep++;
      if (bookingStep === 1) {
        return makeMockStream([
          {
            type: "tool-call",
            toolCallId: "tc_book_1",
            toolName: "getRepairOrderStatus",
            input: JSON.stringify({ repairOrderId: "RO-1084" }),
          },
          { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: mockUsage },
        ]);
      }
      return makeMockStream([
        { type: "text-start", id: "t2" },
        {
          type: "text-delta",
          id: "t2",
          delta: "RO-1084 is COMPLETED ($340.00 balance) and ready for pickup. Customer has not yet been notified.",
        },
        { type: "text-end", id: "t2" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: mockUsage },
      ]);
    },
  });

  let supStep = 0;
  const supervisor = new MockLanguageModelV3({
    doStream: async () => {
      supStep++;
      if (supStep === 1) {
        return makeMockStream([
          {
            type: "tool-call",
            toolCallId: "tc_sup_1",
            toolName: "delegate_to_comms_agent",
            input: JSON.stringify({ input: "Check latest SMS/call from customer cust_42." }),
          },
          {
            type: "tool-call",
            toolCallId: "tc_sup_2",
            toolName: "delegate_to_booking_agent",
            input: JSON.stringify({ input: "Check repair order status for RO-1084." }),
          },
          { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: mockUsage },
        ]);
      }
      if (supStep === 2) {
        return makeMockStream([
          {
            type: "tool-call",
            toolCallId: "tc_sup_3",
            toolName: "sendPaymentRequest",
            input: JSON.stringify({
              customerId: "cust_42",
              repairOrderId: "RO-1084",
              amountUsd: 340,
            }),
          },
          { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: mockUsage },
        ]);
      }
      return makeMockStream([
        { type: "text-start", id: "t3" },
        {
          type: "text-delta",
          id: "t3",
          delta: "Approved and sent! Payment link for $340.00 on RO-1084 has been dispatched to Alex along with pickup confirmation.",
        },
        { type: "text-end", id: "t3" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: mockUsage },
      ]);
    },
  });

  return { comms, booking, supervisor, mode: "offline-mock" };
}

async function main() {
  const models = createDemoModels();
  const store = new InMemoryStore();
  const registry = new AgentRegistry();

  console.log(`\n=== @nyzh/agent-micro-core demo (${models.mode}) ===\n`);

  // 1. Load specialist definitions from portable agent.md files
  const commsDef = await loadAgentFile(path.join(__dirname, "agents/comms-agent.md"));
  const bookingDef = await loadAgentFile(path.join(__dirname, "agents/booking-agent.md"));

  const commsAgent = dockAiSdk({
    def: commsDef,
    model: models.comms,
    store,
    tools: {
      getCustomerTranscript: defineTool({
        description: "Fetch the latest call/SMS transcript for a customer.",
        inputSchema: z.object({ customerId: z.string() }),
        execute: async ({ customerId }) => ({
          customerId,
          channel: "sms",
          text: "Hey, is my car (RO-1084) done yet? Can you text me the payment link?",
        }),
      }),
    },
  });

  const bookingAgent = dockAiSdk({
    def: bookingDef,
    model: models.booking,
    store,
    tools: {
      getRepairOrderStatus: defineTool({
        description: "Check repair order completion status and invoice balance.",
        inputSchema: z.object({ repairOrderId: z.string() }),
        execute: async ({ repairOrderId }) => ({
          repairOrderId,
          status: "COMPLETED",
          balanceUsd: 340,
          customerNotified: false,
        }),
      }),
    },
  });

  registry.registerAll([commsAgent, bookingAgent]);

  // 2. Define supervisor — NO hand-written delegateTo* tools needed!
  //    Just list `delegates: ["comms-agent", "booking-agent"]`.
  const supervisor = dockAiSdk({
    def: {
      id: "supervisor",
      name: "Shop Operations Supervisor",
      description: "Routes customer inquiries to comms and booking specialists and enforces billing gates.",
      instructions:
        "Coordinate comms-agent and booking-agent to answer customer requests. Use sendPaymentRequest for billing.",
      delegates: ["comms-agent", "booking-agent"],
      tags: ["supervisor", "operations"],
    },
    model: models.supervisor,
    registry,
    store,
    tools: {
      sendPaymentRequest: defineTool({
        description: "Send an SMS payment link to a customer for a completed repair order.",
        inputSchema: z.object({
          customerId: z.string(),
          repairOrderId: z.string(),
          amountUsd: z.number().positive(),
        }),
        // Human-in-the-loop quality gate before triggering an external payment link
        requiresApproval: (args) =>
          `Staff approval required before sending $${args.amountUsd} payment link for ${args.repairOrderId}.`,
        execute: async (args) => ({
          sent: true,
          paymentUrl: `https://pay.example.com/${args.repairOrderId}`,
          amountUsd: args.amountUsd,
        }),
      }),
    },
  });

  registry.register(supervisor);

  // 3. Run supervisor with live event streaming
  const stream = supervisor.stream({
    input: "Handle Alex's latest message (cust_42) about RO-1084.",
    threadId: "shop-thread-1084",
    resourceId: "shop:main",
  });

  let step = await stream.next();
  while (!step.done) {
    const evt = step.value;
    if (evt.type === "status") {
      console.log(`[status] ${evt.agentId} -> ${evt.status}`);
    } else if (evt.type === "delegation-start") {
      console.log(`[delegate] ${evt.fromAgentId} -> ${evt.toAgentId}: "${evt.input}"`);
    } else if (evt.type === "delegation-end") {
      console.log(`[delegate-done] ${evt.toAgentId} (${evt.status}): ${evt.output}`);
    } else if (evt.type === "approval-required") {
      console.log(`[APPROVAL GATE] ${evt.approval.toolName}: ${evt.approval.reason}`);
    } else if (evt.type === "text-delta") {
      process.stdout.write(evt.delta);
    }
    step = await stream.next();
  }

  const pausedTask = step.value;
  console.log(`\nTask ${pausedTask.id} paused with status: ${pausedTask.status}`);
  console.log("Pending approvals:", JSON.stringify(pausedTask.pendingApprovals, null, 2));

  // 4. Simulate staff clicking "Approve" in the dashboard / Chrome extension
  if (pausedTask.status === "input-required") {
    console.log("\n--- Staff approves payment request ---\n");
    const completed = await supervisor.resumeTask(pausedTask.id, {
      approved: true,
      decidedBy: "service-advisor-pat",
      feedback: "Verified final QC inspection passed.",
    });

    console.log(`Task ${completed.id} final status: ${completed.status}`);
    console.log(`Final response: ${completed.output}`);
    console.log(`Total rolled-up tokens (supervisor + children): ${completed.usage.totalTokens}`);
    console.log(`Trace steps recorded: ${completed.trace.length}`);
  }

  console.log("\nRegistered Agent Cards (A2A / MCP discovery ready):");
  for (const card of registry.listCards()) {
    console.log(`  - ${card.id} (${card.skills.length} skills, hitl=${card.capabilities.humanInTheLoop})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
