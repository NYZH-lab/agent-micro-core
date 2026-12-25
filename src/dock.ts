import { AgentCard, AgentDef, AgentEvent, ApprovalDecision, TaskRecord } from "./schema.js";

export interface RunInput {
  input: string;
  taskId?: string;
  threadId?: string;
  resourceId?: string;
  parentTaskId?: string;
  depth?: number;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

/**
 * Runtime-agnostic Dock contract.
 * Any agent backend (Vercel AI SDK, Claude Agent SDK, Mastra, external A2A service)
 * implements this interface so orchestration, registries, and MCP bridges stay decoupled.
 */
export interface DockedAgent {
  readonly def: AgentDef;
  getCard(): AgentCard;
  stream(input: RunInput): AsyncGenerator<AgentEvent, TaskRecord, void>;
  run(input: RunInput): Promise<TaskRecord>;
  resumeTask(taskId: string, decision: ApprovalDecision): Promise<TaskRecord>;
  cancelTask(taskId: string): Promise<TaskRecord | null>;
}

/**
 * Helper to drain any DockedAgent's async generator into its final TaskRecord.
 */
export async function collectTask(
  generator: AsyncGenerator<AgentEvent, TaskRecord, void>,
): Promise<TaskRecord> {
  let step = await generator.next();
  while (!step.done) {
    step = await generator.next();
  }
  return step.value;
}
