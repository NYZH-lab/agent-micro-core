import crypto from "node:crypto";
import { LanguageModel, ModelMessage, stepCountIs, streamText, tool, ToolSet } from "ai";
import { z } from "zod";
import { collectTask, DockedAgent, RunInput } from "./dock.js";
import { AgentRegistry } from "./registry.js";
import {
  AgentCard,
  AgentDef,
  AgentDefInput,
  AgentDefSchema,
  AgentEvent,
  ApprovalDecision,
  PendingApproval,
  TaskRecord,
  TaskStatus,
  TokenUsage,
  ToolContext,
  ToolMap,
} from "./schema.js";
import { InMemoryStore, MicroStore } from "./store.js";

export interface AiSdkDockOptions {
  /** Agent definition (validated via AgentDefSchema). */
  def: AgentDefInput;
  /** Any Vercel AI SDK v6 LanguageModel (Gemini, OpenAI, Anthropic, or MockLanguageModelV3). */
  model: LanguageModel;
  /** Tools available to this agent. Filtered by `def.allowedTools` when specified. */
  tools?: ToolMap;
  /** Registry used to resolve `def.delegates` into auto-generated delegation tools. */
  registry?: AgentRegistry;
  /** Persistent or in-memory store for tasks and conversation threads. Defaults to InMemoryStore. */
  store?: MicroStore;
  /** Number of prior thread messages to include as conversation history. Defaults to 20. */
  historyLimit?: number;
  /** Inject current ISO timestamp into system prompt so agents stay time-aware. Defaults to true. */
  injectTimestamp?: boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
  /** Optional OpenTelemetry toggle passed directly to Vercel AI SDK `experimental_telemetry`. */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function addUsage(target: TokenUsage, delta?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }): void {
  if (!delta) return;
  const input = delta.inputTokens ?? 0;
  const output = delta.outputTokens ?? 0;
  const total = delta.totalTokens ?? input + output;
  target.inputTokens += input;
  target.outputTokens += output;
  target.totalTokens += total;
}

function sanitizeToolSuffix(agentId: string): string {
  return agentId.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

class AsyncEventQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    this.items.push(item);
    const wake = this.waiters.shift();
    if (wake) wake();
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.();
    }
  }

  async *drain(): AsyncGenerator<T, void, void> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }
}

/**
 * Docks an agent definition onto Vercel AI SDK v6 (`streamText` + `tool`).
 *
 * Features:
 * - Zero vendor lock-in (works with any AI SDK LanguageModel: Gemini, OpenAI, Anthropic, mocks)
 * - Auto-generated delegation tools from `def.delegates` + `AgentRegistry` with depth guards
 * - Durable `TaskStore` + thread memory (`contextId`/`threadId` + `resourceId`)
 * - Resumable human-in-the-loop approval gates (`requiresApproval` -> `input-required` -> `resumeTask`)
 */
