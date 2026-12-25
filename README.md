# `@nyzh/agent-micro-core`

A minimal, zero-bloat TypeScript agent runtime built directly on **Vercel AI SDK v6 (`ai`) + Zod**.

Designed to replace heavyweight multi-package agent frameworks with ~1,200 lines of clean, owned code (only 2 runtime dependencies: `ai` and `zod`) — suited for both **multi-agent operations backends** (Fastify/Express + Postgres) and **deterministic code/review pipelines**.

## What's inside (2 runtime dependencies: `ai`, `zod`)

| Module | Purpose |
|---|---|
| `src/schema.ts` | Zod `AgentDefSchema`, A2A-ready `AgentCard`, `TaskRecord`, `AgentEvent`, `defineTool` with optional `requiresApproval` gates |
| `src/loader.ts` | Zero-dependency YAML-frontmatter parser for portable `agent.md` definitions |
| `src/store.ts` | `TaskStore` + `ThreadStore` interfaces with `InMemoryStore` and atomic `JsonFileStore` (swap in Drizzle/Postgres or SurrealDB in one file) |
| `src/dock.ts` | Runtime-agnostic `DockedAgent` contract (`stream`, `run`, `resumeTask`, `cancelTask`, `getCard`) |
| `src/registry.ts` | Declarative `AgentRegistry` for delegation resolution and card discovery |
| `src/ai-sdk-dock.ts` | Vercel AI SDK v6 dock: streaming, auto-generated delegation tools with depth guards, thread memory, usage rollups, and resumable `input-required` approval gates |

## Quick start

```bash
pnpm install
pnpm run demo      # Offline supervisor -> specialist delegation + approval gate demo
pnpm run gate      # typecheck + vitest + tsup build
```

Run the demo against live Gemini instead of the built-in mock model:

```bash
GOOGLE_GENERATIVE_AI_API_KEY=your-key pnpm run demo -- --live
```

## Example: auto-delegation + human-in-the-loop gate

```ts
import { google } from "@ai-sdk/google";
import { z } from "zod";
import { AgentRegistry, defineTool, dockAiSdk, InMemoryStore } from "@nyzh/agent-micro-core";

const store = new InMemoryStore();
const registry = new AgentRegistry();

const commsAgent = dockAiSdk({
  def: {
    id: "comms-agent",
    name: "Comms Agent",
    description: "Reads transcripts and drafts customer messages.",
    instructions: "Summarize transcripts concisely.",
  },
  model: google("gemini-2.5-flash"),
  store,
});
registry.register(commsAgent);

const supervisor = dockAiSdk({
  def: {
    id: "supervisor",
    name: "Supervisor",
    description: "Routes shop tasks and enforces billing gates.",
    instructions: "Delegate comms lookups, then request payment.",
    delegates: ["comms-agent"], // auto-generates `delegate_to_comms_agent`!
  },
  model: google("gemini-2.5-flash"),
  registry,
  store,
  tools: {
    sendPaymentRequest: defineTool({
      description: "Send a payment link to a customer.",
      inputSchema: z.object({ repairOrderId: z.string(), amountUsd: z.number() }),
      requiresApproval: (args) => `Approve $${args.amountUsd} payment link for ${args.repairOrderId}?`,
      execute: async (args) => ({ sent: true, ...args }),
    }),
  },
});

const paused = await supervisor.run({ input: "Check cust_42 and send payment for RO-1084." });
// paused.status === "input-required"

const done = await supervisor.resumeTask(paused.id, { approved: true, decidedBy: "manager" });
// done.status === "completed"
```

## Plugging into production apps

- **Operations backends (`Fastify / Express + Postgres`):** Implement `MicroStore` on Drizzle/Postgres (3 tables: `agent_tasks`, `agent_threads`, `agent_messages`) and expose `supervisor.resumeTask(taskId, decision)` behind an authenticated approval endpoint for your dashboard or browser extension.
- **Deterministic build & review pipelines:** Keep workflow control flow in code, load reviewer/builder agent lenses from `.md` files via `loadAgentsFromDir()`, and swap models per role behind the `DockedAgent` contract.