export function dockAiSdk(options: AiSdkDockOptions): DockedAgent {
  const def: AgentDef = AgentDefSchema.parse(options.def);
  const store: MicroStore = options.store ?? new InMemoryStore();
  const historyLimit = options.historyLimit ?? 20;
  const injectTimestamp = options.injectTimestamp ?? true;
  const now = options.now ?? (() => new Date());

  const allTools: ToolMap = options.tools ?? {};
  const enabledTools: ToolMap = {};
  for (const [name, definition] of Object.entries(allTools)) {
    if (!def.allowedTools || def.allowedTools.includes(name)) {
      enabledTools[name] = definition;
    }
  }

  function isoNow(): string {
    return now().toISOString();
  }

  function buildSystemPrompt(): string {
    if (!injectTimestamp) return def.instructions;
    return `${def.instructions}\n\nCurrent time: ${isoNow()}`;
  }

  function getCard(): AgentCard {
    const hasApprovalTool = Object.values(enabledTools).some((t) => Boolean(t.requiresApproval));
    const skills = Object.entries(enabledTools).map(([name, t]) => ({
      id: name,
      name,
      description: t.description,
    }));
    for (const delegateId of def.delegates) {
      const target = options.registry?.get(delegateId);
      skills.push({
        id: `delegate_to_${sanitizeToolSuffix(delegateId)}`,
        name: `Delegate to ${target?.def.name ?? delegateId}`,
        description: target?.def.description ?? `Delegate specialized work to ${delegateId}`,
      });
    }
    return {
      id: def.id,
      name: def.name,
      description: def.description,
      version: def.version,
      capabilities: {
        streaming: true,
        humanInTheLoop: hasApprovalTool,
        delegation: def.delegates.length > 0,
      },
      skills,
      tags: [...def.tags],
    };
  }

  function buildToolSet(
    task: TaskRecord,
    queue: AsyncEventQueue<AgentEvent>,
    signal?: AbortSignal,
  ): ToolSet {
    const toolCtx: ToolContext = {
      taskId: task.id,
      agentId: def.id,
      threadId: task.threadId,
      resourceId: task.resourceId,
      depth: task.depth,
      metadata: task.metadata,
      signal,
    };

    const aiTools: ToolSet = {};

    // 1. User-defined tools with optional human-in-the-loop approval gates
    for (const [toolName, microTool] of Object.entries(enabledTools)) {
      aiTools[toolName] = tool({
        description: microTool.description,
        inputSchema: microTool.inputSchema,
        execute: async (args, callOptions) => {
          queue.push({ type: "tool-call", taskId: task.id, agentId: def.id, toolName, args });
          task.trace.push({
            timestamp: isoNow(),
            kind: "tool-call",
            name: toolName,
            data: { args },
          });

          if (microTool.requiresApproval) {
            const check =
              typeof microTool.requiresApproval === "function"
                ? await microTool.requiresApproval(args, toolCtx)
                : microTool.requiresApproval;

            if (check) {
              const reason = typeof check === "string" ? check : undefined;
              const approval: PendingApproval = {
                approvalId: `apr_${crypto.randomUUID().slice(0, 8)}`,
                toolCallId: callOptions.toolCallId,
                toolName,
                args: (args ?? {}) as Record<string, unknown>,
                reason,
                requestedAt: isoNow(),
              };
              task.pendingApprovals.push(approval);
              task.trace.push({
                timestamp: approval.requestedAt,
                kind: "approval-requested",
                name: toolName,
                summary: reason ?? `Approval required before executing ${toolName}`,
                data: { approvalId: approval.approvalId, args },
              });
              queue.push({ type: "approval-required", taskId: task.id, agentId: def.id, approval });
              return {
                status: "approval-required",
                approvalId: approval.approvalId,
                reason: approval.reason ?? `Waiting for human approval to run ${toolName}.`,
              };
            }
          }

          const result = await microTool.execute(args, toolCtx);
          task.trace.push({
            timestamp: isoNow(),
            kind: "tool-result",
            name: toolName,
            data: { result },
          });
          queue.push({ type: "tool-result", taskId: task.id, agentId: def.id, toolName, result });
          return result;
        },
      });
    }

    // 2. Auto-generated delegation tools from `def.delegates` + `AgentRegistry`
    for (const delegateId of def.delegates) {
      const target = options.registry?.get(delegateId);
      if (!target) {
        continue;
      }
      const toolName = `delegate_to_${sanitizeToolSuffix(delegateId)}`;
      aiTools[toolName] = tool({
        description: `Delegate to ${target.def.name} (${delegateId}): ${target.def.description}`,
        inputSchema: z.object({
          input: z.string().min(1).describe("Clear task instruction and relevant context for the specialist agent."),
        }),
        execute: async ({ input }) => {
          if (task.depth >= def.maxDelegationDepth) {
            const msg = `Delegation depth limit (${def.maxDelegationDepth}) reached; cannot delegate to ${delegateId}.`;
            task.trace.push({
              timestamp: isoNow(),
              kind: "delegation",
              name: delegateId,
              summary: msg,
            });
            return { status: "blocked", error: msg };
          }

          const childTaskId = `tsk_${crypto.randomUUID().slice(0, 12)}`;
          const childThreadId = `${task.threadId}::${delegateId}`;
          queue.push({
            type: "delegation-start",
            taskId: task.id,
            fromAgentId: def.id,
            toAgentId: delegateId,
            childTaskId,
            input,
          });

          const childTask = await target.run({
            input,
            taskId: childTaskId,
            threadId: childThreadId,
            resourceId: task.resourceId,
            parentTaskId: task.id,
            depth: task.depth + 1,
            metadata: task.metadata,
            signal,
          });

          addUsage(task.usage, childTask.usage);
          task.trace.push({
            timestamp: isoNow(),
            kind: "delegation",
            name: delegateId,
            summary: `${delegateId} -> ${childTask.status}`,
            data: { childTaskId: childTask.id, status: childTask.status },
          });
          queue.push({
            type: "delegation-end",
            taskId: task.id,
            fromAgentId: def.id,
            toAgentId: delegateId,
            childTaskId: childTask.id,
            status: childTask.status,
            output: childTask.output,
          });

          if (childTask.status === "input-required") {
            return {
              status: "input-required",
              childTaskId: childTask.id,
              pendingApprovals: childTask.pendingApprovals,
            };
          }
          if (childTask.status === "failed") {
            return { status: "failed", childTaskId: childTask.id, error: childTask.error };
          }
          return childTask.output ?? "";
        },
      });
    }

    return aiTools;
  }

  async function executeTurn(
    task: TaskRecord,
    messages: ModelMessage[],
    queue: AsyncEventQueue<AgentEvent>,
    signal?: AbortSignal,
  ): Promise<void> {
    const tools = buildToolSet(task, queue, signal);
    let collectedText = "";

    const result = streamText({
      model: options.model,
      system: buildSystemPrompt(),
      messages,
      tools,
      stopWhen: [stepCountIs(def.maxSteps), () => task.pendingApprovals.length > 0],
      abortSignal: signal,
      ...(options.telemetry ? { experimental_telemetry: options.telemetry } : {}),
    });

    for await (const part of result.fullStream) {
      if (part.type === "text-delta") {
        collectedText += part.text;
        queue.push({ type: "text-delta", taskId: task.id, agentId: def.id, delta: part.text });
      } else if (part.type === "finish") {
        addUsage(task.usage, part.totalUsage);
      } else if (part.type === "error") {
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
    }

    task.output = collectedText.trim() || task.output;
  }

  async function* stream(runInput: RunInput): AsyncGenerator<AgentEvent, TaskRecord, void> {
    const startedAt = isoNow();
    const task: TaskRecord = {
      id: runInput.taskId ?? `tsk_${crypto.randomUUID().slice(0, 12)}`,
      agentId: def.id,
      threadId: runInput.threadId ?? `thr_${crypto.randomUUID().slice(0, 12)}`,
      resourceId: runInput.resourceId,
      parentTaskId: runInput.parentTaskId,
      depth: runInput.depth ?? 0,
      status: "submitted",
      input: runInput.input,
      pendingApprovals: [],
      trace: [],
      usage: emptyUsage(),
      metadata: runInput.metadata,
      createdAt: startedAt,
      updatedAt: startedAt,
    };

    const setStatus = async (status: TaskStatus, queue?: AsyncEventQueue<AgentEvent>) => {
      task.status = status;
      task.updatedAt = isoNow();
      await store.saveTask(task);
      const evt: AgentEvent = {
        type: "status",
        taskId: task.id,
        agentId: def.id,
        status,
        timestamp: task.updatedAt,
      };
      if (queue) queue.push(evt);
      return evt;
    };

    yield await setStatus("submitted");
    yield await setStatus("working");

    const prior = await store.getMessages(task.threadId, historyLimit);
    await store.appendMessage(task.threadId, {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      role: "user",
      content: runInput.input,
      taskId: task.id,
      createdAt: isoNow(),
    });

    const messages: ModelMessage[] = [
      ...prior.map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: runInput.input },
    ];

    const queue = new AsyncEventQueue<AgentEvent>();
    let runError: unknown = null;

    const worker = (async () => {
      try {
        await executeTurn(task, messages, queue, runInput.signal);
      } catch (err) {
        runError = err;
      } finally {
        queue.close();
      }
    })();

    for await (const evt of queue.drain()) {
      yield evt;
    }
    await worker;

    if (runError) {
      const errMsg = runError instanceof Error ? runError.message : String(runError);
      task.error = errMsg;
      yield await setStatus("failed");
      yield { type: "failed", task, error: errMsg };
      return task;
    }

    if (task.pendingApprovals.length > 0) {
      yield await setStatus("input-required");
      return task;
    }

    if (task.output) {
      await store.appendMessage(task.threadId, {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        role: "assistant",
        content: task.output,
        taskId: task.id,
        createdAt: isoNow(),
      });
    }

    yield await setStatus("completed");
    yield { type: "completed", task };
    return task;
  }

  async function run(runInput: RunInput): Promise<TaskRecord> {
    return collectTask(stream(runInput));
  }

  async function resumeTask(taskId: string, decision: ApprovalDecision): Promise<TaskRecord> {
    const task = await store.getTask(taskId);
    if (!task) {
      throw new Error(`Task "${taskId}" not found`);
    }
    if (task.agentId !== def.id) {
      throw new Error(`Task "${taskId}" belongs to agent "${task.agentId}", not "${def.id}"`);
    }
    if (task.status !== "input-required") {
      throw new Error(`Task "${taskId}" is in status "${task.status}", expected "input-required"`);
    }

    const idx = decision.approvalId
      ? task.pendingApprovals.findIndex((a) => a.approvalId === decision.approvalId)
      : 0;
    if (idx === -1 || !task.pendingApprovals[idx]) {
      throw new Error(`Pending approval "${decision.approvalId ?? "default"}" not found on task "${taskId}"`);
    }

    const [approval] = task.pendingApprovals.splice(idx, 1);
    const decidedAt = isoNow();
    task.trace.push({
      timestamp: decidedAt,
      kind: "approval-decided",
      name: approval!.toolName,
      summary: decision.approved ? "approved" : "rejected",
      data: {
        approvalId: approval!.approvalId,
        approved: decision.approved,
        decidedBy: decision.decidedBy,
        feedback: decision.feedback,
      },
    });

    task.status = "working";
    task.updatedAt = decidedAt;
    await store.saveTask(task);

    const microTool = enabledTools[approval!.toolName];
    if (!microTool) {
      task.status = "failed";
      task.error = `Tool "${approval!.toolName}" is no longer available on agent "${def.id}"`;
      task.updatedAt = isoNow();
      await store.saveTask(task);
      return task;
    }

    let continuationNote: string;
    if (decision.approved) {
      try {
        const toolCtx: ToolContext = {
          taskId: task.id,
          agentId: def.id,
          threadId: task.threadId,
          resourceId: task.resourceId,
          depth: task.depth,
          metadata: task.metadata,
        };
        const result = await microTool.execute(approval!.args, toolCtx);
        task.trace.push({
          timestamp: isoNow(),
          kind: "tool-result",
          name: approval!.toolName,
          data: { result, approvedBy: decision.decidedBy },
        });
        continuationNote = [
          `Human approval GRANTED for tool "${approval!.toolName}".`,
          decision.feedback ? `Reviewer note: ${decision.feedback}` : "",
          `Tool execution result: ${JSON.stringify(result)}`,
          "Summarize the completed action clearly for the user.",
        ]
          .filter(Boolean)
          .join("\n");
      } catch (err) {
        task.status = "failed";
        task.error = err instanceof Error ? err.message : String(err);
        task.updatedAt = isoNow();
        await store.saveTask(task);
        return task;
      }
    } else {
      continuationNote = [
        `Human approval REJECTED for tool "${approval!.toolName}" (the tool was NOT executed).`,
        decision.feedback ? `Rejection reason: ${decision.feedback}` : "",
        "Acknowledge the rejection and explain what was not done or propose a safe next step.",
      ]
        .filter(Boolean)
        .join("\n");
    }

    const prior = await store.getMessages(task.threadId, historyLimit);
    const messages: ModelMessage[] = [
      ...prior.map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: continuationNote },
    ];

    const queue = new AsyncEventQueue<AgentEvent>();
    try {
      await executeTurn(task, messages, queue);
    } catch (err) {
      task.status = "failed";
      task.error = err instanceof Error ? err.message : String(err);
      task.updatedAt = isoNow();
      await store.saveTask(task);
      return task;
    } finally {
      queue.close();
    }

    if (task.pendingApprovals.length > 0) {
      task.status = "input-required";
      task.updatedAt = isoNow();
      await store.saveTask(task);
      return task;
    }

    if (task.output) {
      await store.appendMessage(task.threadId, {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        role: "assistant",
        content: task.output,
        taskId: task.id,
        createdAt: isoNow(),
      });
    }

    task.status = "completed";
    task.updatedAt = isoNow();
    await store.saveTask(task);
    return task;
  }

  async function cancelTask(taskId: string): Promise<TaskRecord | null> {
    const task = await store.getTask(taskId);
    if (!task || task.agentId !== def.id) return null;
    task.status = "canceled";
    task.pendingApprovals = [];
    task.updatedAt = isoNow();
    await store.saveTask(task);
    return task;
  }

  return {
    def,
    getCard,
    stream,
    run,
    resumeTask,
    cancelTask,
  };
}
